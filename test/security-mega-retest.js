// MEGA security retest (authorized, localhost, throwaway DB).
// Intensified round beyond test/security-pentest.js: SSRF host-form
// bypasses (trailing-dot / IPv4-mapped IPv6), voice-section bypass,
// fare-shrink after boarding, confirmation pre-writing, WS fake-GPS
// guard bypass, scheduled/shared/places/push flood caps, feed-like
// impersonation, OTP SMS pumping, penalty parking on scheduled trips,
// plus refresh-reuse / helper-escalation / IDOR / ui-config / injection /
// double-accept spot checks. Every check() is one case.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { DatabaseSync } from 'node:sqlite';
import { isBlockedHost } from '../src/app-config.js';

const PORT = 34781;
let pass = 0, fail = 0;
function check(name, ok, extra = '') {
  if (ok) pass++;
  else { fail++; console.log(`  FAIL ${name} ${String(extra).slice(0, 200)}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const Q = { lat: 25.915, lng: 32.76 };
let seq = 40000000;
const nextPhone = () => '010' + String(seq++).padStart(8, '0');

async function main() {
  console.log('Buraq MEGA security retest (authorized, localhost)');
  // ---- unit: SSRF host forms ----
  for (const h of ['localhost.', 'foo.local.', 'foo.internal.',
    'instance-data.', 'metadata.google.internal.', '::ffff:7f00:1',
    '::ffff:a9fe:a9fe', '::7f00:1', '[::ffff:7f00:1]', '127.0.0.1',
    '169.254.169.254', '::1', 'fe80::1', 'fd00::1']) {
    check(`isBlockedHost ${h}`, isBlockedHost(h) === true);
  }
  for (const h of ['example.com', '192.168.1.5', '10.0.0.5', '8.8.8.8',
    '::ffff:808:808']) {
    check(`isBlockedHost allows ${h}`, isBlockedHost(h) === false);
  }

  const tmp = mkdtempSync(join(tmpdir(), 'buraq-mega-'));
  const child = spawn('node', ['src/server.js'], {
    cwd: new URL('..', import.meta.url).pathname,
    env: { ...process.env, PORT: String(PORT), DB_PATH: join(tmp, 't.db'),
      REQUIRE_AUTH: 'true', ALLOW_DEV_OTP: 'false',
      ADMIN_TOKEN: 'mega-admin-token', METRO_PRICE_CHECK: 'off',
      SCHEDULED_TRIP_MAX_PER_RIDER: '3', SHARED_SEAT_MAX_PER_RIDER: '3',
      PLACES_MAX_PER_OWNER: '3', PUSH_TOKENS_MAX_PER_SUBJECT: '3',
      OTP_REQUEST_MAX_PER_HOUR_IP: '6' },
    stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  const base = `http://127.0.0.1:${PORT}`;
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(base + '/health'); if (r.ok) break; } catch {}
    await sleep(200);
  }
  const j = async (method, path, body, headers = {}) => {
    const r = await fetch(base + path, { method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = { _text: text }; }
    return { status: r.status, data, headers: r.headers };
  };
  const adminH = { Authorization: 'Bearer mega-admin-token' };
  const B = (t) => ({ Authorization: `Bearer ${t}` });
  async function rider(dev) {
    const phone = nextPhone();
    const r = await j('POST', '/api/v1/auth/register',
      { name: 'Rider', phone, password: 'RiderPass123!',
        ...(dev ? { device_id: dev } : {}) });
    return { phone, id: r.data.rider?.id, token: r.data.token,
      refresh: r.data.refresh_token, h: B(r.data.token) };
  }
  async function captain(veh = 'tuk-tuk') {
    const phone = nextPhone();
    const r = await j('POST', '/api/v1/drivers/register',
      { name: 'Captain', phone, vehicle_type_key: veh,
        password: 'CaptainPass123!', plate: 'قنا 1' });
    const id = r.data.driver?.id;
    await j('POST', `/api/v1/admin/drivers/${id}/approve`, {}, adminH);
    return { phone, id, token: r.data.token, h: B(r.data.token) };
  }
  try {
    await j('POST', '/api/v1/admin/accounts/bootstrap',
      { username: 'owner1', name: 'Owner', password: 'OwnerPass123!' }, adminH);
    const ownerH = B((await j('POST', '/api/v1/auth/admin/login',
      { username: 'owner1', password: 'OwnerPass123!' })).data.token);
    await j('POST', '/api/v1/admin/accounts',
      { username: 'helper1', name: 'Helper', password: 'HelperPass123!',
        role: 'helper' }, ownerH);
    const helperH = B((await j('POST', '/api/v1/auth/admin/login',
      { username: 'helper1', password: 'HelperPass123!' })).data.token);

    // ---- SSRF: migration / support / sms host forms ----
    for (const u of ['http://localhost.:3001', 'http://foo.local.:3001',
      'http://foo.internal.:3001', 'http://instance-data.:3001',
      'http://[::ffff:7f00:1]:3001', 'http://[::ffff:a9fe:a9fe]',
      'http://[0:0:0:0:0:ffff:127.0.0.1]:3001']) {
      const r = await j('PUT', '/api/v1/admin/app-config',
        { server_migration: { new_address: u } }, ownerH);
      check(`migration SSRF blocked ${u}`, r.status === 400, r.status);
    }
    check('helper migration still owner-only',
      (await j('PUT', '/api/v1/admin/app-config',
        { server_migration: { new_address: 'http://192.168.1.9:3001' } },
        helperH)).status === 403);
    check('support website internal trailing-dot blocked',
      (await j('PUT', '/api/v1/admin/app-config',
        { support: { website_url: 'https://foo.local./x' } }, helperH))
        .status === 400);
    for (const u of ['https://[::ffff:7f00:1]/send',
      'https://metadata.google.internal./send',
      'https://169.254.169.254/send', 'https://foo.internal/send']) {
      const r = await j('PUT', '/api/v1/admin/push-sms/sms',
        { endpoint: u, api_key: 'k12345', sender: 'BURAQ', enabled: false },
        ownerH);
      check(`sms SSRF blocked ${u}`, r.status === 400, r.status);
    }
    check('sms local gateway still allowed',
      (await j('PUT', '/api/v1/admin/push-sms/sms',
        { endpoint: 'http://127.0.0.1:9999/send', api_key: 'k12345',
          sender: 'BURAQ', enabled: false }, ownerH)).status === 200);

    // ---- ui-config abuse ----
    for (const [name, body] of [
      ['short hex', { ui: { theme: { accent_color: '#fff' } } }],
      ['named color', { ui: { theme: { accent_color: 'red' } } }],
      ['alpha hex', { ui: { theme: { accent_color: '#d8232aff' } } }],
      ['font huge', { ui: { theme: { font_scale: 99 } } }],
      ['font zero', { ui: { theme: { font_scale: 0 } } }],
      ['bool string', { ui: { rider: { sos: 'false' } } }],
      ['unknown nested', { ui: { rider: { evil: true } } }],
      ['unknown top', { evil_section: { x: 1 } }],
    ]) {
      const r = await j('PUT', '/api/v1/admin/app-config', body, ownerH);
      check(`ui-config rejects ${name}`, r.status === 400, r.status);
    }
    const proto = await j('PUT', '/api/v1/admin/app-config',
      JSON.parse('{"ui":{"theme":{"__proto__":{"polluted":1}}}}'), ownerH);
    check('ui-config __proto__ no pollution',
      proto.status === 400 && ({}).polluted === undefined, proto.status);
    check('ui-config valid theme ok',
      (await j('PUT', '/api/v1/admin/app-config',
        { ui: { theme: { accent_color: '#112233', font_scale: 1.1 } } },
        ownerH)).status === 200);

    // ---- voice section bypass ----
    const r1 = await rider('mega-dev-r1');
    const cap1 = await captain();
    await j('POST', `/api/v1/drivers/${cap1.id}/online`,
      { online: true, ...Q }, cap1.h);
    await j('PUT', '/api/v1/admin/app-config',
      { rider_sections: { orders: false, shipping: false, shared: false } },
      ownerH);
    for (const [kind, veh, extra] of [
      ['order', 'motorcycle', {}],
      ['shipping', 'tricycle', { cargo_description: 'x', weight_kg: 5 }],
      ['shared', 'microbus', {}]]) {
      const r = await j('POST', '/api/v1/trips',
        { kind, vehicle_type_key: veh, from_lat: Q.lat, from_lng: Q.lng,
          to_lat: Q.lat + 0.01, to_lng: Q.lng, voice_request: true,
          use_free_trip: false, ...extra }, r1.h);
      check(`voice_request cannot bypass ${kind} section`,
        r.status === 400 || r.status === 403, `${r.status} ${r.data.error}`);
    }
    await j('PUT', '/api/v1/admin/app-config',
      { rider_sections: { orders: true, shipping: true, shared: true } },
      ownerH);

    // ---- flood caps: scheduled / shared / places ----
    const r2 = await rider();
    let created = 0, capped = null;
    for (let i = 0; i < 6; i++) {
      const r = await j('POST', '/api/v1/trips',
        { kind: 'ride', vehicle_type_key: 'tuk-tuk',
          from_lat: Q.lat + i * 0.0001, from_lng: Q.lng,
          to_lat: Q.lat + 0.02, to_lng: Q.lng, use_free_trip: false,
          scheduled_at: new Date(Date.now() + (i + 2) * 3600000).toISOString() },
        r2.h);
      if (r.status === 201) created++; else capped = r;
    }
    check('scheduled flood capped at env max',
      created === 3 && capped?.status === 429 &&
      capped?.data.error === 'too_many_scheduled_trips',
      `${created} ${capped?.status}`);
    let seats = 0, seatCap = null;
    for (let i = 0; i < 6; i++) {
      const r = await j('POST', '/api/v1/shared/request',
        { from_lat: Q.lat + i * 0.0001, from_lng: Q.lng,
          to_lat: Q.lat + 0.02, to_lng: Q.lng }, r2.h);
      if (r.status === 201) seats++; else seatCap = r;
    }
    check('shared seat flood capped',
      seats === 3 && seatCap?.status === 429, `${seats} ${seatCap?.status}`);
    let places = 0, placeCap = null;
    for (let i = 0; i < 6; i++) {
      const r = await j('POST', '/api/v1/places',
        { name_ar: 'place' + i, lat: Q.lat, lng: Q.lng }, r2.h);
      if (r.status === 201) places++; else placeCap = r;
    }
    check('places flood capped',
      places === 3 && placeCap?.status === 429, `${places} ${placeCap?.status}`);

    // ---- fare shrink + confirmation pre-write + WS GPS guard ----
    const r3 = await rider();
    await j('POST', `/api/v1/drivers/${cap1.id}/online`,
      { online: true, ...Q }, cap1.h);
    const trip = await j('POST', '/api/v1/trips',
      { kind: 'ride', vehicle_type_key: 'tuk-tuk', from_lat: Q.lat,
        from_lng: Q.lng, to_lat: Q.lat + 0.09, to_lng: Q.lng,
        use_free_trip: false }, r3.h);
    const tid = trip.data.trip.id;
    const fare0 = trip.data.trip.fare;
    check('setup trip offered to cap1',
      trip.data.trip.current_offer_driver_id === cap1.id && fare0 > 50,
      JSON.stringify(trip.data.trip).slice(0, 160));
    check('offered captain cannot pre-write confirmation',
      (await j('POST', `/api/v1/trips/${tid}/confirmations`,
        { kind: 'completed', answer: 'no' }, cap1.h)).status === 403);
    check('rider cannot confirm completion early',
      (await j('POST', `/api/v1/trips/${tid}/confirmations`,
        { kind: 'completed', answer: 'yes' }, r3.h)).status === 409);
    // double-accept race: exactly one wins
    const accepts = await Promise.all([0, 1, 2].map(() =>
      j('POST', `/api/v1/trips/${tid}/offer/respond`,
        { driver_id: cap1.id, decision: 'accept' }, cap1.h)));
    check('double-accept: exactly one 200',
      accepts.filter((a) => a.status === 200).length === 1,
      accepts.map((a) => a.status).join(','));
    for (const s of ['en_route', 'arrived', 'boarded']) {
      await j('POST', `/api/v1/trips/${tid}/progress`, { status: s }, cap1.h);
    }
    const shrunk = await j('POST', `/api/v1/trips/${tid}/set-destination`,
      { to_lat: Q.lat, to_lng: Q.lng, to_name: 'here' }, r3.h);
    check('boarded destination shrink keeps accepted fare',
      shrunk.status === 200 && shrunk.data.trip.fare === fare0,
      `${fare0} -> ${shrunk.data.trip?.fare}`);
    const far = await j('POST', `/api/v1/trips/${tid}/set-destination`,
      { to_lat: 48.85, to_lng: 2.35, to_name: 'paris' }, r3.h);
    check('set-destination beyond 2000km rejected', far.status === 400,
      far.status);
    // WS teleport must alert admins (was silent bypass)
    const ws = new WebSocket(
      `ws://127.0.0.1:${PORT}/ws?role=driver&subject_id=${cap1.id}&token=${cap1.token}`);
    await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
    ws.send(JSON.stringify({ type: 'subscribe', trip_id: tid }));
    await sleep(250);
    ws.send(JSON.stringify({ type: 'location', trip_id: tid,
      driver_id: cap1.id, lat: 30.05, lng: 31.25, mock: true,
      accuracy: 9999 }));
    await sleep(500);
    ws.close();
    const alerts = await j('GET', '/api/v1/admin/security-alerts',
      undefined, ownerH);
    check('WS teleport/mock raises security alerts',
      (alerts.data.security_alerts || []).length >= 2,
      JSON.stringify(alerts.data.security_alerts?.map((a) => a.kind)));
    await j('POST', `/api/v1/trips/${tid}/confirmations`,
      { kind: 'boarded', answer: 'yes' }, r3.h);
    check('rider confirms completion after captain ended',
      (await j('POST', `/api/v1/trips/${tid}/progress`,
        { status: 'completed' }, cap1.h)).status === 200 &&
      (await j('POST', `/api/v1/trips/${tid}/confirmations`,
        { kind: 'completed', answer: 'yes' }, r3.h)).status === 201);

    // ---- IDOR spot checks ----
    const stranger = await rider();
    check('IDOR trip read by stranger refused',
      (await j('GET', `/api/v1/trips/${tid}`, undefined, stranger.h))
        .status === 403);
    check('IDOR chat read by stranger refused',
      (await j('GET', `/api/v1/trips/${tid}/messages`, undefined, stranger.h))
        .status === 403);
    check('IDOR rating by stranger refused',
      (await j('POST', `/api/v1/trips/${tid}/rating`, { stars: 1 },
        stranger.h)).status === 403);

    // ---- feed like impersonation + push cap ----
    const post = await j('POST', '/api/v1/feed/posts',
      { kind: 'news', title: 'mega post', body: 'hello' }, ownerH);
    const pid = post.data.post.id;
    await j('POST', `/api/v1/feed/posts/${pid}/like`, {}, r1.h);
    const helperLike = await j('POST', `/api/v1/feed/posts/${pid}/like`,
      { liker_id: r1.id }, helperH);
    check('helper cannot unlike as rider',
      helperLike.data.likes_count === 2, JSON.stringify(helperLike.data));
    for (let i = 0; i < 6; i++) {
      await j('POST', '/api/v1/push/tokens',
        { token: 'mega-tok-' + i, platform: 'android' }, r1.h);
    }
    const pushStatus = await j('GET', '/api/v1/admin/push-sms/status',
      undefined, ownerH);
    check('push tokens capped per subject',
      pushStatus.data.fcm.registered_devices === 3,
      pushStatus.data.fcm.registered_devices);

    // ---- auth: refresh reuse family revoke, role confusion ----
    const r4 = await rider();
    check('access token is not a refresh token',
      (await j('POST', '/api/v1/auth/refresh',
        { refresh_token: r4.token })).status === 401);
    check('refresh token is not an access token',
      (await j('GET', '/api/v1/auth/me', undefined, B(r4.refresh)))
        .status === 401);
    const rot = await j('POST', '/api/v1/auth/refresh',
      { refresh_token: r4.refresh });
    check('refresh rotates', rot.status === 200 && !!rot.data.refresh_token);
    check('old refresh reuse detected',
      (await j('POST', '/api/v1/auth/refresh',
        { refresh_token: r4.refresh })).status === 401);
    check('reuse revokes whole family',
      (await j('POST', '/api/v1/auth/refresh',
        { refresh_token: rot.data.refresh_token })).status === 401);
    check('helper cannot mint owner',
      (await j('POST', '/api/v1/admin/accounts',
        { username: 'evilowner', name: 'E', password: 'EvilPass123!',
          role: 'owner' }, helperH)).status === 403);
    check('injection phone login refused generically',
      [400, 401].includes((await j('POST', '/api/v1/auth/login',
        { role: 'rider', phone: "' OR 1=1 --", password: 'x' })).status));
    check('object password login refused, no crash',
      [400, 401].includes((await j('POST', '/api/v1/auth/login',
        { role: 'rider', phone: r1.phone, password: { $gt: '' } })).status));

    // ---- penalty parking on scheduled trip ----
    // Earn a real penalty (age the booking in the throwaway DB, cancel
    // with confirmation), then prove a future scheduled booking does
    // NOT park it and the next immediate trip carries it.
    const r5 = await rider();
    const aged = await j('POST', '/api/v1/trips',
      { kind: 'ride', vehicle_type_key: 'tuk-tuk', from_lat: Q.lat,
        from_lng: Q.lng, to_lat: Q.lat + 0.02, to_lng: Q.lng,
        use_free_trip: false,
        scheduled_at: new Date(Date.now() + 86400000).toISOString() }, r5.h);
    const db = new DatabaseSync(join(tmp, 't.db'));
    db.prepare(`UPDATE trips SET created_at=datetime('now','-2 hours')
                WHERE id=?`).run(aged.data.trip.id);
    db.close();
    const cancel = await j('POST',
      `/api/v1/trips/${aged.data.trip.id}/cancel`,
      { confirm_penalty: true }, r5.h);
    check('aged scheduled cancel creates penalty',
      cancel.status === 200 && cancel.data.penalty_egp > 0,
      JSON.stringify(cancel.data).slice(0, 160));
    const sched = await j('POST', '/api/v1/trips',
      { kind: 'ride', vehicle_type_key: 'tuk-tuk',
        from_lat: Q.lat + 0.001, from_lng: Q.lng,
        to_lat: Q.lat + 0.02, to_lng: Q.lng, use_free_trip: false,
        scheduled_at: new Date(Date.now() + 2 * 86400000).toISOString() },
      r5.h);
    check('penalty NOT parked on future scheduled trip',
      sched.status === 201 && !sched.data.trip.penalty_egp,
      sched.data.trip?.penalty_egp);
    const mine = await j('GET', '/api/v1/penalties/mine', undefined, r5.h);
    check('penalty still pending after scheduled booking',
      mine.data.pending_total_egp === cancel.data.penalty_egp,
      mine.data.pending_total_egp);
    const immediate = await j('POST', '/api/v1/trips',
      { kind: 'ride', vehicle_type_key: 'tuk-tuk',
        from_lat: Q.lat + 0.002, from_lng: Q.lng,
        to_lat: Q.lat + 0.02, to_lng: Q.lng, use_free_trip: false }, r5.h);
    check('penalty attaches to next immediate trip',
      immediate.data.trip?.penalty_egp === cancel.data.penalty_egp,
      immediate.data.trip?.penalty_egp);

    // ---- OTP SMS pumping cap (last: consumes the IP budget) ----
    const statuses = [];
    for (let i = 0; i < 9; i++) {
      statuses.push((await j('POST', '/api/v1/auth/otp/request',
        { phone: nextPhone() })).status);
    }
    check('OTP pumping across phones capped per IP',
      statuses.slice(0, 6).every((s) => s === 503) &&
      statuses.slice(6).every((s) => s === 429), statuses.join(','));
    check('password reset request shares OTP cap',
      (await j('POST', '/api/v1/auth/password/reset/request',
        { phone: nextPhone() })).status === 429);
  } finally {
    child.kill();
  }
  console.log(`\nsecurity-mega-retest: ${pass} passed, ${fail} failed`);
  if (fail) { console.log(logs.slice(-800)); process.exit(1); }
}
main().catch((e) => { console.error(e); process.exit(1); });
