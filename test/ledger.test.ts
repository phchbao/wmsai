import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { openMemoryDb, type Db } from '../src/db/db.ts';
import { addDays, seedDemo } from '../src/db/seed.ts';
import type { Actor } from '../src/core/access.ts';
import { WmsError } from '../src/core/errors.ts';
import { cancelDraft, closePeriod, confirmDraft } from '../src/core/ledger.ts';
import { proposeAdjustment, proposeIssue, proposeTransfer } from '../src/core/operations.ts';
import { belowMinItems, expiringLots, stockOnHand, traceLot } from '../src/core/queries.ts';

const TODAY = '2026-12-20';
let db: Db;

beforeEach(async () => {
  db = await openMemoryDb();
  await seedDemo(db, TODAY);
});

const KEEPER: Actor = { user: 'minh.kho', role: 'STOREKEEPER' };
const base = { docDate: TODAY, actor: KEEPER };

async function totals(itemCode: string) {
  const { totals: t } = await stockOnHand(db, { itemCode, asOf: TODAY });
  return t[0];
}

function rejectsWith(code: string) {
  return (err: unknown) => err instanceof WmsError && err.code === code;
}

test('seed: per-item totals and usable (non-expired) stock', async () => {
  assert.deepEqual(await totals('HC-A'), { item_code: 'HC-A', uom: 'kg', total_qty: 215, usable_qty: 200 });
  assert.equal((await totals('NL-C')).total_qty, 2200);
});

test('double entry: every item nets to zero across all locations, virtual ones included', async () => {
  const { rows } = await db.query<{ item_id: number; net: number }>(
    'SELECT item_id, SUM(qty)::float8 AS net FROM stock_quant GROUP BY item_id HAVING SUM(qty) <> 0',
  );
  assert.deepEqual(rows, []);
});

test('ledger and cached balance agree', async () => {
  const { rows } = await db.query(
    `WITH ledger AS (
       SELECT item_id, lot_id, location_id, SUM(delta) AS qty FROM (
         SELECT item_id, lot_id, from_location_id AS location_id, -qty AS delta FROM stock_move
         UNION ALL SELECT item_id, lot_id, to_location_id, qty FROM stock_move) m
       GROUP BY 1, 2, 3)
     SELECT * FROM ledger l FULL JOIN stock_quant q USING (item_id, lot_id, location_id)
     WHERE l.qty IS DISTINCT FROM q.qty`,
  );
  assert.deepEqual(rows, []);
});

test('issue: FEFO skips the expired lot; the draft does not move stock until confirmed', async () => {
  const p = await proposeIssue(db, { ...base, itemCode: 'HC-A', qty: 100, purpose: 'PRODUCTION' });
  assert.equal(p.docType, 'ISSUE');
  assert.deepEqual(
    p.lines.map((l) => [l.lotNo, l.qty]),
    [
      ['A2401', 80],
      ['A2402', 20],
    ],
  );
  assert.equal((await totals('HC-A')).total_qty, 215);

  await confirmDraft(db, p.docNo, KEEPER);
  assert.equal((await totals('HC-A')).total_qty, 115);
});

test('issue: shortage creates no draft', async () => {
  await assert.rejects(proposeIssue(db, { ...base, itemCode: 'HC-A', qty: 250, purpose: 'PRODUCTION' }), rejectsWith('SHORTAGE'));
  const { rows } = await db.query("SELECT 1 FROM stock_doc WHERE status = 'DRAFT'");
  assert.equal(rows.length, 0);
});

test('issue: an expired lot named explicitly is still refused for production', async () => {
  await assert.rejects(
    proposeIssue(db, { ...base, itemCode: 'HC-A', qty: 15, purpose: 'PRODUCTION', lotNo: 'A2312' }),
    rejectsWith('SHORTAGE'),
  );
});

test('scrap: takes the expired lot', async () => {
  const p = await proposeIssue(db, { ...base, itemCode: 'HC-A', qty: 15, purpose: 'SCRAP' });
  assert.equal(p.docType, 'SCRAP');
  assert.deepEqual(p.lines.map((l) => [l.lotNo, l.qty]), [['A2312', 15]]);
  await confirmDraft(db, p.docNo, KEEPER);
  assert.deepEqual(await totals('HC-A'), { item_code: 'HC-A', uom: 'kg', total_qty: 200, usable_qty: 200 });
});

