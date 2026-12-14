// REQUIRE_AUTH=true regression test (Saleh's phone config: auth required,
// dev OTP off). Registration/bootstrap must work WITHOUT a token — a captain
// has no token until registration issues one — while everything else stays
// authenticated and admin routes stay admin-token-only.
// Run: node test/auth-required.js (also part of npm test)
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 34569;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-auth-test-'));
const env = { ...process.env, PORT: String(PORT), DB_PATH: join(tmp, 'test.db'),
  REQUIRE_AUTH: 'true', ALLOW_DEV_OTP: 'false', REQUIRE_PASSWORD: 'false', ADMIN_TOKEN: 'test-admin-token' };

let pass = 0, fail = 0;
function check(name, ok, extra = '') {
  if (ok) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}
async function j(method, path, body, headers = {}) {
  const r = await fetch(BASE + path, {
    method, headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = { _raw: text }; }
  return { status: r.status, data };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bearer = (t) => ({ Authorization: `Bearer ${t}` });

async function main() {
  console.log('Buraq REQUIRE_AUTH=true test');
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
    check('server starts, /health public without token', up, logs.slice(-300));

    // Public reads without any token
    for (const p of ['/version', '/api/v1/regions', '/api/v1/vehicle-types',
      '/api/v1/fares', '/api/v1/availability', '/api/v1/drivers',
      '/api/v1/places/public', '/api/v1/feed/posts', '/api/v1/shared/vehicles']) {
      const r = await j('GET', p);
      check(`public GET ${p} without token`, r.status === 200, `got ${r.status} ${JSON.stringify(r.data).slice(0, 120)}`);
    }

    // Protected routes without token -> 401 {error:'unauthorized'}
    for (const [m, p, b] of [['GET', '/api/v1/trips'], ['POST', '/api/v1/trips', {}],
      ['GET', '/api/v1/places'], ['POST', '/api/v1/complaints', {}]]) {
      const r = await j(m, p, b);
      check(`protected ${m} ${p} without token is 401 unauthorized`,
        r.status === 401 && r.data.error === 'unauthorized', `got ${r.status} ${JSON.stringify(r.data)}`);
    }
    const badTok = await j('GET', '/api/v1/trips', undefined, bearer('not-a-real-token'));
    check('protected route with bad token is 401 unauthorized',
      badTok.status === 401 && badTok.data.error === 'unauthorized');

    // Captain registration without a token (the Saleh bug)
    const cap = await j('POST', '/api/v1/drivers/register',
      { name: 'كابتن تجربة', phone: '01000000002', vehicle_type: 'motorcycle', tier: 'unverified' });
    check('captain register without token succeeds + token issued',
      cap.status === 201 && !!cap.data.token && !!cap.data.driver?.id,
      `got ${cap.status} ${JSON.stringify(cap.data).slice(0, 200)}`);
    const capId = cap.data.driver.id;
    const capH = bearer(cap.data.token);

    // Stale/invalid token on a public route must not block bootstrap
    const cap2 = await j('POST', '/drivers/register',
      { name: 'كابتن تجربة', phone: '01000000002', vehicle_type: 'motorcycle', tier: 'unverified' },
      bearer('stale-token-from-old-install'));
    check('captain re-register (alias) with stale token still works',
      cap2.status === 200 && cap2.data.existing === true && !!cap2.data.token,
      `got ${cap2.status} ${JSON.stringify(cap2.data).slice(0, 200)}`);

    check('new captain application is pending', cap.data.driver.status === 'pending',
      JSON.stringify(cap.data.driver));
    const pendingOnline = await j('POST', `/api/v1/drivers/${capId}/online`,
      { online: true, lat: 25.9160, lng: 32.7635 }, capH);
    check('pending captain cannot go online under REQUIRE_AUTH (account_pending)',
      pendingOnline.status === 403 && pendingOnline.data.error === 'account_pending',
      JSON.stringify(pendingOnline.data));
    const approve = await j('POST', `/api/v1/admin/drivers/${capId}/approve`, {}, bearer('test-admin-token'));
    check('admin approves captain application', approve.status === 200 && approve.data.driver.status === 'approved',
      JSON.stringify(approve.data).slice(0, 200));

    // Captain token works for online + location
    const online = await j('POST', `/api/v1/drivers/${capId}/online`,
      { online: true, lat: 25.9160, lng: 32.7635 }, capH);
    check('captain online with registration token',
      online.status === 200 && online.data.driver.online === 1, JSON.stringify(online.data).slice(0, 200));
    const loc = await j('PUT', `/api/v1/drivers/${capId}/location`,
      { lat: 25.9162, lng: 32.7637, online: true }, capH);
    check('captain location update with token', loc.status === 200);
    const onlineNoTok = await j('POST', `/api/v1/drivers/${capId}/online`, { online: false });
    check('captain online without token is 401', onlineNoTok.status === 401);

    const avail = await j('GET', '/api/v1/availability?lat=25.9160&lng=32.7635');
    const moto = avail.data.availability?.find((a) => a.vehicle_type_key === 'motorcycle');
    check('availability (public) counts the online captain',
      avail.status === 200 && moto?.online_count >= 1, JSON.stringify(moto));

    // Rider registration without token; OTP honestly unavailable (dev off)
    const rider = await j('POST', '/api/v1/auth/register', { name: 'راكب تجربة', phone: '01000000001' });
    check('rider register without token succeeds, OTP honestly unavailable',
      rider.status === 201 && !!rider.data.token && rider.data.otp_available === false
      && rider.data.otp_error === 'otp_provider_not_connected' && rider.data.rider.phone_verified === 0,
      `got ${rider.status} ${JSON.stringify(rider.data).slice(0, 250)}`);
    const riderH = bearer(rider.data.token);
    const otpReq = await j('POST', '/api/v1/auth/otp/request', { phone: '01000000001' });
    check('OTP request fails honestly with clear error code (not 401, not fake success)',
      otpReq.status === 503 && otpReq.data.error === 'otp_provider_not_connected' && otpReq.data.sms_sent === false,
      `got ${otpReq.status} ${JSON.stringify(otpReq.data)}`);
    const otpVerify = await j('POST', '/api/v1/auth/otp/verify', { phone: '01000000001', code: '000000' });
    check('OTP verify fails honestly with error code',
      otpVerify.status === 400 && otpVerify.data.error === 'otp_provider_not_connected',
      `got ${otpVerify.status} ${JSON.stringify(otpVerify.data)}`);

    // Full offer path under REQUIRE_AUTH: rider trip -> captain sees + accepts
    const trip = await j('POST', '/api/v1/trips', {
      rider_id: rider.data.rider.id, vehicle_type_key: 'motorcycle',
      from_name: 'مكان الركوب', from_lat: 25.9160, from_lng: 32.7635,
      to_name: 'المركز', to_lat: 25.9200, to_lng: 32.7700,
    }, riderH);
    check('rider creates trip with token, offered to captain',
      trip.status === 201 && trip.data.trip.status === 'offered'
      && trip.data.trip.current_offer_driver_id === capId,
      `got ${trip.status} ${JSON.stringify(trip.data).slice(0, 250)}`);
    const offered = await j('GET', '/api/v1/trips?status=offered', undefined, capH);
    check('captain polls offered trips with token',
      offered.status === 200 && offered.data.trips.some((t) => t.id === trip.data.trip.id));
    const accept = await j('POST', `/api/v1/trips/${trip.data.trip.id}/offer/respond`,
      { driver_id: capId, decision: 'accept' }, capH);
    check('captain accepts offer with token',
      accept.status === 200 && accept.data.trip.status === 'accepted',
      `got ${accept.status} ${JSON.stringify(accept.data).slice(0, 200)}`);

    // Admin routes: admin token only, even captain/rider tokens refused
    const adminNoTok = await j('GET', '/api/v1/admin/drivers');
    check('admin drivers without token refused', adminNoTok.status === 401 || adminNoTok.status === 403,
      `got ${adminNoTok.status}`);
    const adminCapTok = await j('GET', '/api/v1/admin/drivers', undefined, capH);
    check('admin drivers with captain token refused (403 admin_only)',
      adminCapTok.status === 403 && adminCapTok.data.error === 'admin_only',
      `got ${adminCapTok.status} ${JSON.stringify(adminCapTok.data)}`);
    const adminOk = await j('GET', '/api/v1/admin/drivers', undefined, bearer('test-admin-token'));
    check('admin drivers with admin token works and lists the captain',
      adminOk.status === 200 && adminOk.data.drivers?.some((d) => d.id === capId),
      `got ${adminOk.status}`);
  } finally {
    child.kill('SIGTERM');
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
