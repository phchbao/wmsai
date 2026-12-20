import type { Queryable } from '../db/db.ts';
import { round3 } from './allocate.ts';
import { WmsError } from './errors.ts';

export interface StockRow {
  item_code: string;
  item_name: string;
  uom: string;
  location_code: string;
  lot_no: string;
  exp_date: string | null;
  expired: boolean;
  qty: number;
}

export async function searchItems(tx: Queryable, text: string) {
  const { rows } = await tx.query<{ code: string; name: string; uom: string }>(
    `SELECT code, name, uom FROM item
     WHERE code ILIKE '%' || $1 || '%' OR name ILIKE '%' || $1 || '%'
     ORDER BY code LIMIT 20`,
    [text],
  );
  return rows;
}

export async function listLocations(tx: Queryable) {
  const { rows } = await tx.query<{ code: string; name: string; kind: string }>(
    'SELECT code, name, kind FROM location ORDER BY kind, code',
  );
  return rows;
}

/** Physical stock (INTERNAL locations only), per lot, with expired lots flagged. */
export async function stockOnHand(
  tx: Queryable,
  filter: { itemCode?: string; locationCode?: string; lotNo?: string; asOf: string },
) {
  const { rows } = await tx.query<StockRow>(
    `SELECT i.code AS item_code, i.name AS item_name, i.uom, loc.code AS location_code, lt.lot_no,
            to_char(lt.exp_date, 'YYYY-MM-DD') AS exp_date,
            coalesce(lt.exp_date < $4::date, false) AS expired,
            q.qty::float8 AS qty
     FROM stock_quant q
     JOIN item i ON i.id = q.item_id
     JOIN lot lt ON lt.id = q.lot_id
     JOIN location loc ON loc.id = q.location_id AND loc.kind = 'INTERNAL'
     WHERE q.qty <> 0
       AND ($1::text IS NULL OR upper(i.code) = upper($1))
       AND ($2::text IS NULL OR upper(loc.code) = upper($2))
       AND ($3::text IS NULL OR upper(lt.lot_no) = upper($3))
     ORDER BY i.code, lt.exp_date NULLS LAST, lt.lot_no, loc.code`,
    [filter.itemCode ?? null, filter.locationCode ?? null, filter.lotNo ?? null, filter.asOf],
  );
  return { rows, totals: totalsByItem(rows) };
}

/** Lots with stock that expire within `withinDays` of asOf (already-expired lots included). */
export async function expiringLots(tx: Queryable, withinDays: number, asOf: string) {
  const { rows } = await tx.query<StockRow & { days_left: number }>(
    `SELECT i.code AS item_code, i.name AS item_name, i.uom, loc.code AS location_code, lt.lot_no,
            to_char(lt.exp_date, 'YYYY-MM-DD') AS exp_date, lt.exp_date < $2::date AS expired,
            (lt.exp_date - $2::date) AS days_left, q.qty::float8 AS qty
     FROM stock_quant q
     JOIN item i ON i.id = q.item_id
     JOIN lot lt ON lt.id = q.lot_id
     JOIN location loc ON loc.id = q.location_id AND loc.kind = 'INTERNAL'
     WHERE q.qty > 0 AND lt.exp_date IS NOT NULL AND lt.exp_date <= $2::date + $1::int
     ORDER BY lt.exp_date, i.code, lt.lot_no`,
    [withinDays, asOf],
  );
  return rows;
}

/** Items whose physical stock is below min_qty; suggests ordering up to max_qty (or min_qty). */
export async function belowMinItems(tx: Queryable) {
  const { rows } = await tx.query<{
    item_code: string;
    item_name: string;
    uom: string;
    on_hand: number;
    min_qty: number;
    max_qty: number | null;
    suggested_order_qty: number;
  }>(
    `WITH on_hand AS (
       SELECT q.item_id, SUM(q.qty) AS qty
       FROM stock_quant q JOIN location loc ON loc.id = q.location_id AND loc.kind = 'INTERNAL'
       GROUP BY q.item_id)
     SELECT i.code AS item_code, i.name AS item_name, i.uom,
            coalesce(oh.qty, 0)::float8 AS on_hand, i.min_qty::float8 AS min_qty, i.max_qty::float8 AS max_qty,
            (coalesce(i.max_qty, i.min_qty) - coalesce(oh.qty, 0))::float8 AS suggested_order_qty
     FROM item i LEFT JOIN on_hand oh ON oh.item_id = i.id
     WHERE coalesce(oh.qty, 0) < i.min_qty
     ORDER BY i.code`,
  );
  return rows;
}

