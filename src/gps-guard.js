// Fake-GPS mitigation (Saleh): plausibility checks on captain location
// updates. This NEVER auto-bans and never rejects the update — a rooted
// phone can fake anything, and honest GPS also jumps. Suspicious fixes
// become security alerts for the admin to review (تنبيهات الأمان).
import { randomUUID } from 'node:crypto';
import { row, all, run, nowIso } from './db.js';

export const GPS_LIMITS = {
  maxSpeedKmh: 160,        // faster than any road vehicle here
  minJumpKm: 0.5,          // ignore sub-500m jitter whatever the clock
  teleportKm: 5,           // 5km+ inside a minute is not driving
  teleportWindowMs: 60000,
  maxAccuracyM: 1000,      // a fix claiming worse than 1km is not a fix
  dedupeMs: 10 * 60000,    // one alert per driver+kind per 10 minutes
};

function haversineKm(aLat, aLng, bLat, bLng) {
  const R = 6371, rad = (x) => (x * Math.PI) / 180;
  const dLat = rad(bLat - aLat), dLng = rad(bLng - aLng);
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Pure check: prev {lat,lng,atMs} | null, next {lat,lng,accuracy,mock},
// nowMs. Returns [{kind, detail_ar, meta}] — empty when plausible.
export function gpsAnomalies(prev, next, nowMs = Date.now()) {
  const out = [];
  if (next.mock === true) {
    out.push({ kind: 'mock_location',
      detail_ar: 'التليفون مبلغ إن الموقع محاكاة (Mock Location)',
      meta: {} });
  }
  const acc = next.accuracy;
  if (acc != null && Number.isFinite(Number(acc)) &&
      Number(acc) > GPS_LIMITS.maxAccuracyM) {
    out.push({ kind: 'accuracy_anomaly',
      detail_ar: `دقة موقع غير معقولة: ${Math.round(Number(acc))} متر`,
      meta: { accuracy_m: Number(acc) } });
  }
  if (prev && prev.lat != null && prev.lng != null && prev.atMs) {
    const km = haversineKm(prev.lat, prev.lng, next.lat, next.lng);
    const dtMs = nowMs - prev.atMs;
    if (km >= GPS_LIMITS.minJumpKm && dtMs > 0) {
      const kmh = km / (dtMs / 3600000);
      if (kmh > GPS_LIMITS.maxSpeedKmh) {
        out.push({ kind: 'impossible_speed',
          detail_ar: `قفزة ${km.toFixed(1)} كم في ${Math.round(dtMs / 1000)} ثانية (سرعة ${Math.round(kmh)} كم/س)`,
          meta: { jump_km: +km.toFixed(2), dt_s: Math.round(dtMs / 1000),
            speed_kmh: Math.round(kmh) } });
      } else if (km >= GPS_LIMITS.teleportKm &&
          dtMs <= GPS_LIMITS.teleportWindowMs) {
        out.push({ kind: 'teleport',
          detail_ar: `انتقال ${km.toFixed(1)} كم في أقل من دقيقة`,
          meta: { jump_km: +km.toFixed(2), dt_s: Math.round(dtMs / 1000) } });
      }
    }
  }
  return out;
}

// Record alerts (deduped) and return the inserted rows for WS emit.
export function recordGpsAlerts(driver, anomalies, nowMs = Date.now()) {
  const inserted = [];
  for (const a of anomalies) {
    const recent = row(`SELECT id FROM security_alerts
      WHERE driver_id=? AND kind=? AND created_at >= ?
      ORDER BY created_at DESC LIMIT 1`,
      driver.id, a.kind, new Date(nowMs - GPS_LIMITS.dedupeMs).toISOString());
    if (recent) continue;
    const id = randomUUID();
    run(`INSERT INTO security_alerts
      (id, driver_id, driver_name, kind, detail_ar, meta_json, created_at)
      VALUES (?,?,?,?,?,?,?)`,
      id, driver.id, driver.name || '', a.kind, a.detail_ar,
      JSON.stringify(a.meta || {}), nowIso());
    inserted.push(row('SELECT * FROM security_alerts WHERE id=?', id));
  }
  return inserted;
}

export function listSecurityAlerts(limit = 100) {
  return all(`SELECT * FROM security_alerts ORDER BY created_at DESC
    LIMIT ?`, Math.min(500, Math.max(1, limit | 0 || 100)))
    .map((r) => ({ ...r, meta: safeJson(r.meta_json) }));
}
function safeJson(s) { try { return JSON.parse(s || '{}'); } catch { return {}; } }
