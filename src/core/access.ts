import { WmsError } from './errors.ts';

// The one place that says who may change what. Core functions that write call assertCan themselves, so every
// entry point (web API, MCP tools, CLI) gets the same answer without checking roles on its own.

export type Role = 'VIEWER' | 'STOREKEEPER';
export const ROLES: Role[] = ['VIEWER', 'STOREKEEPER'];

/** Who is calling: the token owner on the web and over MCP, the operator on the CLI. */
export interface Actor {
  user: string;
  role: Role;
}

export type Action = 'propose' | 'confirm' | 'cancel' | 'import' | 'close-period';

const ALLOWED: Record<Action, Role[]> = {
  propose: ['STOREKEEPER'],
  confirm: ['STOREKEEPER'],
  cancel: ['STOREKEEPER'],
  import: ['STOREKEEPER'],
  'close-period': ['STOREKEEPER'],
};

export function can(actor: Actor, action: Action): boolean {
  return ALLOWED[action].includes(actor.role);
}

export function assertCan(actor: Actor, action: Action): void {
  if (!can(actor, action)) throw new WmsError('FORBIDDEN', `${actor.user} (${actor.role}) is not allowed to ${action}. Ask a STOREKEEPER.`);
}

/** Unknown roles get the least access. */
export function roleFrom(value: string | undefined): Role {
  return ROLES.find((r) => r === value) ?? 'VIEWER';
}
