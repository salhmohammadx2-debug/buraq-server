// One-time seeding: runs on first start when tables are empty.
// Safe to run on every start — inserts only when empty.
// Seeds ONLY regions + vehicle types/fares config. No drivers and no feed
// posts are ever seeded: drivers exist only by real captain registration,
// feed posts only when the admin publishes them.
import { randomUUID } from 'node:crypto';
import { db, row, run } from './db.js';
import { GOVERNORATES, GOV_CENTERS, VEHICLE_TYPES } from './seed-data.js';

export function seedIfEmpty() {
  // One transaction: 305 region rows as autocommits made first boot crawl
  // on slow phone storage.
  db.exec('BEGIN');
  try { seedInner(); db.exec('COMMIT'); }
  catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
}
function seedInner() {
  if (!row('SELECT COUNT(*) AS c FROM regions').c) {
    const insGov = 'INSERT INTO regions (id, kind, parent_id, name_ar, lat, lng, is_active, is_pilot) VALUES (?,?,?,?,?,?,?,?)';
    const insMarkaz = 'INSERT INTO regions (id, kind, parent_id, name_ar, is_active, is_pilot) VALUES (?,?,?,?,?,?)';
    for (const [govId, govName, markazes] of GOVERNORATES) {
      const isQena = govId === 'qena';
      const c = GOV_CENTERS[govId] || [null, null];
      run(insGov, `gov:${govId}`, 'governorate', null, govName, c[0], c[1], isQena ? 1 : 0, 0);
      markazes.forEach((name, i) => {
        const id = `markaz:${govId}:${i}`;
        const isQus = govId === 'qena' && name === 'قوص';
        run(insMarkaz, id, 'markaz', `gov:${govId}`, name, isQena ? 1 : 0, isQus ? 1 : 0);
      });
    }
    // Qus center coordinates on the pilot markaz.
    run('UPDATE regions SET lat=?, lng=? WHERE name_ar=? AND kind=?', 25.915666, 32.762969, 'قوص', 'markaz');
  }

  // Backfill governorate capital coordinates on existing DBs (idempotent):
  // apps match GPS to an activated governorate by these coordinates.
  for (const [govId, c] of Object.entries(GOV_CENTERS)) {
    run('UPDATE regions SET lat=?, lng=? WHERE id=? AND kind=? AND (lat IS NULL OR lng IS NULL)',
      c[0], c[1], `gov:${govId}`, 'governorate');
  }

  if (!row('SELECT COUNT(*) AS c FROM vehicle_types').c) {
    const qus = row("SELECT id FROM regions WHERE kind='markaz' AND name_ar='قوص'");
    for (const vt of VEHICLE_TYPES) {
      // Global defaults (region_id NULL) + pilot-region rows.
      run('INSERT INTO vehicle_types (id, region_id, key, name_ar, section, flag_fall, per_km, fare_source) VALUES (?,?,?,?,?,?,?,?)',
        randomUUID(), null, vt.key, vt.name_ar, vt.section, vt.flag_fall, vt.per_km, 'placeholder');
      if (qus) {
        run('INSERT INTO vehicle_types (id, region_id, key, name_ar, section, flag_fall, per_km, fare_source) VALUES (?,?,?,?,?,?,?,?)',
          randomUUID(), qus.id, vt.key, vt.name_ar, vt.section, vt.flag_fall, vt.per_km, 'placeholder');
      }
    }
  }



  // Metro fare tiers: copied EXACTLY from the rider app's existing data
  // (burq.html METRO_FARES = [[9,10],[16,12],[23,15],[39,20]] and its tier
  // labels). Seeded once when empty; afterwards the admin owns them.
  // Train prices and travel offices are seeded EMPTY — never invented.
  if (!row('SELECT COUNT(*) AS c FROM metro_fares').c) {
    const tiers = [
      ['metro-1-9', 'حتى ٩ محطات', 1, 9, 10, 1],
      ['metro-10-16', 'من ١٠ إلى ١٦ محطة', 10, 16, 12, 2],
      ['metro-17-23', 'من ١٧ إلى ٢٣ محطة', 17, 23, 15, 3],
      ['metro-24-39', 'من ٢٤ إلى ٣٩ محطة', 24, 39, 20, 4],
    ];
    for (const [id, label, from, to, price, sort] of tiers) {
      run(`INSERT INTO metro_fares (id, label, stations_from, stations_to, price_egp, sort, source)
           VALUES (?,?,?,?,?,?, 'إدارة بُراق')`, id, label, from, to, price, sort);
    }
  }
  if (!row("SELECT * FROM admin_settings WHERE key='ticket_prices_updated_at'")) {
    run("INSERT INTO admin_settings (key, value) VALUES ('ticket_prices_updated_at', ?)",
      new Date().toISOString());
  }

  if (!row("SELECT * FROM admin_settings WHERE key='fares_source'")) {
    run("INSERT INTO admin_settings (key, value) VALUES ('fares_source','placeholder — real fares are set by the admin app later')");
    run("INSERT INTO admin_settings (key, value) VALUES ('payments','cash_only')");
    run("INSERT INTO admin_settings (key, value) VALUES ('dispatch','sequential_nearest_first')");
  }
}

export function qusRegionId() {
  const r = row("SELECT id FROM regions WHERE kind='markaz' AND name_ar='قوص'");
  return r?.id || null;
}
