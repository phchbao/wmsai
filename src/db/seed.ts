import { closePeriod, confirmDraft } from '../core/ledger.ts';
import { proposeIssue, proposeReceipt } from '../core/operations.ts';
import type { Actor } from '../core/access.ts';
import type { Db } from './db.ts';

const SEED: Actor = { user: 'seed', role: 'STOREKEEPER' };

export function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function localToday(): string {
  return new Date().toLocaleDateString('sv-SE');
}

interface SeedReceipt {
  item: string;
  lot: string;
  qty: number;
  to: string;
  receivedOffset: number;
  expOffset: number | null;
}

// Offsets are days from `today`, so the demo stays meaningful whenever it is seeded.
const RECEIPTS: SeedReceipt[] = [
  { item: 'HC-A', lot: 'A2312', qty: 15, to: 'WH-RM', receivedOffset: -120, expOffset: -5 },
  { item: 'HC-A', lot: 'A2401', qty: 80, to: 'WH-RM', receivedOffset: -60, expOffset: 10 },
  { item: 'HC-A', lot: 'A2402', qty: 120, to: 'WH-RM', receivedOffset: -30, expOffset: 90 },
  { item: 'HC-B', lot: 'B2401', qty: 30, to: 'WH-RM', receivedOffset: -20, expOffset: 200 },
  { item: 'NL-C', lot: 'C2401', qty: 1500, to: 'WH-RM', receivedOffset: -40, expOffset: null },
  { item: 'NL-C', lot: 'C2402', qty: 800, to: 'WH-RM', receivedOffset: -10, expOffset: null },
  { item: 'NL-C', lot: 'C2403', qty: 200, to: 'WH-QC', receivedOffset: -5, expOffset: null },
  { item: 'BB-D', lot: 'D0001', qty: 150, to: 'WH-RM', receivedOffset: -15, expOffset: null },
];

/** Demo data: a small chemical/plastics raw-material warehouse. Expects an empty database. */
export async function seedDemo(db: Db, today: string): Promise<void> {
  await db.exec(`
    INSERT INTO item (code, name, uom, min_qty, max_qty) VALUES
      ('HC-A', 'Hóa chất A (dung môi)', 'kg', 100, 500),
      ('HC-B', 'Hóa chất B (chất xúc tác)', 'L', 50, 200),
      ('NL-C', 'Hạt nhựa PP', 'kg', 1000, 5000),
      ('BB-D', 'Thùng carton 60x40', 'pcs', 200, NULL);
    INSERT INTO location (code, name, kind) VALUES
      ('WH-RM', 'Kho nguyên liệu', 'INTERNAL'),
      ('WH-QC', 'Khu cách ly / chờ QC', 'INTERNAL'),
      ('V-SUPPLIER', 'Nhà cung cấp (ảo)', 'SUPPLIER'),
      ('V-CUSTOMER', 'Khách hàng (ảo)', 'CUSTOMER'),
      ('V-PRODUCTION', 'Sản xuất (ảo)', 'PRODUCTION'),
      ('V-ADJUST', 'Chênh lệch kiểm kê (ảo)', 'ADJUSTMENT'),
      ('V-SCRAP', 'Hủy (ảo)', 'SCRAP');
  `);

  for (const r of RECEIPTS) {
    const docNo = await proposeReceipt(db, {
      itemCode: r.item,
      lotNo: r.lot,
      qty: r.qty,
      toLocationCode: r.to,
      expDate: r.expOffset === null ? null : addDays(today, r.expOffset),
      docDate: addDays(today, r.receivedOffset),
      actor: SEED,
    });
    await confirmDraft(db, docNo, SEED);
  }

  const issue = await proposeIssue(db, {
    itemCode: 'NL-C',
    qty: 300,
    purpose: 'PRODUCTION',
    lotNo: 'C2401',
    docDate: addDays(today, -3),
    reason: 'Line 1 production',
    actor: SEED,
  });
  await confirmDraft(db, issue.docNo, SEED);

  await closePeriod(db, addDays(today, -45), SEED);
}
