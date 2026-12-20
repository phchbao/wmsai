import { McpServer } from '@modelcontextprotocol/server';
import { RESOURCE_MIME_TYPE, RESOURCE_URI_META_KEY, registerAppResource } from '@modelcontextprotocol/ext-apps/server';
import * as z from 'zod/v4';
import type { Db } from '../db/db.ts';
import { can, type Actor } from '../core/access.ts';
import { WmsError } from '../core/errors.ts';
import { cancelDraft } from '../core/ledger.ts';
import { proposeAdjustment, proposeIssue, proposeTransfer } from '../core/operations.ts';
import {
  belowMinItems,
  expiringLots,
  getDocument,
  listDocuments,
  listLocations,
  searchItems,
  stockOnHand,
  traceLot,
} from '../core/queries.ts';
import { VIEW_URI, viewHtml } from './view.ts';

export interface WmsServerOptions {
  /** ISO date used as "today" (fixed in evals so results are reproducible). */
  today: () => string;
  /** Who is calling. Drafts record actor.user; without the right to propose, the draft tools are not even listed. */
  actor: Actor;
  /** Base URL of the web screens; when set, draft tools return review_url so the user can confirm there. */
  publicUrl?: string;
}

const INSTRUCTIONS = `Warehouse (WMS) tools for a raw-material warehouse. Users often write in Vietnamese.
- Never guess stock: read it with stock_on_hand / expiring_lots / trace_lot.
- If you are unsure of an item code, call search_items first.
- propose_* tools only create DRAFT documents. Nothing changes stock until a human confirms the draft
  outside this chat. There is no confirm tool: tell the user the draft number and that it needs confirmation.
  When the result has review_url, give that link: the storekeeper confirms or cancels the draft there.
- The rule engine chooses lots (FEFO by default). Report the lots it chose; do not override them.
- If a tool returns an error (shortage, closed period, expired lot), explain it; do not retry with invented data.`;

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
/** MCP Apps: hosts that support it render the tool result in the shared view; others just ignore it. */
const VIEW_META = { ui: { resourceUri: VIEW_URI }, [RESOURCE_URI_META_KEY]: VIEW_URI };
type ViewName = 'stock' | 'expiring' | 'below-min' | 'draft' | 'document';
const DRAFT_WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

const itemCode = z.string().describe('Item code, e.g. HC-A. Use search_items if unknown.');
const docDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Document date YYYY-MM-DD; defaults to today.');
const reason = z.string().optional().describe('Why, in the user\'s words (line, order no., count sheet...).');

export function createWmsServer(db: Db, opts: WmsServerOptions): McpServer {
  const server = new McpServer({ name: 'wms-mini', version: '0.1.0' }, { instructions: INSTRUCTIONS });

  // Hosts such as LibreChat only open links to origins the view declares.
  const viewMeta = opts.publicUrl ? { ui: { csp: { resourceDomains: [new URL(opts.publicUrl).origin] } } } : undefined;
  registerAppResource(
    server,
    'WMS view',
    VIEW_URI,
    { description: 'Tables and draft cards for wms-mini tool results.', _meta: viewMeta },
    async () => ({ contents: [{ uri: VIEW_URI, mimeType: RESOURCE_MIME_TYPE, text: viewHtml(), _meta: viewMeta }] }),
  );

  registerReadTools(server, { db, opts });
  if (can(opts.actor, 'propose')) registerDraftTools(server, { db, opts });
  return server;
}

interface ToolContext {
  db: Db;
  opts: WmsServerOptions;
}

function reviewUrl(opts: WmsServerOptions, docNo: string): string | undefined {
  return opts.publicUrl ? `${opts.publicUrl}/#/doc/${encodeURIComponent(docNo)}` : undefined;
}

