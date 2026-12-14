// Chaos-hardening regression test (13 Dec 2026 admin chaos audit):
// malformed/huge bodies, wrong types, duplicates, strict booleans, admin
// settings allowlist, atomic metro replace, registration validation,
// WS admin authentication, trip participant/progress/cancel rules, and
// suspend-captain-mid-trip. REQUIRE_AUTH=true, real server, temp DB.
// Run: node test/chaos-hardening.js (also part of npm test)
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 34571;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-chaos-test-'));
const env = { ...process.env, PORT: String(PORT), DB_PATH: join(tmp, 'test.db'),
  REQUIRE_AUTH: 'true', ALLOW_DEV_OTP: 'true', REQUIRE_PASSWORD: 'false', ADMIN_TOKEN: 'test-admin-token' };
const adminH = { Authorization: 'Bearer test-admin-token' };

let pass = 0, fail = 0;
function check(name, ok, extra = '') {
  if (ok) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}
async function j(method, path, body, headers = {}) {
  const r = await fetch(BASE + path, {
    method, headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined
      : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = { _raw: text }; }
  return { status: r.status, data };
}
const adm = (m, p, b) => j(m, p, b, adminH);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log('Buraq chaos-hardening test');
  const child = spawn('node', ['src/server.js'],
    { env, cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { up = (await fetch(BASE + '/health')).ok; } catch { /* not up yet */ }
      if (!up) await sleep(200);
    }
    check('server up', up, logs.slice(-400));
    if (!up) return;

    // malformed bodies -> 400, never 500
    for (const [label, path] of [
      ['app-config', '/api/v1/admin/app-config'],
      ['settings', '/api/v1/admin/settings'],
      ['regions', '/api/v1/admin/regions'],
      ['vehicle-types', '/api/v1/admin/vehicle-types'],
      ['drivers', '/api/v1/drivers'],
      ['offices', '/api/v1/admin/travel-offices'],
    ]) {
      const r = await adm(label === 'app-config' || label === 'settings' ? 'PUT' : 'POST', path, 'null');
      check(`${label} null body -> 400`, r.status === 400, r.status);
    }
    const huge = await adm('PUT', '/api/v1/admin/settings',
      '{"rider.config":"' + 'x'.repeat(3 * 1024 * 1024) + '"}');
    check('huge body -> 413', huge.status === 413, huge.status);
    check('server alive after huge body', (await fetch(BASE + '/health')).ok);
    const malformed = await adm('PUT', '/api/v1/admin/regions/%E0%A4%A', { is_active: true });
    check('malformed percent-encoding -> 400', malformed.status === 400, malformed.status);

    // admin settings allowlist
    check('settings arbitrary key -> 400',
      (await adm('PUT', '/api/v1/admin/settings', { evil_key: 'x' })).status === 400);
    check('settings internal key overwrite -> 400',
      (await adm('PUT', '/api/v1/admin/settings', { ticket_prices_updated_at: 'x' })).status === 400);
    check('settings object value -> 400',
      (await adm('PUT', '/api/v1/admin/settings', { 'rider.config': { a: 1 } })).status === 400);
    check('settings valid config -> 200',
      (await adm('PUT', '/api/v1/admin/settings',
        { 'rider.config': JSON.stringify({ title: 'بُراق' }) })).status === 200);

    // regions: validation + duplicate + strict bool
    check('region empty -> 400',
      (await adm('POST', '/api/v1/admin/regions', {})).status === 400);
    check('region bad kind -> 400',
      (await adm('POST', '/api/v1/admin/regions', { kind: 'x', name_ar: 'س' })).status === 400);
    check('region markaz no parent -> 400',
      (await adm('POST', '/api/v1/admin/regions', { kind: 'markaz', name_ar: 'مركز' })).status === 400);
    const dupRegion = { kind: 'markaz', parent_id: 'gov:qena', name_ar: 'مركز فوضى' };
    const dr1 = await adm('POST', '/api/v1/admin/regions', dupRegion);
    const dr2 = await adm('POST', '/api/v1/admin/regions', dupRegion);
    check('duplicate region -> 201 then 409', dr1.status === 201 && dr2.status === 409,
      `${dr1.status}/${dr2.status}`);
    check('region is_active string -> 400',
      (await adm('PUT', '/api/v1/admin/regions/gov%3Aqena', { is_active: 'false' })).status === 400);
    check('region huge rename -> 400',
      (await adm('PUT', '/api/v1/admin/regions/gov%3Aqena',
        { name_ar: 'x'.repeat(500) })).status === 400);

    // vehicle types: validation + duplicate + strict bool
    const vts = (await j('GET', '/api/v1/vehicle-types')).data.vehicle_types;
    const tuk = vts.find((v) => v.key === 'tuk-tuk');
    check('fare array per_km -> 400',
      (await adm('PUT', `/api/v1/admin/vehicle-types/${tuk.id}`, { per_km: [5] })).status === 400);
    check('fare active string -> 400',
      (await adm('PUT', `/api/v1/admin/vehicle-types/${tuk.id}`, { active: 'false' })).status === 400);
    check('vehicle duplicate key -> 409',
      (await adm('POST', '/api/v1/admin/vehicle-types',
        { key: 'tuk-tuk', name_ar: 'توك توك', section: 'ride' })).status === 409);
    check('vehicle bad section -> 400',
      (await adm('POST', '/api/v1/admin/vehicle-types',
        { key: 'chaos-x', name_ar: 'س', section: 'nope' })).status === 400);
    check('vehicle SQL-ish key -> 400',
      (await adm('POST', '/api/v1/admin/vehicle-types',
        { key: "a b';DROP", name_ar: 'س', section: 'ride' })).status === 400);

    // offices duplicate + strict bool
    const office = { name: 'مكتب فوضى', city: 'قوص', phones: ['01077770001'], address: 'شارع' };
    const o1 = await adm('POST', '/api/v1/admin/travel-offices', office);
    const o2 = await adm('POST', '/api/v1/admin/travel-offices', office);
    check('duplicate office -> 201 then 409', o1.status === 201 && o2.status === 409,
      `${o1.status}/${o2.status}`);
    check('office is_active string -> 400',
      (await adm('POST', '/api/v1/admin/travel-offices',
        { ...office, name: 'مكتب تاني', is_active: 'false' })).status === 400);

    // metro atomic replace: duplicate ids keep tiers intact
    const before = (await j('GET', '/api/v1/ticket-prices')).data.metro.length;
    const dupMetro = await adm('PUT', '/api/v1/admin/ticket-prices/metro', { metro: [
      { id: 'same', label: 'أ', stations_from: 1, stations_to: 9, price_egp: 8 },
      { id: 'same', label: 'ب', stations_from: 10, stations_to: 16, price_egp: 10 },
    ] });
    const after = (await j('GET', '/api/v1/ticket-prices')).data.metro.length;
    check('metro duplicate ids -> 400, tiers intact',
      dupMetro.status === 400 && after === before, `${dupMetro.status} ${before}->${after}`);

    // train duplicate
    const train = { route_from: 'قوص', route_to: 'قنا', train_class: 'ثالثة', price_egp: 25 };
    const tr1 = await adm('POST', '/api/v1/admin/ticket-prices/trains', train);
    const tr2 = await adm('POST', '/api/v1/admin/ticket-prices/trains', train);
    check('duplicate train -> 201 then 409', tr1.status === 201 && tr2.status === 409,
      `${tr1.status}/${tr2.status}`);

    // registration validation
    check('rider invalid phone -> 400',
      (await j('POST', '/api/v1/auth/register', { name: 'س', phone: '123' })).status === 400);
    check('rider huge name -> 400',
      (await j('POST', '/api/v1/auth/register',
        { name: 'x'.repeat(500), phone: '01077770002' })).status === 400);
    check('admin-create driver empty -> 400',
      (await adm('POST', '/api/v1/drivers', {})).status === 400);
    check('admin-create driver bad vehicle -> 400',
      (await adm('POST', '/api/v1/drivers',
        { name: 'س', phone: '01077770003', vehicle_type_key: 'spaceship' })).status === 400);

    // WS admin role without token is closed
    const wsClosed = await new Promise((resolve) => {
      const ws = new WebSocket(BASE.replace('http', 'ws') + '/ws?role=admin&subject_id=admin');
      const timer = setTimeout(() => { try { ws.close(); } catch { /* noop */ } resolve(false); }, 2500);
      ws.onclose = () => { clearTimeout(timer); resolve(true); };
      ws.onerror = () => {};
    });
    check('WS role=admin without token closed', wsClosed === true);

    // trip participant rules + suspend mid-trip
    const rider = await j('POST', '/api/v1/auth/register',
      { name: 'راكب فوضى', phone: '01077770010' });
    const riderH = { Authorization: `Bearer ${rider.data.token}` };
    const cap = await j('POST', '/api/v1/drivers/register',
      { name: 'كابتن فوضى', phone: '01077770011', vehicle_type: 'tuk-tuk', tier: 'unverified' });
    const capId = cap.data.driver.id;
    await adm('POST', `/api/v1/admin/drivers/${capId}/approve`, {});
    const capH = { Authorization: `Bearer ${cap.data.token}` };
    await j('POST', `/api/v1/drivers/${capId}/online`,
      { online: true, lat: 25.918, lng: 32.762 }, capH);
    const trip = await j('POST', '/api/v1/trips', {
      kind: 'ride', vehicle_type_key: 'tuk-tuk',
      from_lat: 25.918, from_lng: 32.762, to_lat: 25.93, to_lng: 32.77,
      from_name: 'قوص', to_name: 'مكان',
    }, riderH);
    check('trip offered', trip.status === 201 && trip.data.trip.status === 'offered',
      JSON.stringify(trip.data).slice(0, 160));
    const tripId = trip.data.trip.id;
    const riderProgress = await j('POST', `/api/v1/trips/${tripId}/progress`,
      { status: 'completed' }, riderH);
    check('rider cannot progress trip -> 403', riderProgress.status === 403, riderProgress.status);
    const stranger = await j('POST', '/api/v1/auth/register',
      { name: 'غريب', phone: '01077770012' });
    const strangerCancel = await j('POST', `/api/v1/trips/${tripId}/cancel`, {},
      { Authorization: `Bearer ${stranger.data.token}` });
    check('stranger cannot cancel trip -> 403', strangerCancel.status === 403, strangerCancel.status);
    const accept = await j('POST', `/api/v1/trips/${tripId}/offer/respond`,
      { driver_id: capId, decision: 'accept' }, capH);
    check('captain accepts', accept.status === 200, JSON.stringify(accept.data).slice(0, 120));
    await adm('POST', `/api/v1/admin/drivers/${capId}/suspend`, { reason: 'فوضى' });
    const afterSuspend = (await j('GET', `/api/v1/trips/${tripId}`, undefined, riderH)).data.trip;
    check('suspend accepted-not-boarded -> no_driver, driver cleared',
      afterSuspend.status === 'no_driver' && !afterSuspend.driver_id,
      `${afterSuspend.status} driver=${afterSuspend.driver_id}`);
  } finally {
    child.kill();
  }
  console.log(`\nchaos-hardening: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main();
