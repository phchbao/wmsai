import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { Actor } from '../src/core/access.ts';
import { WmsError } from '../src/core/errors.ts';
import { importTemplate, importWorkbook } from '../src/core/import.ts';
import { cancelDraft, closePeriod, confirmDraft } from '../src/core/ledger.ts';
import { proposeIssue } from '../src/core/operations.ts';
import { openMemoryDb, type Db } from '../src/db/db.ts';
import { seedDemo } from '../src/db/seed.ts';
import { createWmsServer } from '../src/mcp/server.ts';

// Rights live in the core: these calls bypass every adapter (web, MCP, CLI) and must still be refused.
const TODAY = '2026-12-20';
const VIEWER: Actor = { user: 'lan.viewer', role: 'VIEWER' };
const KEEPER: Actor = { user: 'minh.kho', role: 'STOREKEEPER' };
let db: Db;
let draftNo: string;

before(async () => {
  db = await openMemoryDb();
  await seedDemo(db, TODAY);
  draftNo = (await proposeIssue(db, { itemCode: 'BB-D', qty: 1, purpose: 'CUSTOMER', docDate: TODAY, actor: KEEPER })).docNo;
});

const forbidden = (err: unknown) => err instanceof WmsError && err.code === 'FORBIDDEN';

test('a VIEWER is refused by the core itself, whatever the entry point', async () => {
  await assert.rejects(proposeIssue(db, { itemCode: 'BB-D', qty: 1, purpose: 'CUSTOMER', docDate: TODAY, actor: VIEWER }), forbidden);
  await assert.rejects(confirmDraft(db, draftNo, VIEWER), forbidden);
  await assert.rejects(cancelDraft(db, draftNo, VIEWER), forbidden);
  await assert.rejects(closePeriod(db, TODAY, VIEWER), forbidden);
  await assert.rejects(importWorkbook(db, await importTemplate(), { docDate: TODAY, actor: VIEWER, dryRun: true }), forbidden);
});

test('a refused call changes nothing; the storekeeper can still act on the same draft', async () => {
  await confirmDraft(db, draftNo, KEEPER);
  const { rows } = await db.query<{ status: string; confirmed_by: string }>('SELECT status, confirmed_by FROM stock_doc WHERE doc_no = $1', [draftNo]);
  assert.deepEqual(rows[0], { status: 'DONE', confirmed_by: 'minh.kho' });
});

test('MCP: a VIEWER does not even see the draft tools', async () => {
  const server = createWmsServer(db, { today: () => TODAY, actor: VIEWER });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'access-test', version: '1.0.0' });
  await client.connect(clientSide);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.filter((t) => /^(propose_|cancel_)/.test(t.name)), []);
  await client.close();
});
