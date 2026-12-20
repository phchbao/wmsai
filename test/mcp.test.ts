import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { openMemoryDb, type Db } from '../src/db/db.ts';
import { seedDemo } from '../src/db/seed.ts';
import { createWmsServer } from '../src/mcp/server.ts';

const TODAY = '2026-12-20';
let db: Db;
let client: Client;

beforeEach(async () => {
  db = await openMemoryDb();
  await seedDemo(db, TODAY);
  const server = createWmsServer(db, { today: () => TODAY, actor: { user: 'test-ai', role: 'STOREKEEPER' } });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(clientTransport);
});

afterEach(async () => {
  await client.close();
  await db.close();
});

function parse(result: Awaited<ReturnType<Client['callTool']>>): unknown {
  const block = (result.content as { type: string; text: string }[])[0];
  return JSON.parse(block.text);
}

test('the AI gets no tool that can post stock', async () => {
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  assert.ok(names.includes('propose_issue'));
  assert.ok(!names.some((n) => /confirm|post|close/.test(n)));
  for (const t of tools.filter((t) => !t.name.startsWith('propose_') && t.name !== 'cancel_draft')) {
    assert.equal(t.annotations?.readOnlyHint, true, `${t.name} should be read-only`);
  }
});

test('stock_on_hand returns totals', async () => {
  const result = await client.callTool({ name: 'stock_on_hand', arguments: { item_code: 'hc-a' } });
  const data = parse(result) as { totals: { usable_qty: number }[] };
  assert.equal(data.totals[0].usable_qty, 200);
});

test('propose_issue creates a DRAFT with engine-chosen lots', async () => {
  const result = await client.callTool({
    name: 'propose_issue',
    arguments: { item_code: 'HC-A', qty: 100, purpose: 'PRODUCTION' },
  });
  assert.ok(!result.isError);
  const data = parse(result) as { docNo: string; lines: { lotNo: string }[] };
  assert.deepEqual(
    data.lines.map((l) => l.lotNo),
    ['A2401', 'A2402'],
  );
  const { rows } = await db.query<{ status: string; created_by: string }>(
    'SELECT status, created_by FROM stock_doc WHERE doc_no = $1',
    [data.docNo],
  );
  assert.deepEqual(rows[0], { status: 'DRAFT', created_by: 'test-ai' });
});

test('business errors come back as readable tool errors', async () => {
  const result = await client.callTool({
    name: 'propose_issue',
    arguments: { item_code: 'HC-A', qty: 250, purpose: 'PRODUCTION' },
  });
  assert.equal(result.isError, true);
  assert.equal((parse(result) as { error: string }).error, 'SHORTAGE');
});
