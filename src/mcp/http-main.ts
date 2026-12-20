import { openDb } from '../db/db.ts';
import { localToday, seedDemo } from '../db/seed.ts';
import { createHttpServer, MCP_PATH } from './http.ts';

// Listens on localhost by default. To reach it from claude.ai / ChatGPT, put HTTPS in front
// (reverse proxy or a tunnel) and add the public hostname to WMS_ALLOWED_HOSTS.
const host = process.env.WMS_HTTP_HOST ?? '127.0.0.1';
const port = Number(process.env.WMS_HTTP_PORT ?? 3333);
const publicUrl = process.env.WMS_PUBLIC_URL ?? `http://localhost:${port}`;
const allowedHosts = (process.env.WMS_ALLOWED_HOSTS ?? 'localhost,127.0.0.1').split(',').map((h) => h.trim());

const db = await openDb();
// Docker demo: load the sample warehouse once, on an empty database only.
if (process.env.WMS_SEED_DEMO === 'true') {
  const { rows } = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM item');
  if (rows[0].n === 0) await seedDemo(db, localToday());
}
createHttpServer(db, { today: localToday, allowedHosts, publicUrl }).listen(port, host, () => {
  console.error(`wms-mini web: ${publicUrl}/   MCP: http://${host}:${port}${MCP_PATH}  (allowed hosts: ${allowedHosts.join(', ')})`);
});
