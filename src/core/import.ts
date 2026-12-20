import ExcelJS from 'exceljs';
import type { Db, Queryable } from '../db/db.ts';
import { assertCan, type Actor } from './access.ts';
import { WmsError } from './errors.ts';
import { findVirtualLocationId, insertDraft, type DraftLine } from './ledger.ts';

// Opening data from Excel: items, warehouse locations and opening stock by lot. Master data is upserted;
// opening stock becomes ONE adjustment DRAFT, so stock only changes when a storekeeper confirms it.

export interface ImportOptions {
  docDate: string;
  actor: Actor;
  dryRun: boolean;
  fileName?: string;
}

export interface RowIssue {
  sheet: string;
  row: number;
  message: string;
}

export interface ImportResult {
  dryRun: boolean;
  items: { created: number; updated: number };
  locations: { created: number; updated: number };
  openingLines: number;
  docNo: string | null;
  warnings: RowIssue[];
}

interface ItemRow { row: number; code: string; name: string; uom: string; minQty: number; maxQty: number | null }
interface LocationRow { row: number; code: string; name: string }
interface OpeningRow { row: number; itemCode: string; locationCode: string; lotNo: string; qty: number; expDate: string | null; receivedDate: string | null }

interface Column { key: string; header: string; required: boolean; width: number }

/** A header ending in `*` is required. */
const col = (key: string, header: string, width = 16): Column => ({ key, header: header.replace('*', ''), required: header.endsWith('*'), width });

const SHEETS = {
  items: { name: 'Hàng hóa', columns: [col('code', 'Mã hàng*'), col('name', 'Tên hàng*', 36), col('uom', 'ĐVT*', 10), col('min', 'Tồn tối thiểu'), col('max', 'Tồn tối đa')] },
  locations: { name: 'Vị trí', columns: [col('code', 'Mã vị trí*'), col('name', 'Tên vị trí*', 36)] },
  opening: {
    name: 'Tồn đầu kỳ',
    columns: [col('item', 'Mã hàng*'), col('location', 'Mã vị trí*'), col('lot', 'Số lô*'), col('qty', 'Số lượng*'), col('exp', 'Hạn dùng'), col('received', 'Ngày nhập')],
  },
};
const SHEET_ORDER = Object.values(SHEETS).map((sh) => sh.name);
const MAX_ROWS = 5000;

const GUIDE = [
  'Cách dùng file mẫu',
  '1. Điền 3 sheet: Hàng hóa, Vị trí, Tồn đầu kỳ. Cột có dấu * là bắt buộc. Giữ nguyên dòng tiêu đề và tên sheet.',
  '2. Hàng hóa / Vị trí đã có (trùng mã) sẽ được cập nhật tên, ĐVT, tồn min/max. Có thể bỏ trống sheet nếu không cần.',
  '3. Tồn đầu kỳ: mỗi dòng là một lô tại một vị trí. Mã hàng / mã vị trí phải có trong file hoặc đã có trong hệ thống.',
  '4. Ngày ghi dạng 2026-12-31 hoặc 31/12/2026. Số lượng > 0.',
  '5. Trên web: Nhập từ Excel → Kiểm tra (chưa ghi gì) → Nhập. Tồn đầu kỳ thành MỘT phiếu điều chỉnh chờ duyệt;',
  '   tồn kho chỉ thay đổi khi thủ kho bấm "Duyệt & ghi sổ".',
];