/** Full history of a lot: every confirmed move, oldest first. */
export async function traceLot(tx: Queryable, lotNo: string, itemCode?: string) {
  const { rows: lots } = await tx.query<{ id: number; item_code: string; lot_no: string; received_date: string; exp_date: string | null }>(
    `SELECT lt.id::int AS id, i.code AS item_code, lt.lot_no,
            to_char(lt.received_date, 'YYYY-MM-DD') AS received_date, to_char(lt.exp_date, 'YYYY-MM-DD') AS exp_date
     FROM lot lt JOIN item i ON i.id = lt.item_id
     WHERE upper(lt.lot_no) = upper($1) AND ($2::text IS NULL OR upper(i.code) = upper($2))`,
    [lotNo, itemCode ?? null],
  );
  if (lots.length === 0) throw new WmsError('NOT_FOUND', `Lot ${lotNo} not found.`);
  if (lots.length > 1) {
    throw new WmsError('INVALID_INPUT', `Lot ${lotNo} exists for several items; pass item_code.`, {
      items: lots.map((l) => l.item_code),
    });
  }
  const { rows: moves } = await tx.query<{
    doc_no: string;
    doc_type: string;
    move_date: string;
    from_location: string;
    to_location: string;
    qty: number;
  }>(
    `SELECT d.doc_no, d.doc_type, to_char(m.move_date, 'YYYY-MM-DD') AS move_date,
            f.code AS from_location, t.code AS to_location, m.qty::float8 AS qty
     FROM stock_move m
     JOIN stock_doc d ON d.id = m.doc_id
     JOIN location f ON f.id = m.from_location_id
     JOIN location t ON t.id = m.to_location_id
     WHERE m.lot_id = $1
     ORDER BY m.move_date, m.id`,
    [lots[0].id],
  );
  const { id: _id, ...lot } = lots[0];
  return { lot, moves };
}

export async function getDocument(tx: Queryable, docNo: string) {
  const { rows: docs } = await tx.query<{
    id: number;
    doc_no: string;
    doc_type: string;
    status: string;
    doc_date: string;
    reason: string | null;
    created_by: string;
    confirmed_by: string | null;
  }>(
    `SELECT id::int AS id, doc_no, doc_type, status, to_char(doc_date, 'YYYY-MM-DD') AS doc_date,
            reason, created_by, confirmed_by
     FROM stock_doc WHERE upper(doc_no) = upper($1)`,
    [docNo],
  );
  if (docs.length === 0) throw new WmsError('NOT_FOUND', `Document ${docNo} not found.`);
  const { id, ...doc } = docs[0];
  const { rows: lines } = await tx.query<{
    item_code: string;
    lot_no: string;
    from_location: string;
    to_location: string;
    qty: number;
  }>(
    `SELECT i.code AS item_code, lt.lot_no, f.code AS from_location, t.code AS to_location, dl.qty::float8 AS qty
     FROM stock_doc_line dl
     JOIN item i ON i.id = dl.item_id
     JOIN lot lt ON lt.id = dl.lot_id
     JOIN location f ON f.id = dl.from_location_id
     JOIN location t ON t.id = dl.to_location_id
     WHERE dl.doc_id = $1 ORDER BY dl.id`,
    [id],
  );
  return { ...doc, lines };
}

export async function listDocuments(tx: Queryable, filter: { status?: string; limit: number }) {
  const { rows } = await tx.query<{ doc_no: string; doc_type: string; status: string; doc_date: string; reason: string | null }>(
    `SELECT doc_no, doc_type, status, to_char(doc_date, 'YYYY-MM-DD') AS doc_date, reason
     FROM stock_doc WHERE ($1::text IS NULL OR status = upper($1))
     ORDER BY id DESC LIMIT $2`,
    [filter.status ?? null, filter.limit],
  );
  return rows;
}

function totalsByItem(rows: StockRow[]) {
  const totals = new Map<string, { item_code: string; uom: string; total_qty: number; usable_qty: number }>();
  for (const r of rows) {
    const t = totals.get(r.item_code) ?? { item_code: r.item_code, uom: r.uom, total_qty: 0, usable_qty: 0 };
    t.total_qty = round3(t.total_qty + r.qty);
    if (!r.expired) t.usable_qty = round3(t.usable_qty + r.qty);
    totals.set(r.item_code, t);
  }
  return [...totals.values()];
}
