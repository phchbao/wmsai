import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  bearerAuthChallengeResponse,
  createMcpHandler,
  OAuthError,
  OAuthErrorCode,
  verifyBearerToken,
  type AuthInfo,
  type OAuthTokenVerifier,
} from '@modelcontextprotocol/server';
import { hostHeaderValidation, toNodeHandler } from '@modelcontextprotocol/node';
import type { Db } from '../db/db.ts';
import { verifyApiToken } from '../auth/tokens.ts';
import { roleFrom, type Actor } from '../core/access.ts';
import { API_PREFIX, handleApi } from '../web/api.ts';
import { createWmsServer } from './server.ts';

export interface HttpServerOptions {
  today: () => string;
  /** Hostnames accepted in the Host header (DNS-rebinding protection). Add your public domain when deployed. */
  allowedHosts: string[];
  /** Base URL of the web screens as users open it; draft tools then return a review link. */
  publicUrl?: string;
}

export const MCP_PATH = '/mcp';

const PUBLIC_DIR = new URL('../../public/', import.meta.url);
const STATIC_FILES: Partial<Record<string, { file: string; type: string }>> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/tour.js': { file: 'tour.js', type: 'text/javascript; charset=utf-8' },
  '/guide': { file: 'guide.html', type: 'text/html; charset=utf-8' },
  '/guide.js': { file: 'guide.js', type: 'text/javascript; charset=utf-8' },
  '/guide.css': { file: 'guide.css', type: 'text/css; charset=utf-8' },
  '/app.css': { file: 'app.css', type: 'text/css; charset=utf-8' },
};
const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

/**
 * One process serves three things: the web screens (/), their JSON API (/api/…) and the MCP endpoint (/mcp).
 * /api and /mcp need `Authorization: Bearer wms_…`; the token decides who the actor is, whether draft tools
 * exist (MCP) and whether confirm/cancel is allowed (web).
 */
export function createHttpServer(db: Db, opts: HttpServerOptions): Server {
  const verifier = tokenVerifier(db);
  const validateHost = hostHeaderValidation(opts.allowedHosts);
  const mcp = toNodeHandler(
    createMcpHandler(({ authInfo }) =>
      createWmsServer(db, { today: opts.today, actor: actorFrom(authInfo), publicUrl: opts.publicUrl }),
    ),
  );

  return createServer((req, res) => {
    route(req, res).catch((err: unknown) => {
      console.error(err);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (!validateHost(req, res)) return;
    const asset = req.method === 'GET' ? STATIC_FILES[path] : undefined;
    if (asset) {
      res.writeHead(200, { 'content-type': asset.type, ...SECURITY_HEADERS });
      res.end(await readFile(new URL(asset.file, PUBLIC_DIR)));
      return;
    }
    if (path !== MCP_PATH && !path.startsWith(API_PREFIX)) {
      res.writeHead(404).end();
      return;
    }

    let auth: AuthInfo;
    try {
      auth = await verifyBearerToken(req.headers.authorization, { verifier });
    } catch (err) {
      await sendWebResponse(res, bearerAuthChallengeResponse(err));
      return;
    }
    if (path === MCP_PATH) await mcp(Object.assign(req, { auth }), res);
    else await handleApi({ db, today: opts.today, actor: actorFrom(auth) }, req, res);
  }
}

/** The token owner, as the core sees them. No token (never reached past the bearer check) means no rights. */
function actorFrom(auth: AuthInfo | undefined): Actor {
  return { user: auth?.clientId ?? 'unknown', role: roleFrom(auth?.scopes[0]) };
}

function tokenVerifier(db: Db): OAuthTokenVerifier {
  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      const owner = await verifyApiToken(db, token);
      if (!owner) throw new OAuthError(OAuthErrorCode.InvalidToken, 'Unknown, expired or revoked token.');
      return {
        token,
        clientId: owner.userName,
        scopes: [owner.role],
        expiresAt: Math.floor(owner.expiresAt.getTime() / 1000),
      };
    },
  };
}

async function sendWebResponse(res: ServerResponse<IncomingMessage>, response: Response): Promise<void> {
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(await response.text());
}
