// Device registry for server-migration statistics (Saleh, 2026-12-14):
// every client device migrates independently; admin wants counts — how
// many moved to the new server, how many are still on the old one, and
// how many have not opened the app in >30 days (likely deleted it), so
// he can decide when the old server can be shut down. Counts only: no
// phone numbers, no raw device ids (same SHA-256 device hash the offers
// binding uses, so one identity per device across features).
import { createHash } from 'node:crypto';
import { db, row, all, run, nowIso } from './db.js';

db.exec(`CREATE TABLE IF NOT EXISTS device_registry (
  device_hash TEXT NOT NULL,
  app_type TEXT NOT NULL CHECK (app_type IN ('rider','captain')),
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  migrated INTEGER NOT NULL DEFAULT 0,
  migrated_at TEXT,
  migrated_to TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (device_hash, app_type)
);`);

const deviceHashOf = (deviceId) => createHash('sha256')
  .update(`buraq-offer:device:${deviceId}`).digest('hex');

export function validAppType(v) {
  return v === 'rider' || v === 'captain' ? v : null;
}

// Upsert on every (throttled, app-side) config fetch. Keeps the migrated
// flag: a device that already switched may still ping the old server,
// but for this migration round it counts as moved.
export function deviceSeen(deviceId, appType, at = nowIso()) {
  const h = deviceHashOf(deviceId);
  run(`INSERT INTO device_registry
         (device_hash, app_type, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(device_hash, app_type)
       DO UPDATE SET last_seen_at = excluded.last_seen_at`,
    h, appType, at, at);
  return row('SELECT * FROM device_registry WHERE device_hash=? AND app_type=?',
    h, appType);
}

// Confirmation reported to the OLD server right after the app probed the
// new address successfully and before it switches base.
export function deviceMigrated(deviceId, appType, newAddress, at = nowIso()) {
  deviceSeen(deviceId, appType, at);
  run(`UPDATE device_registry
       SET migrated = 1, migrated_at = COALESCE(migrated_at, ?),
           migrated_to = ?
       WHERE device_hash = ? AND app_type = ?`,
    at, newAddress || '', deviceHashOf(deviceId), appType);
  return row('SELECT * FROM device_registry WHERE device_hash=? AND app_type=?',
    deviceHashOf(deviceId), appType);
}

// A newly announced address starts a fresh round: previous migrated
// flags no longer describe this move.
export function resetMigrationRound() {
  run(`UPDATE device_registry
       SET migrated = 0, migrated_at = NULL, migrated_to = ''`);
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function migrationStats(now = new Date()) {
  const cutoff = new Date(now.getTime() - 30 * DAY_MS).toISOString();
  const rows = all('SELECT * FROM device_registry');
  const tally = (list) => ({
    total: list.length,
    migrated: list.filter((r) => r.migrated).length,
    on_old: list.filter((r) => !r.migrated).length,
    // Inactive = still on old AND not seen for strictly more than
    // 30 days. Migrated devices stop pinging the old server by design,
    // so counting them here would mislead.
    inactive_30d: list.filter((r) => !r.migrated && r.last_seen_at < cutoff).length,
  });
  return {
    ...tally(rows),
    by_app: {
      rider: tally(rows.filter((r) => r.app_type === 'rider')),
      captain: tally(rows.filter((r) => r.app_type === 'captain')),
    },
    inactive_cutoff: cutoff,
    generated_at: now.toISOString(),
  };
}