/** Tools every user gets: they only read. */
function registerReadTools(server: McpServer, { db, opts }: ToolContext): void {
  server.registerTool(
    'search_items',
    {
      title: 'Search items',
      description: 'Find items by code or name (partial, case-insensitive). Vietnamese names are stored with accents.',
      inputSchema: z.object({ text: z.string().min(1) }),
      annotations: READ_ONLY,
    },
    async ({ text }) => run(() => searchItems(db, text)),
  );

  server.registerTool(
    'list_locations',
    {
      title: 'List locations',
      description: 'All locations. INTERNAL = real warehouse locations; others are virtual counterparts (supplier, production...).',
      annotations: READ_ONLY,
    },
    async () => run(() => listLocations(db)),
  );

  server.registerTool(
    'stock_on_hand',
    {
      title: 'Stock on hand',
      description:
        'Physical stock per lot and location, with expired lots flagged, plus per-item totals (total_qty and usable_qty = not expired).',
      inputSchema: z.object({
        item_code: itemCode.optional(),
        location_code: z.string().optional(),
        lot_no: z.string().optional(),
      }),
      annotations: READ_ONLY,
      _meta: VIEW_META,
    },
    async (a) =>
      run(
        () => stockOnHand(db, { itemCode: a.item_code, locationCode: a.location_code, lotNo: a.lot_no, asOf: opts.today() }),
        'stock',
      ),
  );

  server.registerTool(
    'expiring_lots',
    {
      title: 'Expiring lots',
      description: 'Lots with stock expiring within N days from today. Already-expired lots are included (expired = true).',
      inputSchema: z.object({ within_days: z.number().int().min(0).max(3650) }),
      annotations: READ_ONLY,
      _meta: VIEW_META,
    },
    async ({ within_days }) => run(() => expiringLots(db, within_days, opts.today()), 'expiring'),
  );

  server.registerTool(
    'below_min_items',
    {
      title: 'Items below minimum',
      description: 'Items whose physical stock is below their minimum, with a suggested order quantity (up to max).',
      annotations: READ_ONLY,
      _meta: VIEW_META,
    },
    async () => run(() => belowMinItems(db), 'below-min'),
  );

  server.registerTool(
    'trace_lot',
    {
      title: 'Trace lot',
      description: 'Where a lot came from and where it went: every confirmed movement, oldest first.',
      inputSchema: z.object({ lot_no: z.string(), item_code: itemCode.optional() }),
      annotations: READ_ONLY,
    },
    async (a) => run(() => traceLot(db, a.lot_no, a.item_code)),
  );

  server.registerTool(
    'get_document',
    {
      title: 'Get document',
      description: 'A stock document (receipt, issue, transfer, adjustment, scrap) with its lines and status.',
      inputSchema: z.object({ doc_no: z.string() }),
      annotations: READ_ONLY,
      _meta: VIEW_META,
    },
    async ({ doc_no }) => run(async () => ({ ...(await getDocument(db, doc_no)), review_url: reviewUrl(opts, doc_no) }), 'document'),
  );

  server.registerTool(
    'list_documents',
    {
      title: 'List documents',
      description: 'Most recent stock documents, optionally filtered by status (DRAFT, DONE, CANCELLED).',
      inputSchema: z.object({
        status: z.enum(['DRAFT', 'DONE', 'CANCELLED']).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      }),
      annotations: READ_ONLY,
    },
    async (a) => run(() => listDocuments(db, { status: a.status, limit: a.limit ?? 20 })),
  );
}

