import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Db } from '../db/db.ts';
import type { Actor } from '../core/access.ts';
import { WmsError } from '../core/errors.ts';
import { importTemplate, importWorkbook } from '../core/import.ts';
import { cancelDraft, confirmDraft } from '../core/ledger.ts';
import { belowMinItems, expiringLots, getDocument, listDocuments, stockOnHand, traceLot } from '../core/queries.ts';

export const API_PREFIX = '/api/';

export interface ApiContext {
  db: Db;
  today: () => string;
  /** The token owner. Rights are checked by the core functions, not here. */
  actor: Actor;
}

interface ApiRequest {
  method: string;
  parts: string[];
  query: URLSearchParams;
  body: () => Promise<Buffer>;
}

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const STATUS_BY_CODE: Partial<Record<string, number>> = { NOT_FOUND: 404, INVALID_INPUT: 400, FORBIDDEN: 403 };

/**
 * JSON API for the web screens. Same bearer tokens as /mcp. Confirm lives here (a human clicking
 * a button), never in the MCP tools. No CORS headers: other origins cannot read or call it from a browser.
 */
export async function handleApi(ctx: ApiContext, req: IncomingMessage, res: ServerResponse) {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const parts = url.pathname.slice(API_PREFIX.length).split('/').map(decodePart);
    const body = () => readBody(req);
    const data = await route(ctx, { method: req.method ?? 'GET', parts, query: url.searchParams, body });
    if (Buffer.isBuffer(data)) sendXlsx(res, data);
    else sendJson(res, 200, data);
  } catch (err) {
    if (!(err instanceof WmsError)) throw err;
    sendJson(res, STATUS_BY_CODE[err.code] ?? 409, { error: err.code, message: err.message, details: err.details });
  }
}

async function route({ db, today, actor }: ApiContext, r: ApiRequest): Promise<unknown> {
  const [resource, id, action] = r.parts;
  const param = (name: string) => r.query.get(name) || undefined;
  switch (`${r.method} ${resource}${id === undefined ? '' : '/:id'}${action === undefined ? '' : `/${action}`}`) {
    case 'GET me':
      return { user: actor.user, role: actor.role, today: today() };
    case 'GET stock':
      return stockOnHand(db, { itemCode: param('item'), locationCode: param('location'), lotNo: param('lot'), asOf: today() });
    case 'GET expiring':
      return expiringLots(db, daysParam(param('days')), today());
    case 'GET below-min':
      return belowMinItems(db);
    case 'GET documents':
      return listDocuments(db, { status: param('status'), limit: 100 });
    case 'GET documents/:id':
      return getDocument(db, id);
    case 'POST documents/:id/confirm':
      await confirmDraft(db, id, actor);
      return getDocument(db, id);
    case 'POST documents/:id/cancel':
      await cancelDraft(db, id, actor);
      return getDocument(db, id);
    case 'GET import/:id':
      if (id !== 'template') break;
      return importTemplate();
    case 'POST import':
      return importWorkbook(db, await r.body(), { docDate: today(), actor, dryRun: param('dry_run') === '1', fileName: param('file') });
    case 'GET lots/:id/trace':
      return traceLot(db, id, param('item'));
  }
  throw new WmsError('NOT_FOUND', `No API route ${r.method} /api/${r.parts.join('/')}.`);
}

function daysParam(raw: string | undefined): number {
  const days = Number(raw ?? 30);
  if (!Number.isInteger(days) || days < 0 || days > 3650) throw new WmsError('INVALID_INPUT', 'days must be an integer 0–3650.');
  return days;
}

function decodePart(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    throw new WmsError('INVALID_INPUT', 'Malformed URL.');
  }
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_UPLOAD_BYTES) throw new WmsError('INVALID_INPUT', 'File is larger than 5 MB.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function sendXlsx(res: ServerResponse, file: Buffer): void {
  res.writeHead(200, {
    'content-type': XLSX_TYPE,
    'content-disposition': 'attachment; filename="wms-mau-nhap-du-lieu.xlsx"',
    'cache-control': 'no-store',
  });
  res.end(file);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}
