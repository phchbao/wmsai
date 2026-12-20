import type { Db, Queryable } from '../db/db.ts';
import { assertCan, type Actor } from './access.ts';
import { WmsError } from './errors.ts';

export type DocType = 'RECEIPT' | 'ISSUE' | 'TRANSFER' | 'ADJUSTMENT' | 'SCRAP';
export type LocationKind = 'INTERNAL' | 'SUPPLIER' | 'CUSTOMER' | 'PRODUCTION' | 'ADJUSTMENT' | 'SCRAP';

export interface DraftLine {
  itemId: number;
  lotId: number;
  fromLocationId: number;
  toLocationId: number;
  qty: number;
}

export interface DraftInput {
  docType: DocType;
  docDate: string;
  reason?: string;
  createdBy: string;
  lines: DraftLine[];
}

const DOC_PREFIX: Record<DocType, string> = {
  RECEIPT: 'RC',
  ISSUE: 'IS',
  TRANSFER: 'TF',
  ADJUSTMENT: 'AJ',
  SCRAP: 'SC',
};

interface IdRow {
  id: number;
}

export async function findItemId(tx: Queryable, itemCode: string): Promise<number> {
  const { rows } = await tx.query<IdRow>('SELECT id::int AS id FROM item WHERE upper(code) = upper($1)', [itemCode]);
  if (rows.length === 0) throw new WmsError('NOT_FOUND', `Item ${itemCode} not found. Use search_items to find the code.`);
  return rows[0].id;
}

export async function findLocation(tx: Queryable, code: string): Promise<{ id: number; kind: LocationKind }> {
  const { rows } = await tx.query<{ id: number; kind: LocationKind }>(
    'SELECT id::int AS id, kind FROM location WHERE upper(code) = upper($1)',
    [code],
  );
  if (rows.length === 0) throw new WmsError('NOT_FOUND', `Location ${code} not found.`);
  return rows[0];
}

/** The virtual location of a kind (SUPPLIER, CUSTOMER, ...). Seed data creates exactly one per kind. */
export async function findVirtualLocationId(tx: Queryable, kind: LocationKind): Promise<number> {
  const { rows } = await tx.query<IdRow>('SELECT id::int AS id FROM location WHERE kind = $1 ORDER BY id LIMIT 1', [kind]);
  if (rows.length === 0) throw new WmsError('NOT_FOUND', `No ${kind} location configured.`);
  return rows[0].id;
}

export async function findLotId(tx: Queryable, itemId: number, lotNo: string): Promise<number> {
  const { rows } = await tx.query<IdRow>('SELECT id::int AS id FROM lot WHERE item_id = $1 AND upper(lot_no) = upper($2)', [
    itemId,
    lotNo,
  ]);
  if (rows.length === 0) throw new WmsError('NOT_FOUND', `Lot ${lotNo} not found for this item.`);
  return rows[0].id;
}

export async function getClosedThrough(tx: Queryable): Promise<string | null> {
  const { rows } = await tx.query<{ closed_through: string }>(
    "SELECT to_char(closed_through, 'YYYY-MM-DD') AS closed_through FROM period_close WHERE id = 1",
  );
  return rows[0]?.closed_through ?? null;
}

export async function assertPeriodOpen(tx: Queryable, docDate: string): Promise<void> {
  const closedThrough = await getClosedThrough(tx);
  if (closedThrough !== null && docDate <= closedThrough) {
    throw new WmsError('PERIOD_CLOSED', `Stock is closed through ${closedThrough}; use a document date after it.`, {
      closedThrough,
    });
  }
}

/** Creates a DRAFT document. Drafts never touch stock; only confirmDraft does. */
export async function createDraft(db: Db, input: DraftInput): Promise<string> {
  return db.transaction((tx) => insertDraft(tx, input));
}

/** createDraft inside a caller's transaction. */
export async function insertDraft(tx: Queryable, input: DraftInput): Promise<string> {
  if (input.lines.length === 0) throw new WmsError('INVALID_INPUT', 'A document needs at least one line.');
  await assertPeriodOpen(tx, input.docDate);
  const { rows } = await tx.query<{ id: number; doc_no: string }>(
    `INSERT INTO stock_doc (doc_no, doc_type, doc_date, reason, created_by)
     VALUES ($1 || lpad(nextval('stock_doc_no_seq')::text, 6, '0'), $2, $3, $4, $5)
     RETURNING id::int AS id, doc_no`,
    [DOC_PREFIX[input.docType], input.docType, input.docDate, input.reason ?? null, input.createdBy],
  );
  const doc = rows[0];
  await tx.query(
    `INSERT INTO stock_doc_line (doc_id, item_id, lot_id, from_location_id, to_location_id, qty)
     SELECT $1, l.item_id, l.lot_id, l.from_location_id, l.to_location_id, l.qty
     FROM jsonb_to_recordset($2::jsonb)
       AS l(item_id bigint, lot_id bigint, from_location_id bigint, to_location_id bigint, qty numeric)`,
    [doc.id, JSON.stringify(input.lines.map(lineToRecord))],
  );
  return doc.doc_no;
}

/**
 * Posts a DRAFT to the ledger. This is the only function that changes stock, and it is
 * deliberately NOT exposed over MCP: a human confirms (CLI / UI), the AI only proposes.
 */
