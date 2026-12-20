import type { Db, Queryable } from '../db/db.ts';
import { allocate, round3, type AllocationLine, type AvailableQuant, type RemovalStrategy } from './allocate.ts';
import { assertCan, type Actor } from './access.ts';
import { WmsError } from './errors.ts';
import {
  assertPeriodOpen,
  createDraft,
  findItemId,
  findLocation,
  findLotId,
  findVirtualLocationId,
  type DocType,
} from './ledger.ts';

export interface ProposeIssueInput {
  itemCode: string;
  qty: number;
  purpose: 'PRODUCTION' | 'CUSTOMER' | 'SCRAP';
  fromLocationCode?: string;
  lotNo?: string;
  strategy?: RemovalStrategy;
  docDate: string;
  reason?: string;
  actor: Actor;
}

export interface ProposeTransferInput {
  itemCode: string;
  qty: number;
  fromLocationCode: string;
  toLocationCode: string;
  lotNo?: string;
  docDate: string;
  reason?: string;
  actor: Actor;
}

export interface ProposeAdjustmentInput {
  itemCode: string;
  lotNo: string;
  locationCode: string;
  countedQty: number;
  docDate: string;
  reason?: string;
  actor: Actor;
}

export interface ReceiveInput {
  itemCode: string;
  lotNo: string;
  qty: number;
  toLocationCode: string;
  expDate: string | null;
  docDate: string;
  actor: Actor;
}

export interface Proposal {
  docNo: string;
  docType: DocType;
  docDate: string;
  lines: AllocationLine[];
}

/** Issue to production / customer, or scrap. Lots are chosen by the rule engine, never by the AI. */
export async function proposeIssue(db: Db, input: ProposeIssueInput): Promise<Proposal> {
  assertCan(input.actor, 'propose');
  assertPositive(input.qty);
  await assertPeriodOpen(db, input.docDate);
  const itemId = await findItemId(db, input.itemCode);
  const fromLocationId = input.fromLocationCode ? (await findInternalLocation(db, input.fromLocationCode)) : null;
  const lotId = input.lotNo ? await findLotId(db, itemId, input.lotNo) : null;
  const scrap = input.purpose === 'SCRAP';

  const quants = await loadAvailableQuants(db, { itemId, locationId: fromLocationId, lotId });
  const result = allocate(quants, input.qty, {
    strategy: input.strategy ?? 'FEFO',
    asOf: input.docDate,
    includeExpired: scrap,
  });
  if (result.shortageQty > 0) {
    throw new WmsError('SHORTAGE', `Only ${result.allocatedQty} usable (not expired) of ${input.qty} requested. No draft created.`, {
      requested: input.qty,
      available: result.allocatedQty,
    });
  }

  const toLocationId = await findVirtualLocationId(db, input.purpose);
  const docType: DocType = scrap ? 'SCRAP' : 'ISSUE';
  const docNo = await createDraft(db, {
    docType,
    docDate: input.docDate,
    reason: input.reason,
    createdBy: input.actor.user,
    lines: result.lines.map((l) => ({ itemId, lotId: l.lotId, fromLocationId: l.locationId, toLocationId, qty: l.qty })),
  });
  return { docNo, docType, docDate: input.docDate, lines: result.lines };
}

/** Move between two internal locations. Expired lots move only when the lot is named (e.g. to quarantine). */
export async function proposeTransfer(db: Db, input: ProposeTransferInput): Promise<Proposal> {
  assertCan(input.actor, 'propose');
  assertPositive(input.qty);
  await assertPeriodOpen(db, input.docDate);
  const itemId = await findItemId(db, input.itemCode);
  const fromLocationId = await findInternalLocation(db, input.fromLocationCode);
  const toLocationId = await findInternalLocation(db, input.toLocationCode);
  if (fromLocationId === toLocationId) throw new WmsError('INVALID_INPUT', 'Source and destination are the same.');
  const lotId = input.lotNo ? await findLotId(db, itemId, input.lotNo) : null;

  const quants = await loadAvailableQuants(db, { itemId, locationId: fromLocationId, lotId });
  const result = allocate(quants, input.qty, { strategy: 'FEFO', asOf: input.docDate, includeExpired: lotId !== null });
  if (result.shortageQty > 0) {
    throw new WmsError('SHORTAGE', `Only ${result.allocatedQty} available at ${input.fromLocationCode}. No draft created.`, {
      requested: input.qty,
      available: result.allocatedQty,
    });
  }

  const docNo = await createDraft(db, {
    docType: 'TRANSFER',
    docDate: input.docDate,
    reason: input.reason,
    createdBy: input.actor.user,
    lines: result.lines.map((l) => ({ itemId, lotId: l.lotId, fromLocationId: l.locationId, toLocationId, qty: l.qty })),
  });
  return { docNo, docType: 'TRANSFER', docDate: input.docDate, lines: result.lines };
}

