import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { openDb } from '../db/db.ts';
import { localToday } from '../db/seed.ts';
import { roleFrom } from '../core/access.ts';
import { createWmsServer } from './server.ts';

// stdout carries the MCP protocol: log to stderr only.
const db = await openDb();
void serveStdio(() => createWmsServer(db, {
  today: localToday,
  // Local stdio use: the person running it. WMS_ROLE=VIEWER gives a read-only assistant.
  actor: { user: process.env.WMS_ACTOR ?? 'ai-assistant', role: roleFrom(process.env.WMS_ROLE ?? 'STOREKEEPER') },
}));
console.error('wms-mini MCP server ready (stdio)');