export async function confirmDraft(db: Db, docNo: string, actor: Actor): Promise<void> {
  assertCan(actor, 'confirm');
  await db.transaction(async (tx) => {
    const doc = await lockDraft(tx, docNo);
    await assertPeriodOpen(tx, doc.doc_date);
    if (doc.doc_type !== 'SCRAP') await assertNoExpiredConsumption(tx, doc.id, doc.doc_date);

    await tx.query(
      `INSERT INTO stock_move (doc_id, doc_line_id, item_id, lot_id, from_location_id, to_location_id, qty, move_date)
       SELECT doc_id, id, item_id, lot_id, from_location_id, to_location_id, qty, $2 FROM stock_doc_line WHERE doc_id = $1`,
      [doc.id, doc.doc_date],
    );
    await tx.query(
      `INSERT INTO stock_quant (item_id, lot_id, location_id, qty)
       SELECT item_id, lot_id, location_id, SUM(delta) FROM (
         SELECT item_id, lot_id, from_location_id AS location_id, -qty AS delta FROM stock_doc_line WHERE doc_id = $1
         UNION ALL
         SELECT item_id, lot_id, to_location_id, qty FROM stock_doc_line WHERE doc_id = $1
       ) d GROUP BY item_id, lot_id, location_id
       ON CONFLICT (item_id, lot_id, location_id) DO UPDATE SET qty = stock_quant.qty + EXCLUDED.qty`,
      [doc.id],
    );
    await assertNoNegativeStock(tx, doc.id);
    await tx.query(`UPDATE stock_doc SET status = 'DONE', confirmed_by = $2, confirmed_at = now() WHERE id = $1`, [
      doc.id,
      actor.user,
    ]);
  });
}

export async function cancelDraft(db: Db, docNo: string, actor: Actor): Promise<void> {
  assertCan(actor, 'cancel');
  await db.transaction(async (tx) => {
    const doc = await lockDraft(tx, docNo);
    await tx.query(`UPDATE stock_doc SET status = 'CANCELLED' WHERE id = $1`, [doc.id]);
  });
}

/** Locks stock up to and including closedThrough. Only moves forward, and only when no draft is left in the range. */
export async function closePeriod(db: Db, closedThrough: string, actor: Actor): Promise<void> {
  assertCan(actor, 'close-period');
  await db.transaction(async (tx) => {
    const current = await getClosedThrough(tx);
    if (current !== null && closedThrough <= current) {
      throw new WmsError('INVALID_INPUT', `Already closed through ${current}.`);
    }
    const { rows } = await tx.query<{ doc_no: string }>(
      `SELECT doc_no FROM stock_doc WHERE status = 'DRAFT' AND doc_date <= $1 ORDER BY doc_no`,
      [closedThrough],
    );
    if (rows.length > 0) {
      throw new WmsError('INVALID_STATE', 'Confirm or cancel these drafts before closing.', {
        drafts: rows.map((r) => r.doc_no),
      });
    }
    await tx.query(
      `INSERT INTO period_close (id, closed_through) VALUES (1, $1)
       ON CONFLICT (id) DO UPDATE SET closed_through = EXCLUDED.closed_through`,
      [closedThrough],
    );
  });
}

interface LockedDoc {
  id: number;
  doc_type: DocType;
  doc_date: string;
}

async function lockDraft(tx: Queryable, docNo: string): Promise<LockedDoc> {
  const { rows } = await tx.query<LockedDoc & { status: string }>(
    `SELECT id::int AS id, doc_type, status, to_char(doc_date, 'YYYY-MM-DD') AS doc_date
     FROM stock_doc WHERE upper(doc_no) = upper($1) FOR UPDATE`,
    [docNo],
  );
  if (rows.length === 0) throw new WmsError('NOT_FOUND', `Document ${docNo} not found.`);
  if (rows[0].status !== 'DRAFT') {
    throw new WmsError('INVALID_STATE', `Document ${docNo} is ${rows[0].status}; only DRAFT can change.`);
  }
  return rows[0];
}

/** Expired lots may be moved internally (e.g. to quarantine) or scrapped, but never consumed or shipped. */
async function assertNoExpiredConsumption(tx: Queryable, docId: number, docDate: string): Promise<void> {
  const { rows } = await tx.query<{ lot_no: string; exp_date: string }>(
    `SELECT lt.lot_no, to_char(lt.exp_date, 'YYYY-MM-DD') AS exp_date
     FROM stock_doc_line dl
     JOIN lot lt ON lt.id = dl.lot_id
     JOIN location dest ON dest.id = dl.to_location_id
     WHERE dl.doc_id = $1 AND dest.kind IN ('CUSTOMER', 'PRODUCTION') AND lt.exp_date < $2`,
    [docId, docDate],
  );
  if (rows.length > 0) {
    throw new WmsError('EXPIRED_LOT', 'Expired lots cannot be issued to production or customers; scrap them instead.', {
      lots: rows,
    });
  }
}

async function assertNoNegativeStock(tx: Queryable, docId: number): Promise<void> {
  const { rows } = await tx.query<{ item_code: string; lot_no: string; location_code: string; qty: number }>(
    `SELECT i.code AS item_code, lt.lot_no, loc.code AS location_code, q.qty::float8 AS qty
     FROM stock_quant q
     JOIN location loc ON loc.id = q.location_id AND loc.kind = 'INTERNAL'
     JOIN item i ON i.id = q.item_id
     JOIN lot lt ON lt.id = q.lot_id
     WHERE q.qty < 0
       AND (q.item_id, q.lot_id, q.location_id) IN (
         SELECT item_id, lot_id, from_location_id FROM stock_doc_line WHERE doc_id = $1)`,
    [docId],
  );
  if (rows.length > 0) {
    throw new WmsError('NEGATIVE_STOCK', 'Not enough stock to confirm; another document used it first. Re-propose.', {
      negative: rows,
    });
  }
}

function lineToRecord(line: DraftLine): Record<string, number> {
  return {
    item_id: line.itemId,
    lot_id: line.lotId,
    from_location_id: line.fromLocationId,
    to_location_id: line.toLocationId,
    qty: line.qty,
  };
}
