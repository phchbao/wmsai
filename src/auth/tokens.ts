import { createHash, randomBytes } from 'node:crypto';
import type { Queryable } from '../db/db.ts';
import { WmsError } from '../core/errors.ts';

import { ROLES, type Role } from '../core/access.ts';

export type { Role };

export interface TokenOwner {
  userName: string;
  role: Role;
  expiresAt: Date;
}

/** Issues a new token. The plain token is returned once and never stored. */
export async function createApiToken(tx: Queryable, { userName, role, days }: { userName: string; role: Role; days: number }): Promise<string> {
  if (!ROLES.includes(role)) throw new WmsError('INVALID_INPUT', `Role must be one of ${ROLES.join(', ')}.`);
  if (!(days > 0)) throw new WmsError('INVALID_INPUT', 'Validity must be at least one day.');
  const token = `wms_${randomBytes(32).toString('base64url')}`;
  await tx.query(
    `INSERT INTO api_token (user_name, role, token_hash, token_hint, expires_at)
     VALUES ($1, $2, $3, $4, now() + make_interval(days => $5))`,
    [userName, role, sha256(token), token.slice(0, 10), days],
  );
  return token;
}

/** Returns the owner of a valid token, or null when it is unknown, expired or revoked. */
export async function verifyApiToken(tx: Queryable, token: string): Promise<TokenOwner | null> {
  const { rows } = await tx.query<{ user_name: string; role: Role; expires_at: Date }>(
    `SELECT user_name, role, expires_at FROM api_token
     WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()`,
    [sha256(token)],
  );
  if (rows.length === 0) return null;
  return { userName: rows[0].user_name, role: rows[0].role, expiresAt: new Date(rows[0].expires_at) };
}

export async function listApiTokens(tx: Queryable) {
  const { rows } = await tx.query(
    `SELECT id::int AS id, user_name, role, token_hint || '…' AS token, expires_at, revoked_at
     FROM api_token ORDER BY id`,
  );
  return rows;
}

export async function revokeApiToken(tx: Queryable, id: number): Promise<void> {
  const { rows } = await tx.query('UPDATE api_token SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING id', [id]);
  if (rows.length === 0) throw new WmsError('NOT_FOUND', `No active token with id ${id}.`);
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
