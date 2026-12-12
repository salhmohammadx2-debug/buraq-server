// One-time seeding: runs on first start when tables are empty.
// Safe to run on every start — inserts only when empty.
import { randomUUID } from 'node:crypto';
import { row, run } from './db.js';
import { GOVERNORATES, VEHICLE_TYPES, DEMO_DRIVERS, FEED_SEED } from './seed-data.js';

export function seedIfEmpty() {
  if (!row('SELECT COUNT(*) AS c FROM regions').c) {
    const insGov = 'INSERT INTO regions (id, kind, parent_id, name_ar, is_active, is_pilot) VALUES (?,?,?,?,?,?)';
    const insMarkaz = 'INSERT INTO regions (id, kind, parent_id, name_ar, is_active, is_pilot) VALUES (?,?,?,?,?,?)';
    for (const [govId, govName, markazes] of GOVERNORATES) {
      const isQena = govId === 'qena';
      run(insGov, `gov:${govId}`, 'governorate', null, govName, isQena ? 1 : 0, 0);
      markazes.forEach((name, i) => {
        const id = `markaz:${govId}:${i}`;
        const isQus = govId === 'qena' && name === 'قوص';
        run(insMarkaz, id, 'markaz', `gov:${govId}`, name, isQena ? 1 : 0, isQus ? 1 : 0);
      });
    }
    // Qus center coordinates on the pilot markaz.
    run('UPDATE regions SET lat=?, lng=? WHERE name_ar=? AND kind=?', 25.915666, 32.762969, 'قوص', 'markaz');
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

  if (!row('SELECT COUNT(*) AS c FROM drivers').c) {
    const qus = row("SELECT id FROM regions WHERE kind='markaz' AND name_ar='قوص'");
    for (const d of DEMO_DRIVERS) {
      run('INSERT INTO drivers (id, name, verified, rating, trips_count, vehicle_type_key, vehicle_model, plate, region_id, lat, lng, online, is_demo) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
        randomUUID(), d.name, d.verified, d.rating, d.trips_count, d.vehicle_type_key, d.vehicle_model, d.plate, qus?.id || null, d.lat, d.lng, 1, 1);
    }
  }

  if (!row('SELECT COUNT(*) AS c FROM feed_posts').c) {
    for (const p of FEED_SEED) {
      run('INSERT INTO feed_posts (id, kind, title, body) VALUES (?,?,?,?)', randomUUID(), p.kind, p.title, p.body);
    }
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