/** The blank template users download. */
export async function importTemplate(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  for (const sheet of Object.values(SHEETS)) {
    const ws = wb.addWorksheet(sheet.name, { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = sheet.columns.map((c) => ({ header: c.required ? `${c.header}*` : c.header, width: c.width }));
    ws.getRow(1).font = { bold: true };
  }
  const guide = wb.addWorksheet('Hướng dẫn');
  guide.getColumn(1).width = 110;
  for (const line of GUIDE) guide.addRow([line]);
  guide.getRow(1).font = { bold: true };
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/** Validates the whole file first; writes nothing unless every row is valid (and not on a dry run). */
export async function importWorkbook(db: Db, file: Buffer, opts: ImportOptions): Promise<ImportResult> {
  assertCan(opts.actor, 'import');
  const errors: RowIssue[] = [];
  const sheets = readSheets(await loadWorkbook(file), errors);
  return db.transaction(async (tx) => {
    const plan = await planImport(tx, sheets, errors);
    if (errors.length > 0) throw new WmsError('INVALID_INPUT', `File có ${errors.length} lỗi, chưa nhập gì.`, { errors: errors.sort(bySheetAndRow) });
    const docNo = opts.dryRun ? null : await writeImport(tx, plan, opts);
    return {
      dryRun: opts.dryRun,
      items: countUpserts(sheets.items, plan.itemCodes),
      locations: countUpserts(sheets.locations, plan.locationKinds),
      openingLines: sheets.opening.length,
      docNo,
      warnings: plan.warnings,
    };
  });
}

async function loadWorkbook(file: Buffer): Promise<ExcelJS.Workbook> {
  const wb = new ExcelJS.Workbook();
  try {
    return await wb.xlsx.load(new Uint8Array(file).buffer);
  } catch {
    throw new WmsError('INVALID_INPUT', 'File không đọc được. Hãy lưu lại dạng Excel (.xlsx) từ file mẫu.');
  }
}

interface Sheets {
  items: ItemRow[];
  locations: LocationRow[];
  opening: OpeningRow[];
}

function readSheets(wb: ExcelJS.Workbook, errors: RowIssue[]): Sheets {
  const ctx = { wb, errors };
  const sheets = {
    items: readSheet(ctx, SHEETS.items, itemFromCells),
    locations: readSheet(ctx, SHEETS.locations, locationFromCells),
    opening: readSheet(ctx, SHEETS.opening, openingFromCells),
  };
  errors.push(
    ...duplicateIssues(SHEETS.items.name, sheets.items, (r) => r.code),
    ...duplicateIssues(SHEETS.locations.name, sheets.locations, (r) => r.code),
    ...duplicateIssues(SHEETS.opening.name, sheets.opening, (r) => `${r.itemCode} / ${r.locationCode} / ${r.lotNo.toUpperCase()}`),
  );
  if (sheets.items.length + sheets.locations.length + sheets.opening.length === 0 && errors.length === 0) {
    errors.push({ sheet: '', row: 0, message: 'File không có dòng dữ liệu nào.' });
  }
  return sheets;
}

type Cells = Record<string, string>;

function readSheet<T>(
  { wb, errors }: { wb: ExcelJS.Workbook; errors: RowIssue[] },
  sheet: { name: string; columns: Column[] },
  fromCells: (cells: Cells, f: FieldReader) => T | null,
): (T & { row: number })[] {
  const ws = wb.worksheets.find((w) => normalize(w.name) === normalize(sheet.name));
  if (!ws) return [];
  const positions = new Map<string, number>();
  ws.getRow(1).eachCell((cell, colNumber) => positions.set(normalize(cellText(cell.value).replace('*', '')), colNumber));
  const missing = sheet.columns.filter((c) => c.required && !positions.has(normalize(c.header)));
  const sheetError = missing.length > 0 ? `Thiếu cột ${missing.map((c) => c.header).join(', ')}. Dùng đúng file mẫu.` : ws.rowCount - 1 > MAX_ROWS ? `Tối đa ${MAX_ROWS} dòng mỗi sheet.` : null;
  if (sheetError) {
    errors.push({ sheet: sheet.name, row: 1, message: sheetError });
    return [];
  }
  const rows: (T & { row: number })[] = [];
  for (let r = 2; r <= ws.rowCount; r++) {
    const cells: Cells = {};
    for (const c of sheet.columns) cells[c.key] = cellText(ws.getRow(r).getCell(positions.get(normalize(c.header)) ?? 0).value).trim();
    if (Object.values(cells).every((v) => v === '')) continue;
    const parsed = fromCells(cells, fieldReader((message) => errors.push({ sheet: sheet.name, row: r, message })));
    if (parsed) rows.push({ ...parsed, row: r });
  }
  return rows;
}

function itemFromCells(c: Cells, f: FieldReader): Omit<ItemRow, 'row'> | null {
  const code = f.code(c.code, 'Mã hàng');
  const name = f.text(c.name, 'Tên hàng', 200);
  const uom = f.text(c.uom, 'ĐVT', 20);
  const minQty = c.min === '' ? 0 : f.number(c.min, 'Tồn tối thiểu');
  const maxQty = c.max === '' ? null : f.number(c.max, 'Tồn tối đa');
  if (minQty !== null && minQty < 0) f.issue('Tồn tối thiểu không được âm.');
  if (minQty !== null && maxQty !== null && maxQty < minQty) f.issue('Tồn tối đa phải ≥ tồn tối thiểu.');
  if (code === null || name === null || uom === null || minQty === null || (c.max !== '' && maxQty === null)) return null;
  return { code, name, uom, minQty, maxQty };
}

function locationFromCells(c: Cells, f: FieldReader): Omit<LocationRow, 'row'> | null {
  const code = f.code(c.code, 'Mã vị trí');
  const name = f.text(c.name, 'Tên vị trí', 200);
  return code === null || name === null ? null : { code, name };
}

function openingFromCells(c: Cells, f: FieldReader): Omit<OpeningRow, 'row'> | null {
  const itemCode = f.code(c.item, 'Mã hàng');
  const locationCode = f.code(c.location, 'Mã vị trí');
  const lotNo = f.text(c.lot, 'Số lô', 50);
  const qty = f.number(c.qty, 'Số lượng');
  if (qty !== null && !(qty > 0)) f.issue('Số lượng phải > 0.');
  const expDate = c.exp === '' ? null : f.date(c.exp, 'Hạn dùng');
  const receivedDate = c.received === '' ? null : f.date(c.received, 'Ngày nhập');
  if (itemCode === null || locationCode === null || lotNo === null || qty === null || !(qty > 0)) return null;
  if ((c.exp !== '' && expDate === null) || (c.received !== '' && receivedDate === null)) return null;
  return { itemCode, locationCode, lotNo, qty, expDate, receivedDate };
}

type FieldReader = ReturnType<typeof fieldReader>;

/** Cell parsers for one row: each returns null and reports the problem when the value is unusable. */
function fieldReader(issue: (message: string) => void) {
  const fail = (message: string): null => {
    issue(message);
    return null;
  };
  const text = (value: string, label: string, max: number): string | null => {
    if (value === '') return fail(`Thiếu ${label}.`);
    if (value.length > max) return fail(`${label} dài quá ${max} ký tự.`);
    return value;
  };
  return {
    issue,
    text,
    code: (value: string, label: string) => text(value, label, 50)?.toUpperCase() ?? null,
    number(value: string, label: string): number | null {
      const n = Number(value.replace(/\s/g, '').replace(/,(?=\d+$)/, '.'));
      if (value === '' || !Number.isFinite(n)) return fail(`${label} "${value}" không phải số.`);
      return Math.round(n * 1000) / 1000;
    },
    date(value: string, label: string): string | null {
      const vn = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value);
      const iso = vn ? `${vn[3]}-${vn[2].padStart(2, '0')}-${vn[1].padStart(2, '0')}` : value;
      const ok = /^\d{4}-\d{2}-\d{2}$/.test(iso) && new Date(`${iso}T00:00:00Z`).toISOString().startsWith(iso);
      return ok ? iso : fail(`${label} "${value}" không phải ngày hợp lệ (2026-12-31 hoặc 31/12/2026).`);
    },
  };
}

/** Excel cells can hold numbers, dates (as UTC midnight), formulas, rich text or hyperlinks. */
function cellText(value: ExcelJS.CellValue): string {
  if (value == null) return '';
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString().slice(0, 10);
  if (typeof value !== 'object') return String(value);
  if ('result' in value) return cellText(value.result as ExcelJS.CellValue);
  if ('richText' in value) return value.richText.map((t) => t.text).join('');
  if ('text' in value) return String(value.text);
  return '';
}

function normalize(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd').trim().toLowerCase();
}

function duplicateIssues<T extends { row: number }>(sheet: string, rows: T[], key: (r: T) => string): RowIssue[] {
  const firstRow = new Map<string, number>();
  const issues: RowIssue[] = [];
  for (const r of rows) {
    const k = key(r);
    const first = firstRow.get(k);
    if (first === undefined) firstRow.set(k, r.row);
    else issues.push({ sheet, row: r.row, message: `Trùng với dòng ${first} (${k}).` });
  }
  return issues;
}

const bySheetAndRow = (a: RowIssue, b: RowIssue) => SHEET_ORDER.indexOf(a.sheet) - SHEET_ORDER.indexOf(b.sheet) || a.row - b.row;

interface Plan {
  sheets: Sheets;
  errors: RowIssue[];
  warnings: RowIssue[];
  /** Existing item codes (upper case) → item id. */
  itemCodes: Map<string, number>;
  /** Existing location codes (upper case) → kind / id. */
  locationKinds: Map<string, string>;
  locationIds: Map<string, number>;
  /** `ITEM|LOT` → existing lot. */
  lots: Map<string, { id: number; expDate: string | null }>;
}

const lotKey = (r: OpeningRow) => `${r.itemCode}|${r.lotNo.toUpperCase()}`;

async function planImport(tx: Queryable, sheets: Sheets, errors: RowIssue[]): Promise<Plan> {
  const items = await tx.query<{ code: string; id: number }>(
    'SELECT upper(code) AS code, id::int AS id FROM item WHERE upper(code) = ANY($1::text[])',
    [[...new Set([...sheets.items.map((r) => r.code), ...sheets.opening.map((r) => r.itemCode)])]],
  );
  const locations = await tx.query<{ code: string; id: number; kind: string }>(
    'SELECT upper(code) AS code, id::int AS id, kind FROM location WHERE upper(code) = ANY($1::text[])',
    [[...new Set([...sheets.locations.map((r) => r.code), ...sheets.opening.map((r) => r.locationCode)])]],
  );
  const plan: Plan = {
    sheets,
    errors,
    warnings: [],
    itemCodes: new Map(items.rows.map((r) => [r.code, r.id])),
    locationKinds: new Map(locations.rows.map((r) => [r.code, r.kind])),
    locationIds: new Map(locations.rows.map((r) => [r.code, r.id])),
    lots: new Map(),
  };
  for (const r of sheets.locations) {
    const kind = plan.locationKinds.get(r.code);
    if (kind !== undefined && kind !== 'INTERNAL') errors.push({ sheet: SHEETS.locations.name, row: r.row, message: `${r.code} là vị trí ảo của hệ thống, không sửa được.` });
  }
  checkOpeningRows(plan, await loadExistingLots(tx, plan));
  return plan;
}

/** Fills plan.lots and returns the current stock per `ITEM|LOT|LOCATION`. */
async function loadExistingLots(tx: Queryable, plan: Plan): Promise<Map<string, number>> {
  const { rows } = await tx.query<{ key: string; id: number; exp_date: string | null; location: string | null; qty: number }>(
    `SELECT upper(i.code) || '|' || upper(lt.lot_no) AS key, lt.id::int AS id, to_char(lt.exp_date, 'YYYY-MM-DD') AS exp_date,
            upper(loc.code) AS location, q.qty::float8 AS qty
     FROM lot lt JOIN item i ON i.id = lt.item_id
     LEFT JOIN stock_quant q ON q.lot_id = lt.id AND q.qty <> 0
     LEFT JOIN location loc ON loc.id = q.location_id AND loc.kind = 'INTERNAL'
     WHERE upper(i.code) || '|' || upper(lt.lot_no) = ANY($1::text[])`,
    [plan.sheets.opening.map(lotKey)],
  );
  const stockAt = new Map<string, number>();
  for (const r of rows) {
    plan.lots.set(r.key, { id: r.id, expDate: r.exp_date });
    if (r.location) stockAt.set(`${r.key}|${r.location}`, r.qty);
  }
  return stockAt;
}

function checkOpeningRows(plan: Plan, stockAt: Map<string, number>): void {
  const sheetItems = new Set(plan.sheets.items.map((r) => r.code));
  const sheetLocations = new Set(plan.sheets.locations.map((r) => r.code));
  const fileLotExp = new Map<string, string | null>();
  for (const r of plan.sheets.opening) {
    const issue = (message: string) => plan.errors.push({ sheet: SHEETS.opening.name, row: r.row, message });
    const kind = plan.locationKinds.get(r.locationCode);
    const key = lotKey(r);
    const fileExp = fileLotExp.get(key);
    const lot = plan.lots.get(key);
    const current = stockAt.get(`${key}|${r.locationCode}`);
    if (!sheetItems.has(r.itemCode) && !plan.itemCodes.has(r.itemCode)) issue(`Mã hàng ${r.itemCode} chưa có; thêm vào sheet ${SHEETS.items.name}.`);
    if (kind === undefined && !sheetLocations.has(r.locationCode)) issue(`Mã vị trí ${r.locationCode} chưa có; thêm vào sheet ${SHEETS.locations.name}.`);
    if (kind !== undefined && kind !== 'INTERNAL') issue(`${r.locationCode} là vị trí ảo, không chứa tồn.`);
    if (fileExp !== undefined && fileExp !== r.expDate) issue(`Lô ${r.lotNo} có hạn dùng khác với dòng trên cùng lô.`);
    if (lot && lot.expDate !== r.expDate) issue(`Lô ${r.lotNo} đã có với hạn dùng ${lot.expDate ?? '(trống)'}, khác file (${r.expDate ?? 'trống'}).`);
    if (current !== undefined) plan.warnings.push({ sheet: SHEETS.opening.name, row: r.row, message: `Lô ${r.lotNo} tại ${r.locationCode} đang có tồn ${current}; phiếu sẽ cộng thêm ${r.qty}.` });
    if (fileExp === undefined) fileLotExp.set(key, r.expDate);
  }
}

function countUpserts(rows: { code: string }[], existing: Map<string, unknown>): { created: number; updated: number } {
  const updated = rows.filter((r) => existing.has(r.code)).length;
  return { created: rows.length - updated, updated };
}

async function writeImport(tx: Queryable, plan: Plan, opts: ImportOptions): Promise<string | null> {
  const { items, locations, opening } = plan.sheets;
  const itemIds = await upsertItems(tx, items, plan.itemCodes);
  const locationIds = await upsertLocations(tx, locations, plan.locationIds);
  if (opening.length === 0) return null;

  const lotIds = await insertNewLots(tx, plan, { itemIds, docDate: opts.docDate });
  const adjustmentId = await findVirtualLocationId(tx, 'ADJUSTMENT');
  const lines: DraftLine[] = opening.map((r) => ({
    itemId: mustGet(itemIds, r.itemCode),
    lotId: mustGet(lotIds, lotKey(r)),
    fromLocationId: adjustmentId,
    toLocationId: mustGet(locationIds, r.locationCode),
    qty: r.qty,
  }));
  const reason = `Tồn đầu kỳ nhập từ Excel${opts.fileName ? ` (${opts.fileName})` : ''}`;
  return insertDraft(tx, { docType: 'ADJUSTMENT', docDate: opts.docDate, reason, createdBy: opts.actor.user, lines });
}

/** Inserts the lots that do not exist yet (the first row of a lot decides its dates); returns every lot id by key. */
async function insertNewLots(tx: Queryable, plan: Plan, ctx: { itemIds: Map<string, number>; docDate: string }): Promise<Map<string, number>> {
  const records = new Map<string, unknown>();
  for (const r of plan.sheets.opening) {
    const key = lotKey(r);
    if (plan.lots.has(key) || records.has(key)) continue;
    records.set(key, { item_id: mustGet(ctx.itemIds, r.itemCode), lot_no: r.lotNo, received_date: r.receivedDate ?? ctx.docDate, exp_date: r.expDate });
  }
  const { rows } = await tx.query<{ key: string; id: number }>(
    `INSERT INTO lot (item_id, lot_no, received_date, exp_date)
     SELECT l.item_id, l.lot_no, l.received_date, l.exp_date
     FROM jsonb_to_recordset($1::jsonb) AS l(item_id bigint, lot_no text, received_date date, exp_date date)
     RETURNING (SELECT upper(code) FROM item WHERE id = lot.item_id) || '|' || upper(lot_no) AS key, id::int AS id`,
    [JSON.stringify([...records.values()])],
  );
  return new Map([...[...plan.lots].map(([k, v]) => [k, v.id] as const), ...rows.map((r) => [r.key, r.id] as const)]);
}

async function upsertItems(tx: Queryable, rows: ItemRow[], existing: Map<string, number>): Promise<Map<string, number>> {
  const { rows: saved } = await tx.query<{ code: string; id: number }>(
    `UPDATE item SET name = r.name, uom = r.uom, min_qty = r.min_qty, max_qty = r.max_qty
     FROM jsonb_to_recordset($1::jsonb) AS r(code text, name text, uom text, min_qty numeric, max_qty numeric)
     WHERE upper(item.code) = r.code
     RETURNING upper(item.code) AS code, item.id::int AS id`,
    [JSON.stringify(rows.filter((r) => existing.has(r.code)).map(itemRecord))],
  );
  const { rows: created } = await tx.query<{ code: string; id: number }>(
    `INSERT INTO item (code, name, uom, min_qty, max_qty)
     SELECT r.code, r.name, r.uom, r.min_qty, r.max_qty
     FROM jsonb_to_recordset($1::jsonb) AS r(code text, name text, uom text, min_qty numeric, max_qty numeric)
     RETURNING code, id::int AS id`,
    [JSON.stringify(rows.filter((r) => !existing.has(r.code)).map(itemRecord))],
  );
  return new Map([...existing, ...[...saved, ...created].map((r) => [r.code, r.id] as const)]);
}

const itemRecord = (r: ItemRow) => ({ code: r.code, name: r.name, uom: r.uom, min_qty: r.minQty, max_qty: r.maxQty });

async function upsertLocations(tx: Queryable, rows: LocationRow[], existing: Map<string, number>): Promise<Map<string, number>> {
  await tx.query(
    `UPDATE location SET name = r.name FROM jsonb_to_recordset($1::jsonb) AS r(code text, name text) WHERE upper(location.code) = r.code`,
    [JSON.stringify(rows.filter((r) => existing.has(r.code)))],
  );
  const { rows: created } = await tx.query<{ code: string; id: number }>(
    `INSERT INTO location (code, name, kind)
     SELECT r.code, r.name, 'INTERNAL' FROM jsonb_to_recordset($1::jsonb) AS r(code text, name text)
     RETURNING code, id::int AS id`,
    [JSON.stringify(rows.filter((r) => !existing.has(r.code)))],
  );
  return new Map([...existing, ...created.map((r) => [r.code, r.id] as const)]);
}

function mustGet<K, V>(map: Map<K, V>, key: K): V {
  const value = map.get(key);
  if (value === undefined) throw new Error(`Import plan is missing ${String(key)}.`);
  return value;
}
