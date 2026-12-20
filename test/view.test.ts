import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { openMemoryDb, type Db } from '../src/db/db.ts';
import { seedDemo } from '../src/db/seed.ts';
import { createWmsServer } from '../src/mcp/server.ts';
import { VIEW_URI } from '../src/mcp/view.ts';

const TODAY = '2026-12-20';
let db: Db;
let client: Client;

before(async () => {
  db = await openMemoryDb();
  await seedDemo(db, TODAY);
  const server = createWmsServer(db, { today: () => TODAY, actor: { user: 'test-ai', role: 'STOREKEEPER' }, publicUrl: 'http://localhost:3333' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(clientTransport);
});

after(async () => {
  await client.close();
  await db.close();
});

test('the view resource is a single self-contained MCP Apps page', async () => {
  const { contents } = await client.readResource({ uri: VIEW_URI });
  const page = contents[0] as { mimeType: string; text: string; _meta?: { ui?: { csp?: { resourceDomains?: string[] } } } };
  assert.equal(page.mimeType, RESOURCE_MIME_TYPE);
  assert.deepEqual(page._meta?.ui?.csp?.resourceDomains, ['http://localhost:3333']);
  assert.doesNotMatch(page.text, /<script[^>]+src=/);
  const script = /<script type="module">([\s\S]*)<\/script>/.exec(page.text)?.[1];
  assert.ok(script, 'inline module script');

  // Syntax-check the inlined runtime + view code as an ES module (no browser needed).
  const dir = mkdtempSync(join(tmpdir(), 'wms-view-'));
  try {
    writeFileSync(join(dir, 'view.mjs'), script);
    execFileSync(process.execPath, ['--check', join(dir, 'view.mjs')]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('visual tools point at the view and return structured data for it', async () => {
  const { tools } = await client.listTools();
  const withView = tools.filter((t) => (t._meta?.ui as { resourceUri?: string } | undefined)?.resourceUri === VIEW_URI).map((t) => t.name);
  assert.deepEqual(withView.sort(), [
    'below_min_items',
    'expiring_lots',
    'get_document',
    'propose_adjustment',
    'propose_issue',
    'propose_transfer',
    'stock_on_hand',
  ]);

  const stock = await client.callTool({ name: 'stock_on_hand', arguments: { item_code: 'HC-A' } });
  assert.equal((stock.structuredContent as { view: string }).view, 'stock');

  const draft = await client.callTool({ name: 'propose_issue', arguments: { item_code: 'HC-B', qty: 5, purpose: 'PRODUCTION' } });
  const { view, data } = draft.structuredContent as { view: string; data: { docNo: string; review_url: string } };
  assert.equal(view, 'draft');
  assert.equal(data.review_url, `http://localhost:3333/#/doc/${data.docNo}`);

  const doc = await client.callTool({ name: 'get_document', arguments: { doc_no: data.docNo } });
  assert.equal((doc.structuredContent as { view: string; data: { status: string } }).data.status, 'DRAFT');
});