test('two drafts over the same stock: the second confirm fails and changes nothing', async () => {
  const first = await proposeIssue(db, { ...base, itemCode: 'HC-B', qty: 20, purpose: 'PRODUCTION' });
  const second = await proposeIssue(db, { ...base, itemCode: 'HC-B', qty: 20, purpose: 'PRODUCTION' });
  await confirmDraft(db, first.docNo, KEEPER);
  await assert.rejects(confirmDraft(db, second.docNo, KEEPER), rejectsWith('NEGATIVE_STOCK'));
  assert.equal((await totals('HC-B')).total_qty, 10);
  const { rows } = await db.query<{ status: string }>('SELECT status FROM stock_doc WHERE doc_no = $1', [second.docNo]);
  assert.equal(rows[0].status, 'DRAFT');
});

test('closed period: no draft dated on or before closed_through', async () => {
  await assert.rejects(
    proposeIssue(db, { ...base, docDate: addDays(TODAY, -45), itemCode: 'HC-A', qty: 1, purpose: 'PRODUCTION' }),
    rejectsWith('PERIOD_CLOSED'),
  );
});

test('close period: refused while a draft is open in the range', async () => {
  const p = await proposeIssue(db, { ...base, docDate: addDays(TODAY, -1), itemCode: 'HC-B', qty: 1, purpose: 'PRODUCTION' });
  await assert.rejects(closePeriod(db, TODAY, KEEPER), rejectsWith('INVALID_STATE'));
  await cancelDraft(db, p.docNo, KEEPER);
  await closePeriod(db, TODAY, KEEPER);
});

test('confirmed documents cannot be cancelled or confirmed twice', async () => {
  const p = await proposeIssue(db, { ...base, itemCode: 'HC-B', qty: 1, purpose: 'PRODUCTION' });
  await confirmDraft(db, p.docNo, KEEPER);
  await assert.rejects(cancelDraft(db, p.docNo, KEEPER), rejectsWith('INVALID_STATE'));
  await assert.rejects(confirmDraft(db, p.docNo, KEEPER), rejectsWith('INVALID_STATE'));
});

test('transfer: named lot moves from quarantine to the main store', async () => {
  const p = await proposeTransfer(db, {
    ...base,
    itemCode: 'NL-C',
    qty: 200,
    lotNo: 'C2403',
    fromLocationCode: 'WH-QC',
    toLocationCode: 'WH-RM',
  });
  await confirmDraft(db, p.docNo, KEEPER);
  const { rows } = await stockOnHand(db, { itemCode: 'NL-C', locationCode: 'WH-QC', asOf: TODAY });
  assert.deepEqual(rows, []);
});

test('adjustment: books only the difference against the adjustment location', async () => {
  const p = await proposeAdjustment(db, { ...base, itemCode: 'HC-B', lotNo: 'B2401', locationCode: 'WH-RM', countedQty: 27 });
  assert.equal(p.systemQty, 30);
  assert.equal(p.lines[0].qty, -3);
  await confirmDraft(db, p.docNo, KEEPER);
  assert.equal((await totals('HC-B')).total_qty, 27);
  await assert.rejects(
    proposeAdjustment(db, { ...base, itemCode: 'HC-B', lotNo: 'B2401', locationCode: 'WH-RM', countedQty: 27 }),
    rejectsWith('NO_DIFFERENCE'),
  );
});

test('reports: expiring lots, below-min items, lot trace', async () => {
  const expiring = await expiringLots(db, 30, TODAY);
  assert.deepEqual(
    expiring.map((r) => [r.lot_no, r.expired]),
    [
      ['A2312', true],
      ['A2401', false],
    ],
  );

  const below = await belowMinItems(db);
  assert.deepEqual(
    below.map((r) => [r.item_code, r.on_hand, r.suggested_order_qty]),
    [
      ['BB-D', 150, 50],
      ['HC-B', 30, 170],
    ],
  );

  const trace = await traceLot(db, 'C2401');
  assert.deepEqual(
    trace.moves.map((m) => [m.doc_type, m.to_location, m.qty]),
    [
      ['RECEIPT', 'WH-RM', 1500],
      ['ISSUE', 'V-PRODUCTION', 300],
    ],
  );
});