/** Tools that create or cancel drafts. Core functions check the actor's rights again, so hiding them is not the only guard. */
function registerDraftTools(server: McpServer, { db, opts }: ToolContext): void {
  const withReviewUrl = <T extends { docNo: string }>(proposal: T) => ({ ...proposal, review_url: reviewUrl(opts, proposal.docNo) });


  server.registerTool(
    'propose_issue',
    {
      title: 'Propose issue / scrap (draft)',
      description:
        'Draft an issue of an item to PRODUCTION or CUSTOMER, or a SCRAP. The rule engine picks lots (FEFO default) and ' +
        'refuses expired lots except for SCRAP. Creates a DRAFT only; a human must confirm it.',
      inputSchema: z.object({
        item_code: itemCode,
        qty: z.number().positive(),
        purpose: z.enum(['PRODUCTION', 'CUSTOMER', 'SCRAP']),
        from_location_code: z.string().optional().describe('Restrict to one warehouse location; default: all.'),
        lot_no: z.string().optional().describe('Only when the user names a specific lot.'),
        strategy: z.enum(['FEFO', 'FIFO']).optional(),
        doc_date: docDate,
        reason,
      }),
      annotations: DRAFT_WRITE,
      _meta: VIEW_META,
    },
    async (a) =>
      run(async () =>
        withReviewUrl(await proposeIssue(db, {
          itemCode: a.item_code,
          qty: a.qty,
          purpose: a.purpose,
          fromLocationCode: a.from_location_code,
          lotNo: a.lot_no,
          strategy: a.strategy,
          docDate: a.doc_date ?? opts.today(),
          reason: a.reason,
          actor: opts.actor,
        })),
        'draft',
      ),
  );

  server.registerTool(
    'propose_transfer',
    {
      title: 'Propose transfer (draft)',
      description: 'Draft a move between two warehouse locations. Creates a DRAFT only; a human must confirm it.',
      inputSchema: z.object({
        item_code: itemCode,
        qty: z.number().positive(),
        from_location_code: z.string(),
        to_location_code: z.string(),
        lot_no: z.string().optional(),
        doc_date: docDate,
        reason,
      }),
      annotations: DRAFT_WRITE,
      _meta: VIEW_META,
    },
    async (a) =>
      run(async () =>
        withReviewUrl(await proposeTransfer(db, {
          itemCode: a.item_code,
          qty: a.qty,
          fromLocationCode: a.from_location_code,
          toLocationCode: a.to_location_code,
          lotNo: a.lot_no,
          docDate: a.doc_date ?? opts.today(),
          reason: a.reason,
          actor: opts.actor,
        })),
        'draft',
      ),
  );

  server.registerTool(
    'propose_adjustment',
    {
      title: 'Propose count adjustment (draft)',
      description:
        'Draft a stock-count adjustment: give the COUNTED quantity of one lot at one location; the engine books the ' +
        'difference. Creates a DRAFT only; a human must confirm it.',
      inputSchema: z.object({
        item_code: itemCode,
        lot_no: z.string(),
        location_code: z.string(),
        counted_qty: z.number().min(0),
        doc_date: docDate,
        reason,
      }),
      annotations: DRAFT_WRITE,
      _meta: VIEW_META,
    },
    async (a) =>
      run(async () =>
        withReviewUrl(await proposeAdjustment(db, {
          itemCode: a.item_code,
          lotNo: a.lot_no,
          locationCode: a.location_code,
          countedQty: a.counted_qty,
          docDate: a.doc_date ?? opts.today(),
          reason: a.reason,
          actor: opts.actor,
        })),
        'draft',
      ),
  );

  server.registerTool(
    'cancel_draft',
    {
      title: 'Cancel draft',
      description: 'Cancel a DRAFT document (confirmed documents cannot be cancelled).',
      inputSchema: z.object({ doc_no: z.string() }),
      annotations: { ...DRAFT_WRITE, idempotentHint: true },
    },
    async ({ doc_no }) =>
      run(async () => {
        await cancelDraft(db, doc_no, opts.actor);
        return { doc_no, status: 'CANCELLED' };
      }),
  );
}

/** Business-rule errors go back to the model as readable tool errors; anything else is a bug and is rethrown. */
async function run(fn: () => Promise<unknown>, view?: ViewName) {
  try {
    const data = await fn();
    const content = [{ type: 'text' as const, text: JSON.stringify(data) }];
    return view ? { content, structuredContent: { view, data } } : { content };
  } catch (err) {
    if (!(err instanceof WmsError)) throw err;
    const payload = { error: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) };
    return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(payload) }] };
  }
}
