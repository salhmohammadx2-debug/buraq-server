// Buraq server configuration.
// Priority: environment variables > buraq.config.json > built-in defaults.
// One config controls everything, so the SAME folder runs on a local PC,
// a free cloud VM, or a VPS by changing config only (no rebuild).
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function loadJsonConfig() {
  const p = resolve(ROOT, 'buraq.config.json');
  if (!existsSync(p)) return {};
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return {}; }
}

function loadEnvFile() {
  const p = resolve(ROOT, '.env');
  if (!existsSync(p)) return;
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i > 0 && process.env[t.slice(0, i).trim()] === undefined) {
      process.env[t.slice(0, i).trim()] = t.slice(i + 1).trim();
    }
  }
}

loadEnvFile();
const fileCfg = loadJsonConfig();

function bool(v, dflt) {
  if (v === undefined) return dflt;
  return String(v).toLowerCase() === 'true';
}

export const config = {
  port: Number(process.env.PORT || fileCfg.port || 3000),
  host: process.env.HOST || fileCfg.host || '0.0.0.0',
  publicBaseUrl: process.env.PUBLIC_BASE_URL || fileCfg.publicBaseUrl || 'http://localhost:3000',
  dbPath: resolve(ROOT, process.env.DB_PATH || fileCfg.dbPath || './data/buraq.db'),
  // Admin token: set ADMIN_TOKEN env var on real deployments. When empty,
  // a random token is printed ONCE at startup (local pilot only).
  adminToken: process.env.ADMIN_TOKEN || fileCfg.adminToken || '',
  // Real accounts (Saleh): auth is REQUIRED by default and the dev OTP code
  // is OFF by default — both must be explicitly relaxed for a local pilot
  // (REQUIRE_AUTH=false / ALLOW_DEV_OTP=true), never silently open.
  requireAuth: bool(process.env.REQUIRE_AUTH ?? fileCfg.requireAuth, true),
  allowDevOtp: bool(process.env.ALLOW_DEV_OTP ?? fileCfg.allowDevOtp, false),
  // Passwords: REQUIRED by default (the apps ship the password field).
  // A legacy passwordless account can no longer be claimed/logged into by
  // phone number alone: only its own live session may set a password, or
  // the OWNER resets it from admin (POST /admin/{riders,drivers}/:id/
  // reset-password, owner-only) so real users are never locked out.
  // REQUIRE_PASSWORD=false is an explicit local-pilot relaxation only,
  // exactly like REQUIRE_AUTH=false — never a silent default.
  requirePassword: bool(process.env.REQUIRE_PASSWORD ?? fileCfg.requirePassword, true),
  // Session lifetimes. Access token = what the apps already store as
  // `token` (long-lived so login persists); refresh token rotates and
  // revokes the old pair on every use. Admin sessions are shorter.
  sessionTtlDays: Number(process.env.SESSION_TTL_DAYS || fileCfg.sessionTtlDays || 30),
  refreshTtlDays: Number(process.env.REFRESH_TTL_DAYS || fileCfg.refreshTtlDays || 90),
  adminSessionTtlDays: Number(process.env.ADMIN_SESSION_TTL_DAYS || fileCfg.adminSessionTtlDays || 7),
  adminRefreshTtlDays: Number(process.env.ADMIN_REFRESH_TTL_DAYS || fileCfg.adminRefreshTtlDays || 30),
  // Brute-force lockout (persisted in login_attempts, survives restarts).
  authMaxFails: Number(process.env.AUTH_MAX_FAILS || fileCfg.authMaxFails || 5),
  authLockMinutes: Number(process.env.AUTH_LOCK_MINUTES || fileCfg.authLockMinutes || 15),
  // Dispatch timing (ms). Offer timeout: how long one driver has to answer
  // before the offer passes to the next. Location freshness: a driver whose
  // last GPS update is older than this is invisible to availability/dispatch.
  offerTimeoutMs: Number(process.env.OFFER_TIMEOUT_MS || fileCfg.offerTimeoutMs || 30000),
  offerSweepMs: Number(process.env.OFFER_SWEEP_MS || fileCfg.offerSweepMs || 1000),
  locationFreshMs: Number(process.env.LOCATION_FRESH_MS || fileCfg.locationFreshMs || 300000),
  root: ROOT,
};

export function isAuthRequired() { return config.requireAuth; }
