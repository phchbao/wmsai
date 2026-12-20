import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import ExcelJS from 'exceljs';
import { openMemoryDb, type Db } from '../src/db/db.ts';
import { seedDemo } from '../src/db/seed.ts';
import type { Actor } from '../src/core/access.ts';
import { WmsError } from '../src/core/errors.ts';
import { importTemplate, importWorkbook, type RowIssue } from '../src/core/import.ts';
import { confirmDraft } from '../src/core/ledger.ts';
import { getDocument, stockOnHand } from '../src/core/queries.ts';

const TODAY = '2026-12-20';
let db: Db;

beforeEach(async () => {
  db = await openMemoryDb();
  await seedDemo(db, TODAY);
});

const KEEPER: Actor = { user: 'minh.kho', role: 'STOREKEEPER' };
const opts = { docDate: TODAY, actor: KEEPER, fileName: 'ton-dau-ky.xlsx' };

/** A filled-in copy of the real template. */
async function workbook(sheets: Record<string, unknown[][]>): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(new Uint8Array(await importTemplate()).buffer);
  for (const [name, rows] of Object.entries(sheets)) wb.getWorksheet(name)?.addRows(rows);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

async function errorsOf(file: Buffer): Promise<RowIssue[]> {
  const err = await importWorkbook(db, file, { ...opts, dryRun: true }).catch((e: unknown) => e);
  assert.ok(err instanceof WmsError && err.code === 'INVALID_INPUT', String(err));
  return (err.details?.errors ?? []) as RowIssue[];
}

async function itemCount(): Promise<number> {
  const { rows } = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM item');
  return rows[0].n;
}

const validFile = () =>
  workbook({
    'Hàng hóa': [
      ['dm-e', 'Dầu máy E', 'L', 20, 100],
      ['HC-A', 'Hóa chất A (dung môi, đổi tên)', 'kg', 150, 600],
    ],
    'Vị trí': [['wh-fg', 'Kho thành phẩm']],
    'Tồn đầu kỳ': [
      ['DM-E', 'WH-FG', 'E001', 40, new Date(Date.UTC(2027, 5, 30)), '01/12/2026'],
      ['DM-E', 'WH-RM', 'E001', '12,5', '30/06/2027', null],
      ['HC-A', 'WH-RM', 'A2501', 60, '2027-03-31', null],
    ],
  });

test('template: three data sheets with required headers, plus a guide', async () => {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(new Uint8Array(await importTemplate()).buffer);
  assert.deepEqual(wb.worksheets.map((w) => w.name), ['Hàng hóa', 'Vị trí', 'Tồn đầu kỳ', 'Hướng dẫn']);
  const headers = wb.getWorksheet('Tồn đầu kỳ')?.getRow(1).values as ExcelJS.CellValue[];
  assert.deepEqual(headers.slice(1), ['Mã hàng*', 'Mã vị trí*', 'Số lô*', 'Số lượng*', 'Hạn dùng', 'Ngày nhập']);
});

test('dry run reports what would change and writes nothing', async () => {
  const before = await itemCount();
  const result = await importWorkbook(db, await validFile(), { ...opts, dryRun: true });
  assert.deepEqual(result, {
    dryRun: true,
    items: { created: 1, updated: 1 },
    locations: { created: 1, updated: 0 },
    openingLines: 3,
    docNo: null,
    warnings: [],
  });
  assert.equal(await itemCount(), before);
});