/** Cycle count result: books the difference against the ADJUSTMENT virtual location. */
export async function proposeAdjustment(db: Db, input: ProposeAdjustmentInput): Promise<Proposal & { systemQty: number }> {
  assertCan(input.actor, 'propose');
  if (!(input.countedQty >= 0)) throw new WmsError('INVALID_INPUT', 'Counted quantity must be zero or more.');
  await assertPeriodOpen(db, input.docDate);
  const itemId = await findItemId(db, input.itemCode);
  const locationId = await findInternalLocation(db, input.locationCode);
  const lotId = await findLotId(db, itemId, input.lotNo);

  const { rows } = await db.query<{ qty: number }>(
    'SELECT qty::float8 AS qty FROM stock_quant WHERE item_id = $1 AND lot_id = $2 AND location_id = $3',
    [itemId, lotId, locationId],
  );
  const systemQty = rows[0]?.qty ?? 0;
  const diff = round3(input.countedQty - systemQty);
  if (diff === 0) throw new WmsError('NO_DIFFERENCE', `System quantity already equals ${systemQty}. Nothing to adjust.`);

  const adjustmentId = await findVirtualLocationId(db, 'ADJUSTMENT');
  const docNo = await createDraft(db, {
    docType: 'ADJUSTMENT',
    docDate: input.docDate,
    reason: input.reason,
    createdBy: input.actor.user,
    lines: [
      {
        itemId,
        lotId,
        fromLocationId: diff > 0 ? adjustmentId : locationId,
        toLocationId: diff > 0 ? locationId : adjustmentId,
        qty: Math.abs(diff),
      },
    ],
  });
  const line: AllocationLine = {
    lotId,
    lotNo: input.lotNo,
    locationId,
    locationCode: input.locationCode,
    qty: diff,
    expDate: null,
  };
  return { docNo, docType: 'ADJUSTMENT', docDate: input.docDate, lines: [line], systemQty };
}

/** Goods receipt from a supplier; creates the lot when it is new. Used by the CLI and seed data. */
export async function proposeReceipt(db: Db, input: ReceiveInput): Promise<string> {
  assertCan(input.actor, 'propose');
  assertPositive(input.qty);
  const itemId = await findItemId(db, input.itemCode);
  const toLocationId = await findInternalLocation(db, input.toLocationCode);
  const supplierId = await findVirtualLocationId(db, 'SUPPLIER');
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO lot (item_id, lot_no, received_date, exp_date) VALUES ($1, $2, $3, $4)
     ON CONFLICT (item_id, lot_no) DO UPDATE SET lot_no = EXCLUDED.lot_no
     RETURNING id::int AS id`,
    [itemId, input.lotNo, input.docDate, input.expDate],
  );
  return createDraft(db, {
    docType: 'RECEIPT',
    docDate: input.docDate,
    createdBy: input.actor.user,
    lines: [{ itemId, lotId: rows[0].id, fromLocationId: supplierId, toLocationId, qty: input.qty }],
  });
}

async function findInternalLocation(tx: Queryable, code: string): Promise<number> {
  const location = await findLocation(tx, code);
  if (location.kind !== 'INTERNAL') throw new WmsError('INVALID_INPUT', `${code} is not a warehouse location.`);
  return location.id;
}

interface QuantFilter {
  itemId: number;
  locationId: number | null;
  lotId: number | null;
}

async function loadAvailableQuants(tx: Queryable, { itemId, locationId, lotId }: QuantFilter): Promise<AvailableQuant[]> {
  const { rows } = await tx.query<AvailableQuant>(
    `SELECT q.lot_id::int AS "lotId", lt.lot_no AS "lotNo", q.location_id::int AS "locationId",
            loc.code AS "locationCode", q.qty::float8 AS qty,
            to_char(lt.received_date, 'YYYY-MM-DD') AS "receivedDate",
            to_char(lt.exp_date, 'YYYY-MM-DD') AS "expDate"
     FROM stock_quant q
     JOIN location loc ON loc.id = q.location_id AND loc.kind = 'INTERNAL'
     JOIN lot lt ON lt.id = q.lot_id
     WHERE q.item_id = $1 AND q.qty > 0
       AND ($2::bigint IS NULL OR q.location_id = $2)
       AND ($3::bigint IS NULL OR q.lot_id = $3)`,
    [itemId, locationId, lotId],
  );
  return rows;
}

function assertPositive(qty: number): void {
  if (!(qty > 0)) throw new WmsError('INVALID_INPUT', 'Quantity must be greater than zero.');
}
