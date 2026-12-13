// Token auth for the pilot backend.
// Scheme: Authorization: Bearer <token>. Tokens are random strings stored
// in auth_tokens with a role (rider/driver/admin) and subject id.
// TODO (before any public launch): replace pilot tokens with short-lived
// signed tokens, rate-limit auth endpoints, and enforce REQUIRE_AUTH=true.
// While requireAuth=false (local pilot default), requests without a token
// are allowed and treated as an anonymous pilot identity — logged, never silent.
// Driver endpoints (online/location/offer-respond) and admin endpoints
// ALWAYS require their real token, even in pilot mode.
import { randomUUID } from 'node:crypto';
import { row, run } from './db.js';
import { config } from './config.js';

export function issueToken(role, subjectId) {
  const token = randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '');
  run('INSERT INTO auth_tokens (token, role, subject_id) VALUES (?,?,?)', token, role, subjectId);
  return token;
}

export function lookupToken(token) {
  if (!token) return null;
  return row('SELECT * FROM auth_tokens WHERE token=?', token) || null;
}

// Express-style helper used by the router: returns {role, subjectId} or null.
// Admin endpoints ALWAYS require a valid admin token, even in pilot mode,
// unless the startup admin token matches (see ensureAdminToken).
export function authenticate(req) {
  const h = req.headers['authorization'] || '';
  const m = /^Bearer\s+(.+)$/.exec(h);
  if (m) {
    if (config.adminToken && m[1] === config.adminToken) {
      return { role: 'admin', subjectId: 'admin', via: 'env-admin-token' };
    }
    const t = lookupToken(m[1]);
    if (t) return { role: t.role, subjectId: t.subject_id, via: 'db-token' };
    return null; // bad token
  }
  if (config.requireAuth) return null;
  return { role: 'anonymous', subjectId: 'anonymous', via: 'permissive-pilot' };
}

export function requireRole(auth, ...roles) {
  return auth && roles.includes(auth.role);
}

export function ensureAdminToken() {
  if (config.adminToken) return config.adminToken;
  // Local pilot only: mint a random admin token and print it ONCE.
  // It is stored in the DB (never in a file, never hardcoded).
  const existing = row("SELECT token FROM auth_tokens WHERE role='admin' AND subject_id='admin'");
  if (existing) return existing.token;
  const token = issueToken('admin', 'admin');
  console.log('[auth] PILOT ONLY: admin token (keep it private, set ADMIN_TOKEN in production):', token);
  return token;
}
