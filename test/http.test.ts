import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { request, type Server } from 'node:http';
import { after, before, test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createApiToken, revokeApiToken } from '../src/auth/tokens.ts';
import { openMemoryDb, type Db } from '../src/db/db.ts';
import { seedDemo } from '../src/db/seed.ts';
import { createHttpServer, MCP_PATH } from '../src/mcp/http.ts';

const TODAY = '2026-12-20';
let db: Db;
let server: Server;
let url: URL;
let viewerToken: string;
let storekeeperToken: string;

before(async () => {
  db = await openMemoryDb();
  await seedDemo(db, TODAY);
  viewerToken = await createApiToken(db, { userName: 'lan.viewer', role: 'VIEWER', days: 30 });
  storekeeperToken = await createApiToken(db, { userName: 'minh.kho', role: 'STOREKEEPER', days: 30 });
  server = createHttpServer(db, { today: () => TODAY, allowedHosts: ['127.0.0.1', 'localhost'], publicUrl: 'http://localhost:3333' });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}${MCP_PATH}`);
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await db.close();
});

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: 'http-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}

function initializeBody(): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '1' } },
  });
}

async function rawPost(headers: Record<string, string>): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: initializeBody(),
  });
}

test('no token / wrong token → 401 with a Bearer challenge', async () => {
  const missing = await rawPost({});
  assert.equal(missing.status, 401);
  assert.match(missing.headers.get('www-authenticate') ?? '', /^Bearer/);

  const wrong = await rawPost({ authorization: 'Bearer wms_not_a_real_token' });
  assert.equal(wrong.status, 401);
});

test('foreign Host header is refused (DNS rebinding protection)', async () => {
  // fetch() silently drops a custom Host header, so use node:http, which sends it as given.
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(
      url,
      {
        method: 'POST',
        headers: {
          host: 'evil.example.com',
          authorization: `Bearer ${viewerToken}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on('error', reject);
    req.end(initializeBody());
  });
  assert.equal(status, 403);
});

test('VIEWER sees read-only tools only', async () => {
  const client = await connect(viewerToken);
  const names = (await client.listTools()).tools.map((t) => t.name);
  assert.ok(names.includes('stock_on_hand'));
  assert.ok(!names.some((n) => n.startsWith('propose_') || n === 'cancel_draft'));
  await client.close();
});

test('STOREKEEPER can draft, and the draft carries the real user name', async () => {
  const client = await connect(storekeeperToken);
  const result = await client.callTool({
    name: 'propose_issue',
    arguments: { item_code: 'HC-B', qty: 5, purpose: 'PRODUCTION' },
  });
  assert.ok(!result.isError);
  const { docNo, review_url } = JSON.parse((result.content as { text: string }[])[0].text) as { docNo: string; review_url: string };
  assert.equal(review_url, `http://localhost:3333/#/doc/${docNo}`);
  const { rows } = await db.query<{ created_by: string; status: string }>(
    'SELECT created_by, status FROM stock_doc WHERE doc_no = $1',
    [docNo],
  );
  assert.deepEqual(rows[0], { created_by: 'minh.kho', status: 'DRAFT' });
  await client.close();
});

test('revoked token stops working immediately', async () => {
  const token = await createApiToken(db, { userName: 'temp', role: 'VIEWER', days: 1 });
  assert.notEqual((await rawPost({ authorization: `Bearer ${token}` })).status, 401);
  const { rows } = await db.query<{ id: number }>("SELECT id::int AS id FROM api_token WHERE user_name = 'temp'");
  await revokeApiToken(db, rows[0].id);
  assert.equal((await rawPost({ authorization: `Bearer ${token}` })).status, 401);
});

function apiCall(path: string, token: string, method = 'GET'): Promise<Response> {
  return fetch(new URL(`/api/${path}`, url), { method, headers: { authorization: `Bearer ${token}` } });
}

test('web page is served without a token, with a CSP', async () => {
  const res = await fetch(new URL('/', url));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'self'/);
  assert.match(await res.text(), /WMS mini/);
  const tour = await fetch(new URL('/tour.js', url));
  assert.equal(tour.status, 200);
  assert.match(tour.headers.get('content-type') ?? '', /javascript/);
});

test('API needs a token and knows who is calling', async () => {
  assert.equal((await fetch(new URL('/api/me', url))).status, 401);
  const me = await (await apiCall('me', viewerToken)).json();
  assert.deepEqual(me, { user: 'lan.viewer', role: 'VIEWER', today: TODAY });
  assert.equal((await apiCall('nope', viewerToken)).status, 404);
});

test('only a STOREKEEPER confirms, from the web; stock moves once', async () => {
  const client = await connect(storekeeperToken);
  const result = await client.callTool({ name: 'propose_issue', arguments: { item_code: 'BB-D', qty: 40, purpose: 'CUSTOMER' } });
  const { docNo } = JSON.parse((result.content as { text: string }[])[0].text) as { docNo: string };
  await client.close();

  assert.equal((await apiCall(`documents/${docNo}/confirm`, viewerToken, 'POST')).status, 403);
  const confirmed = await apiCall(`documents/${docNo}/confirm`, storekeeperToken, 'POST');
  assert.equal(confirmed.status, 200);
  assert.deepEqual(
    { status: 'DONE', confirmed_by: 'minh.kho' },
    (({ status, confirmed_by }) => ({ status, confirmed_by }))((await confirmed.json()) as { status: string; confirmed_by: string }),
  );
  assert.equal((await apiCall(`documents/${docNo}/confirm`, storekeeperToken, 'POST')).status, 409);

  const stock = (await (await apiCall('stock?item=BB-D', viewerToken)).json()) as { totals: { total_qty: number }[] };
  assert.equal(stock.totals[0].total_qty, 110);
});

test('bad input is a 400, not a crash', async () => {
  assert.equal((await apiCall('expiring?days=abc', viewerToken)).status, 400);
  assert.equal((await apiCall('lots/%E0%A4%A/trace', viewerToken)).status, 400);
});

test('Excel import: anyone downloads the template, only a STOREKEEPER uploads', async () => {
  const template = await apiCall('import/template', viewerToken);
  assert.equal(template.status, 200);
  assert.match(template.headers.get('content-type') ?? '', /spreadsheetml/);
  const file = Buffer.from(await template.arrayBuffer());

  const upload = (token: string) => fetch(new URL('/api/import?dry_run=1', url), { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: file });
  assert.equal((await upload(viewerToken)).status, 403);
  const empty = await upload(storekeeperToken);
  assert.equal(empty.status, 400);
  const body = (await empty.json()) as { details: { errors: { message: string }[] } };
  assert.match(body.details.errors[0].message, /không có dòng dữ liệu/);
});