test('import: master data saved, opening stock is one draft that changes stock only when confirmed', async () => {
  const result = await importWorkbook(db, await validFile(), { ...opts, dryRun: false });
  const docNo = result.docNo ?? '';
  assert.match(docNo, /^AJ/);
  const doc = await getDocument(db, docNo);
  assert.equal(doc.status, 'DRAFT');
  assert.equal(doc.reason, 'Tồn đầu kỳ nhập từ Excel (ton-dau-ky.xlsx)');
  assert.equal(doc.lines.length, 3);
  assert.equal((await stockOnHand(db, { itemCode: 'DM-E', asOf: TODAY })).totals.length, 0);

  await confirmDraft(db, docNo, KEEPER);
  const dme = await stockOnHand(db, { itemCode: 'DM-E', asOf: TODAY });
  assert.deepEqual(dme.totals, [{ item_code: 'DM-E', uom: 'L', total_qty: 52.5, usable_qty: 52.5 }]);
  const hca = await stockOnHand(db, { itemCode: 'HC-A', asOf: TODAY });
  assert.equal(hca.totals[0].total_qty, 275);

  const { rows } = await db.query<{ name: string; min_qty: number; exp: string; received: string }>(
    `SELECT i.name, i.min_qty::float8 AS min_qty, to_char(l.exp_date, 'YYYY-MM-DD') AS exp, to_char(l.received_date, 'YYYY-MM-DD') AS received
     FROM item i JOIN lot l ON l.item_id = i.id WHERE l.lot_no IN ('E001', 'A2501') ORDER BY l.lot_no`,
  );
  assert.deepEqual(rows, [
    { name: 'Hóa chất A (dung môi, đổi tên)', min_qty: 150, exp: '2027-03-31', received: TODAY },
    { name: 'Dầu máy E', min_qty: 20, exp: '2027-06-30', received: '2026-12-01' },
  ]);
});

test('every bad row is reported with its sheet and row number; nothing is written', async () => {
  const before = await itemCount();
  const file = await workbook({
    'Hàng hóa': [
      ['NEW-1', 'Hàng mới', 'kg', 10, 5],
      ['NEW-2', '', 'kg'],
      ['NEW-3', 'Hàng 3', 'kg'],
      ['new-3', 'Trùng mã', 'kg'],
    ],
    'Vị trí': [['V-SCRAP', 'Đổi tên vị trí ảo']],
    'Tồn đầu kỳ': [
      ['XX-9', 'WH-RM', 'L1', 5],
      ['HC-B', 'NO-LOC', 'L2', 0],
      ['HC-B', 'V-ADJUST', 'L3', 5],
      ['HC-A', 'WH-RM', 'A2401', 5, '2027-01-01'],
      ['HC-B', 'WH-RM', 'L4', 1, '31/02/2027'],
    ],
  });
  const errors = await errorsOf(file);
  assert.deepEqual(
    errors.map((e) => `${e.sheet}:${e.row}`),
    ['Hàng hóa:2', 'Hàng hóa:3', 'Hàng hóa:5', 'Vị trí:2', 'Tồn đầu kỳ:2', 'Tồn đầu kỳ:3', 'Tồn đầu kỳ:4', 'Tồn đầu kỳ:5', 'Tồn đầu kỳ:6'],
  );
  assert.match(errors[7].message, /A2401 đã có với hạn dùng 2026-12-30/);
  assert.equal(await itemCount(), before);
});

test('existing stock of the same lot and location is a warning, not an error', async () => {
  const file = await workbook({ 'Tồn đầu kỳ': [['HC-A', 'WH-RM', 'A2402', 10, '2027-03-20']] });
  const result = await importWorkbook(db, file, { ...opts, dryRun: true });
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0].message, /đang có tồn 120; phiếu sẽ cộng thêm 10/);
});

test('missing header or an empty file is refused', async () => {
  const wb = new ExcelJS.Workbook();
  wb.addWorksheet('Hàng hóa').addRows([['Mã', 'Tên'], ['X', 'Y']]);
  const wrongHeaders = await errorsOf(Buffer.from(await wb.xlsx.writeBuffer()));
  assert.match(wrongHeaders[0].message, /Thiếu cột Mã hàng, Tên hàng, ĐVT/);
  assert.match((await errorsOf(await workbook({})))[0].message, /không có dòng dữ liệu/);
  await assert.rejects(importWorkbook(db, Buffer.from('not excel'), { ...opts, dryRun: true }), /không đọc được/);
});
