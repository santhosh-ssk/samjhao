import type { Config } from './config.js';

const DEV_USER = /^[A-Za-z0-9_-]{1,40}$/;

export type AuthResult = { ok: true; userId: string } | { ok: false; code: 'bad_auth' | 'auth_unavailable' };

/**
 * The first text message of a `/live` or `/explain` connection: `{"type":"auth","devUser":"name"}`. Development users
 * (`dev:<name>`) only with `AUTH_DISABLED=1`; otherwise `auth_unavailable` until sign-in exists.
 */
export function parseAuth(raw: string, config: Pick<Config, 'authDisabled'>): AuthResult {
  let msg: unknown;
  try {
    msg = JSON.parse(raw);
  } catch {
    return { ok: false, code: 'bad_auth' };
  }
  if (typeof msg !== 'object' || msg === null || (msg as { type?: unknown }).type !== 'auth') {
    return { ok: false, code: 'bad_auth' };
  }
  if (!config.authDisabled) return { ok: false, code: 'auth_unavailable' };
  const devUser = (msg as { devUser?: unknown }).devUser ?? 'anonymous';
  if (typeof devUser !== 'string' || !DEV_USER.test(devUser)) return { ok: false, code: 'bad_auth' };
  return { ok: true, userId: `dev:${devUser}` };
}
