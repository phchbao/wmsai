import { readFile, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { createApiToken, listApiTokens, revokeApiToken, type Role } from './auth/tokens.ts';
import { openDb } from './db/db.ts';
import { localToday, seedDemo } from './db/seed.ts';
import { WmsError } from './core/errors.ts';
import type { Actor } from './core/access.ts';
import { importTemplate, importWorkbook } from './core/import.ts';
import { cancelDraft, closePeriod, confirmDraft } from './core/ledger.ts';
import { getDocument, listDocuments, stockOnHand } from './core/queries.ts';

// Human-side commands. `confirm` lives here on purpose: the AI can only propose drafts over MCP.
const USAGE = `Usage: yarn cli <command>
  seed [YYYY-MM-DD]          load demo data into an empty database (default today)
  stock [ITEM_CODE]          stock on hand
  docs [DRAFT|DONE|CANCELLED]
  show <DOC_NO>
  confirm <DOC_NO> [--by NAME]
  cancel <DOC_NO>
  close-period <YYYY-MM-DD>
  import-template <OUT.xlsx>  blank Excel template for opening data
  import <FILE.xlsx> [--dry-run] [--by NAME]   items, locations + opening stock (as one draft to confirm)
  token create <USER> <VIEWER|STOREKEEPER> [DAYS=90]   token for the HTTP MCP endpoint (shown once)
  token list
  token revoke <ID>`;

const [command, arg, ...rest] = process.argv.slice(2);
const db = await openDb();
try {
  const output = await runCommand();
  if (output !== undefined) console.log(typeof output === 'string' ? output : JSON.stringify(output, null, 2));
} catch (err) {
  if (!(err instanceof WmsError)) throw err;
  console.error(`${err.code}: ${err.message}`, err.details ?? '');
  process.exitCode = 1;
} finally {
  await db.close();
}

async function runCommand(): Promise<unknown> {
  switch (command) {
    case 'seed':
      await seedDemo(db, arg ?? localToday());
      return 'Seeded demo data.';
    case 'stock':
      return stockOnHand(db, { itemCode: arg, asOf: localToday() });
    case 'docs':
      return listDocuments(db, { status: arg, limit: 50 });
    case 'show':
      return getDocument(db, requireArg());
    case 'confirm':
      await confirmDraft(db, requireArg(), operator());
      return `Confirmed ${arg} by ${operator().user}.`;
    case 'cancel':
      await cancelDraft(db, requireArg(), operator());
      return `Cancelled ${arg}.`;
    case 'close-period':
      await closePeriod(db, requireArg(), operator());
      return `Stock closed through ${arg}.`;
    case 'import-template':
      await writeFile(requireArg(), await importTemplate());
      return `Wrote ${arg}.`;
    case 'import':
      return importWorkbook(db, await readFile(requireArg()), {
        docDate: localToday(),
        actor: operator(),
        dryRun: rest.includes('--dry-run'),
        fileName: basename(arg),
      });
    case 'token':
      return runTokenCommand();
    default:
      return USAGE;
  }
}

async function runTokenCommand(): Promise<unknown> {
  const [user, role, days] = rest;
  if (arg === 'list') return listApiTokens(db);
  if (arg === 'revoke' && user) {
    await revokeApiToken(db, Number(user));
    return `Revoked token ${user}.`;
  }
  if (arg === 'create' && user && role) {
    const token = await createApiToken(db, { userName: user, role: role.toUpperCase() as Role, days: Number(days ?? 90) });
    return `Token for ${user} (${role.toUpperCase()}). Copy it now, it is not stored:\n${token}`;
  }
  throw new WmsError('INVALID_INPUT', USAGE);
}

function requireArg(): string {
  if (!arg) throw new WmsError('INVALID_INPUT', USAGE);
  return arg;
}

/** Whoever runs the CLI already has the database, so they act as a storekeeper; --by names them in the records. */
function operator(): Actor {
  const byIndex = rest.indexOf('--by');
  return { user: byIndex >= 0 ? rest[byIndex + 1] : process.env.USERNAME ?? 'user', role: 'STOREKEEPER' };
}
