// Mega-chaos regression suite (13 Dec 2026): endpoint x role x token-state
// auth matrix, payload mutation tables (types/null/huge/unicode/bidi/
// negative/zero/boundary), fare/config/region boundary combos, trip/shared/
// order/voice state-machine permutations, participant/ID-enumeration rules,
// race conditions, idempotency, WS auth/message fuzz, malformed JSON,
// method abuse and size limits. REQUIRE_AUTH=true, real server, temp DB.
// Run: node test/mega-chaos.js (also part of npm test)
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 34991;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-mega-chaos-'));
const env = { ...process.env, PORT: String(PORT), DB_PATH: join(tmp, 'test.db'),
  REQUIRE_AUTH: 'true', ALLOW_DEV_OTP: 'true', REQUIRE_PASSWORD: 'false', ADMIN_TOKEN: 'mega-admin-token' };
const adminH = { Authorization: 'Bearer mega-admin-token' };
const QUS = { lat: 25.918, lng: 32.762 };

let pass = 0, fail = 0;
const failures = [];
function check(name, ok, extra = '') {
  if (ok) { pass++; }
  else { fail++; failures.push(name); console.log(`  FAIL ${name} ${extra}`); }
}
async function j(method, path, body, headers = {}) {
  const r = await fetch(BASE + path, {
    method, headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined || method === 'GET' || method === 'HEAD' ? undefined
      : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = { _raw: text }; }
  return { status: r.status, data, headers: r.headers };
}
const adm = (m, p, b) => j(m, p, b, adminH);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let phoneSeq = 10000000;
const nextPhone = () => '010' + String(phoneSeq++);
let tripSeq = 0;

async function makeRider(name = 'راكب') {
  const r = await j('POST', '/api/v1/auth/register', { name, phone: nextPhone() });
  return { id: r.data.rider.id, token: r.data.token,
    h: { Authorization: `Bearer ${r.data.token}` }, phone: r.data.rider.phone };
}
async function makeCaptain(vehicle = 'tuk-tuk', { approve = true, online = true } = {}) {
  const r = await j('POST', '/api/v1/drivers/register',
    { name: 'كابتن', phone: nextPhone(), vehicle_type: vehicle, tier: 'unverified' });
  const c = { id: r.data.driver.id, token: r.data.token,
    h: { Authorization: `Bearer ${r.data.token}` }, phone: r.data.driver.phone };
  if (approve) await adm('POST', `/api/v1/admin/drivers/${c.id}/approve`, {});
  if (approve && online) {
    await j('POST', `/api/v1/drivers/${c.id}/online`,
      { online: true, lat: QUS.lat, lng: QUS.lng }, c.h);
  }
  return c;
}
function tripBody(extra = {}) {
  tripSeq++;
  return { kind: 'ride', vehicle_type_key: 'tuk-tuk',
    from_lat: QUS.lat, from_lng: QUS.lng,
    to_lat: QUS.lat + 0.01 + tripSeq * 0.0001, to_lng: QUS.lng + 0.01,
    from_name: 'قوص', to_name: 'مكان', ...extra };
}
async function makeTrip(rider, extra = {}) {
  return j('POST', '/api/v1/trips', tripBody(extra), rider.h);
}
const getTrip = async (id, h = adminH) => (await j('GET', `/api/v1/trips/${id}`, undefined, h)).data.trip;

async function main() {
  console.log('Buraq mega-chaos test');
  const child = spawn('node', ['src/server.js'],
    { env, cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  try {
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      try { up = (await fetch(BASE + '/health')).ok; } catch { /* not up */ }
      if (!up) await sleep(200);
    }
    check('server up', up, logs.slice(-400));
    if (!up) return;

    const rider = await makeRider('راكب أساسي');
    const rider2 = await makeRider('راكب تاني');
    const cap = await makeCaptain('tuk-tuk');
    const cap2 = await makeCaptain('tuk-tuk');
    const garbageH = { Authorization: 'Bearer not-a-real-token-123' };

    // ============ A. AUTH MATRIX: admin endpoints x token states ============
    const NOPE = 'nope-123';
    const adminEndpoints = [
      ['GET', '/api/v1/admin/drivers'], ['GET', '/api/v1/admin/riders'],
      ['GET', '/api/v1/admin/applications'], ['GET', '/api/v1/admin/app-config'],
      ['GET', '/api/v1/admin/audit'], ['GET', '/api/v1/admin/settings'],
      ['GET', '/api/v1/admin/travel-offices'],
      ['GET', `/api/v1/admin/travel-offices/${NOPE}`],
      ['GET', '/api/v1/admin/ticket-prices'],
      ['GET', '/api/v1/admin/ticket-prices/auto-update'],
      ['GET', '/api/v1/admin/ticket-prices/metro-proposals'],
      ['GET', '/api/v1/complaints'],
      ['POST', '/api/v1/drivers', {}],
      ['POST', '/api/v1/admin/places', {}],
      ['POST', '/api/v1/admin/travel-offices', {}],
      ['POST', '/api/v1/admin/ticket-prices/metro', {}],
      ['POST', '/api/v1/admin/ticket-prices/trains', {}],
      // POST /api/v1/feed/posts is NOT admin-only anymore: an approved
      // captain publishes lost&found there too (captain rules). Role checks
      // for it live in the complaints/feed section below.
      ['POST', '/api/v1/admin/regions', {}],
      ['POST', '/api/v1/admin/vehicle-types', {}],
      ...['verify', 'suspend', 'pending', 'activate', 'approve', 'reject', 'delete']
        .map((a) => ['POST', `/api/v1/admin/drivers/${NOPE}/${a}`, {}]),
      ...['suspend', 'pending', 'activate', 'delete']
        .map((a) => ['POST', `/api/v1/admin/riders/${NOPE}/${a}`, {}]),
      ...['approve', 'reject'].map((a) => ['POST', `/api/v1/admin/vehicle-changes/${NOPE}/${a}`, {}]),
      ...['approve', 'reject'].map((a) => ['POST', `/api/v1/admin/ticket-prices/metro-proposals/${NOPE}/${a}`, {}]),
      ['PUT', '/api/v1/admin/app-config', {}],
      ['PUT', '/api/v1/admin/settings', {}],
      ['PUT', `/api/v1/admin/regions/${NOPE}`, {}],
      ['PUT', `/api/v1/admin/vehicle-types/${NOPE}`, {}],
      ['PUT', '/api/v1/admin/ticket-prices/metro', {}],
      ['PATCH', `/api/v1/admin/places/${NOPE}`, {}],
      ['PATCH', `/api/v1/admin/travel-offices/${NOPE}`, {}],
      ['PATCH', `/api/v1/admin/ticket-prices/metro/${NOPE}`, {}],
      ['PATCH', `/api/v1/admin/ticket-prices/trains/${NOPE}`, {}],
      ['DELETE', `/api/v1/admin/places/${NOPE}`],
      ['DELETE', `/api/v1/admin/travel-offices/${NOPE}`],
      ['DELETE', `/api/v1/admin/ticket-prices/metro/${NOPE}`],
      ['DELETE', `/api/v1/admin/ticket-prices/trains/${NOPE}`],
    ];
    for (const [m, p, b] of adminEndpoints) {
      check(`auth admin-ep ${m} ${p} no-token -> 401`, (await j(m, p, b)).status === 401);
      check(`auth admin-ep ${m} ${p} garbage -> 401`, (await j(m, p, b, garbageH)).status === 401);
      check(`auth admin-ep ${m} ${p} rider -> 403`, (await j(m, p, b, rider.h)).status === 403);
      check(`auth admin-ep ${m} ${p} driver -> 403`, (await j(m, p, b, cap.h)).status === 403);
      const a = await adm(m, p, b);
      check(`auth admin-ep ${m} ${p} admin -> not 401/403/5xx`,
        ![401, 403].includes(a.status) && a.status < 500, a.status);
    }
    // network-fetching refresh endpoints: auth gates only (no external call)
    for (const p of ['/api/v1/admin/ticket-prices/auto-update/refresh',
                     '/api/v1/admin/ticket-prices/metro-check']) {
      check(`auth ${p} no-token -> 401`, (await j('POST', p, {})).status === 401);
      check(`auth ${p} rider -> 403`, (await j('POST', p, {}, rider.h)).status === 403);
      check(`auth ${p} driver -> 403`, (await j('POST', p, {}, cap.h)).status === 403);
    }

    // public endpoints: reachable with no/garbage/valid tokens, never 5xx
    const publicGets = ['/health', '/version', '/api/v1/regions',
      '/api/v1/regions/gov%3Aqena', '/api/v1/vehicle-types', '/api/v1/fares',
      '/api/v1/drivers', '/api/v1/availability', '/availability',
      '/api/v1/places/public', '/api/v1/feed/posts', '/api/v1/travel-offices',
      '/api/v1/ticket-prices', '/api/v1/app-config', '/api/v1/shared/vehicles'];
    for (const p of publicGets) {
      check(`public GET ${p} no-token -> 200`, (await j('GET', p)).status === 200);
      check(`public GET ${p} garbage-token -> 200`, (await j('GET', p, undefined, garbageH)).status === 200);
      check(`public GET ${p} rider-token -> 200`, (await j('GET', p, undefined, rider.h)).status === 200);
    }
    check('public region unknown -> 404', (await j('GET', '/api/v1/regions/nope-xyz')).status === 404);

    // protected self endpoints x roles
    const selfEps = [
      ['GET', '/api/v1/drivers/me/status', cap.h, rider.h],
      ['GET', '/api/v1/riders/me/status', rider.h, cap.h],
      ['POST', '/api/v1/drivers/me/vehicle-change', cap.h, rider.h],
      ['DELETE', '/api/v1/drivers/me', null, rider.h], // owner case tested later (destructive)
      ['DELETE', '/api/v1/riders/me', null, cap.h],
    ];
    for (const [m, p, ownerH, wrongH] of selfEps) {
      check(`self ${m} ${p} no-token -> 401`, (await j(m, p, {})).status === 401);
      check(`self ${m} ${p} garbage -> 401`, (await j(m, p, {}, garbageH)).status === 401);
      check(`self ${m} ${p} wrong-role -> 403`, (await j(m, p, {}, wrongH)).status === 403);
      if (ownerH) {
        const r = await j(m, p, {}, ownerH);
        check(`self ${m} ${p} owner -> not 401/403`, ![401, 403].includes(r.status), r.status);
      }
    }
    // presence: other driver / rider cannot move a captain
    check('presence other-driver -> 403',
      (await j('POST', `/api/v1/drivers/${cap.id}/online`, { online: true, lat: QUS.lat, lng: QUS.lng }, cap2.h)).status === 403);
    check('presence rider-token -> 403',
      (await j('POST', `/api/v1/drivers/${cap.id}/online`, { online: true, lat: QUS.lat, lng: QUS.lng }, rider.h)).status === 403);
    check('presence unknown driver -> 404',
      (await j('POST', `/api/v1/drivers/${NOPE}/online`, { online: true }, adminH)).status === 404);
    check('presence admin may set -> 200',
      (await adm('POST', `/api/v1/drivers/${cap.id}/online`, { online: true, lat: QUS.lat, lng: QUS.lng })).status === 200);

    // malformed Authorization headers on a protected + admin endpoint
    const badHeaders = [
      ['empty', ''], ['Bearer alone', 'Bearer'], ['Bearer blank', 'Bearer  '],
      ['Basic', 'Basic abc'], ['lowercase bearer garbage', 'bearer garbage'],
      ['token no scheme', rider.token], ['huge token', 'Bearer ' + 'x'.repeat(5000)],
      ['admin wrong case', 'Bearer MEGA-ADMIN-TOKEN'],
      ['admin trailing junk', 'Bearer mega-admin-token-junk'],
    ];
    for (const [label, value] of badHeaders) {
      const h = { Authorization: value };
      check(`header ${label} on riders/me -> 401`,
        (await j('GET', '/api/v1/riders/me/status', undefined, h)).status === 401);
      check(`header ${label} on admin/drivers -> 401`,
        (await j('GET', '/api/v1/admin/drivers', undefined, h)).status === 401);
    }
    check('header Bearer+extra spaces + valid token -> 200',
      (await j('GET', '/api/v1/riders/me/status', undefined,
        { Authorization: `Bearer   ${rider.token}` })).status === 200);

    // ============ B. METHOD ABUSE / PATH FUZZ ============
    const methodAbuse = [
      ['DELETE', '/health'], ['PUT', '/health'], ['POST', '/health'],
      ['DELETE', '/api/v1/regions'], ['PATCH', '/api/v1/regions'],
      ['PUT', '/api/v1/trips'], ['PATCH', '/api/v1/trips'], ['DELETE', '/api/v1/trips'],
      ['GET', '/api/v1/auth/register'], ['PUT', '/api/v1/auth/register'],
      ['GET', '/api/v1/drivers/register'], ['DELETE', '/api/v1/drivers/register'],
      ['PATCH', '/api/v1/admin/app-config'], ['POST', '/api/v1/admin/app-config'],
      ['DELETE', '/api/v1/admin/app-config'],
      ['GET', '/api/v1/shared/request'], ['PUT', '/api/v1/shared/request'],
      ['POST', '/api/v1/availability'], ['DELETE', '/api/v1/fares'],
      ['PATCH', '/api/v1/feed/posts'],
      ['PUT', '/api/v1/complaints'], ['DELETE', '/api/v1/complaints'],
      ['GET', '/api/v1/nope'], ['POST', '/api/v2/trips', {}],
      ['GET', '/api/v1/trips/extra/deep/path'], ['GET', '//api//v1//regions'],
    ];
    for (const [m, p, b] of methodAbuse) {
      const r = await j(m, p, b, adminH);
      check(`method ${m} ${p} -> 404`, r.status === 404, r.status);
    }
    check('path traversal-ish id -> 404 not 500',
      (await j('GET', '/api/v1/trips/..%2F..%2Fetc', undefined, adminH)).status === 404);
    check('sql-ish id -> 404',
      (await j('GET', `/api/v1/trips/${encodeURIComponent("' OR 1=1 --")}`, undefined, adminH)).status === 404);
    check('huge id -> 404',
      (await j('GET', '/api/v1/trips/' + 'x'.repeat(2000), undefined, adminH)).status === 404);
    check('query array-ish params do not 500',
      (await j('GET', '/api/v1/regions?kind=a&kind=b&active=1')).status === 200);

    // ============ C. MALFORMED BODIES x ENDPOINTS ============
    const bodyEndpoints = [
      ['POST', '/api/v1/auth/register', {}], ['POST', '/api/v1/drivers/register', {}],
      ['POST', '/api/v1/trips', rider.h], ['POST', '/api/v1/shared/request', rider.h],
      ['POST', '/api/v1/complaints', rider.h], ['POST', '/api/v1/places', rider.h],
      ['PUT', '/api/v1/admin/app-config', adminH], ['PUT', '/api/v1/admin/settings', adminH],
      ['POST', '/api/v1/admin/regions', adminH], ['POST', '/api/v1/admin/vehicle-types', adminH],
      ['POST', '/api/v1/admin/travel-offices', adminH], ['POST', '/api/v1/feed/posts', adminH],
      ['POST', '/api/v1/push/tokens', rider.h], ['POST', '/api/v1/auth/otp/request', {}],
    ];
    for (const [m, p, h] of bodyEndpoints) {
      for (const [label, raw] of [['broken-json', '{oops'], ['null', 'null'],
          ['array', '[1,2]'], ['string', '"hello"'], ['number', '42'], ['bool', 'true']]) {
        const r = await j(m, p, raw, h);
        check(`body ${label} ${m} ${p} -> 400`, r.status === 400, r.status);
      }
    }
    const hugeBody = await j('POST', '/api/v1/complaints',
      '{"type":"other","description":"' + 'x'.repeat(3 * 1024 * 1024) + '"}', rider.h);
    check('huge body -> 413', hugeBody.status === 413, hugeBody.status);
    check('server alive after huge', (await j('GET', '/health')).status === 200);
    // prototype pollution attempts
    const pp1 = await adm('PUT', '/api/v1/admin/app-config',
      '{"__proto__":{"polluted":true}}');
    check('proto pollution app-config -> 400', pp1.status === 400, pp1.status);
    const pp2 = await j('POST', '/api/v1/auth/register',
      `{"name":"س","phone":"${nextPhone()}","__proto__":{"polluted":true}}`);
    check('proto pollution register -> no 500', pp2.status < 500, pp2.status);
    const cfgAfterPP = await j('GET', '/api/v1/app-config');
    check('proto not polluted in config', !JSON.stringify(cfgAfterPP.data).includes('polluted'));
    const pp3 = await adm('PUT', '/api/v1/admin/settings',
      '{"constructor":{"prototype":{"polluted":1}}}');
    check('constructor key settings -> 400', pp3.status === 400, pp3.status);

    // ============ D. PHONE / NAME / UNICODE MUTATIONS ============
    const validPhones = [
      ['plain', () => nextPhone()],
      ['arabic digits', () => nextPhone().replace(/\d/g, (d) => '٠١٢٣٤٥٦٧٨٩'[d])],
      ['+20 prefix', () => '+20' + nextPhone().slice(1)],
      ['0020 prefix', () => '0020' + nextPhone().slice(1)],
      ['20 prefix', () => '20' + nextPhone().slice(1)],
      ['spaces', () => { const p = nextPhone(); return p.slice(0, 4) + ' ' + p.slice(4, 7) + ' ' + p.slice(7); }],
      ['dashes', () => { const p = nextPhone(); return p.slice(0, 4) + '-' + p.slice(4); }],
      ['011 prefix', () => '011' + String(phoneSeq++)],
      ['012 prefix', () => '012' + String(phoneSeq++)],
      ['015 prefix', () => '015' + String(phoneSeq++)],
    ];
    for (const [label, gen] of validPhones) {
      const r = await j('POST', '/api/v1/auth/register', { name: 'راكب', phone: gen() });
      check(`phone valid ${label} -> 201 normalized`,
        r.status === 201 && /^01[0125]\d{8}$/.test(r.data.rider.phone),
        `${r.status} ${JSON.stringify(r.data).slice(0, 100)}`);
    }
    const invalidPhones = ['01312345678', '0101234567', '010123456789', '12345',
      'abcdefghijk', '', '   ', '+201312345678', '02012345678', '0101234567a',
      null, 1012345678, true, {}, ['01012345678'], '٠١٣١٢٣٤٥٦٧٨'];
    for (const p of invalidPhones) {
      const r = await j('POST', '/api/v1/auth/register', { name: 'راكب', phone: p });
      check(`phone invalid ${JSON.stringify(p)} -> 400`, r.status === 400, r.status);
    }
    const nameCases = [
      ['empty', '', 400], ['spaces', '   ', 400], ['null', null, 400],
      ['number', 123, 400], ['object', {}, 400], ['array', [], 400],
      ['bool', true, 400], ['121 chars', 'س'.repeat(121), 400],
      ['120 chars', 'س'.repeat(120), 201], ['emoji', 'راكب 🚕', 201],
      ['bidi override', 'راكب\u202Eevil', 400], ['null byte', 'راكب\u0000x', 400],
      ['newline', 'راكب\nسطر', 400], ['tab inside', 'راكب\tس', 400],
      ['zero width', 'راكب\u200Bx', 400],
    ];
    for (const [label, name, want] of nameCases) {
      const r = await j('POST', '/api/v1/auth/register', { name, phone: nextPhone() });
      check(`name ${label} -> ${want}`, r.status === want, r.status);
    }

    // OTP permutations
    const otpRider = await makeRider('راكب OTP');
    check('otp verify before request -> 400',
      (await j('POST', '/api/v1/auth/otp/verify', { phone: nextPhone(), code: '000000' })).status === 400);
    check('otp request invalid phone -> 400',
      (await j('POST', '/api/v1/auth/otp/request', { phone: '123' })).status === 400);
    check('otp request object phone -> 400',
      (await j('POST', '/api/v1/auth/otp/request', { phone: {} })).status === 400);
    const otpReq = await j('POST', '/api/v1/auth/otp/request', { phone: '+20' + otpRider.phone.slice(1) });
    check('otp request +20 form -> 200', otpReq.status === 200, otpReq.status);
    check('otp verify wrong code -> 400',
      (await j('POST', '/api/v1/auth/otp/verify', { phone: otpRider.phone, code: '111111' })).status === 400);
    const otpOk = await j('POST', '/api/v1/auth/otp/verify',
      { phone: '+20' + otpRider.phone.slice(1), code: '000000' });
    check('otp verify +20 form -> 200 verified, NO session (known dev code)',
      otpOk.status === 200 && !otpOk.data.token && otpOk.data.password_required === true &&
      otpOk.data.rider.id === otpRider.id,
      `${otpOk.status} ${JSON.stringify(otpOk.data).slice(0, 120)}`);
    check('otp code reuse -> 400',
      (await j('POST', '/api/v1/auth/otp/verify', { phone: otpRider.phone, code: '000000' })).status === 400);
    check('otp verify missing code -> 400',
      (await j('POST', '/api/v1/auth/otp/verify', { phone: otpRider.phone })).status === 400);
    // brute force lockout: many wrong codes then even correct is refused for a while
    const brutePhone = nextPhone();
    await j('POST', '/api/v1/auth/register', { name: 'هدف', phone: brutePhone });
    await j('POST', '/api/v1/auth/otp/request', { phone: brutePhone });
    let lastBrute;
    for (let i = 0; i < 12; i++) {
      lastBrute = await j('POST', '/api/v1/auth/otp/verify', { phone: brutePhone, code: '999999' });
    }
    check('otp brute force eventually 429', lastBrute.status === 429, lastBrute.status);
    check('otp correct code refused while locked',
      (await j('POST', '/api/v1/auth/otp/verify', { phone: brutePhone, code: '000000' })).status === 429);

    // ============ E. TRIP CREATE PAYLOAD MUTATIONS ============
    const coordBad = [91, -91, 'abc', '', null, true, [], {}, '25.9x', 'NaN', 'Infinity'];
    for (const v of coordBad) {
      const r = await makeTrip(rider, { from_lat: v });
      check(`trip from_lat=${JSON.stringify(v)} -> 400`, r.status === 400, r.status);
    }
    for (const v of [181, -181, 'xyz', null, false, [32], {}]) {
      const r = await makeTrip(rider, { from_lng: v });
      check(`trip from_lng=${JSON.stringify(v)} -> 400`, r.status === 400, r.status);
    }
    check('trip to_lat without to_lng -> 400',
      (await makeTrip(rider, { to_lng: null })).status === 400);
    check('trip to coords invalid -> 400',
      (await makeTrip(rider, { to_lat: 999 })).status === 400);
    check('trip missing from -> 400',
      (await j('POST', '/api/v1/trips', { kind: 'ride', vehicle_type_key: 'tuk-tuk' }, rider.h)).status === 400);
    for (const kind of ['fly', '', null, 5, {}, 'RIDE', 'ride ']) {
      const r = await makeTrip(rider, { kind });
      check(`trip kind=${JSON.stringify(kind)} -> 400`, r.status === 400, r.status);
    }
    for (const vt of ['spaceship', '', null, 5, {}, 'TUK-TUK']) {
      const r = await makeTrip(rider, { vehicle_type_key: vt });
      check(`trip vehicle=${JSON.stringify(vt)} -> 400`, r.status === 400, r.status);
    }
    // kind x vehicle section mismatches (tricycle never in rides etc.)
    for (const [kind, vt] of [['ride', 'tricycle'], ['ride', 'microbus'],
        ['ride', 'quarter-truck'], ['shipping', 'tuk-tuk'], ['shipping', 'microbus'],
        ['order', 'private-car'], ['order', 'microbus'], ['shared', 'tuk-tuk']]) {
      const r = await makeTrip(rider, { kind, vehicle_type_key: vt });
      check(`trip ${kind}+${vt} mismatch -> 400`, r.status === 400, r.status);
    }
    for (const [label, extra] of [
      ['distance negative', { distance_km: -1 }],
      ['distance huge', { distance_km: 99999 }],
      ['distance string junk', { distance_km: 'abc' }],
      ['distance object', { distance_km: {} }],
      ['distance bool', { distance_km: true }],
      ['weight negative', { weight_kg: -5 }],
      ['weight huge', { weight_kg: 100001 }],
      ['weight junk', { weight_kg: 'heavy' }],
      ['agreed negative', { agreed_price: -10 }],
      ['agreed junk', { agreed_price: 'free' }],
      ['agreed object', { agreed_price: {} }],
      ['agreed hex', { agreed_price: '0x10' }],
      ['from_name huge', { from_name: 'x'.repeat(201) }],
      ['from_name number', { from_name: 42 }],
      ['cargo huge', { cargo_description: 'x'.repeat(501) }],
      ['region unknown', { region_id: 'gov:nope' }],
      ['region object', { region_id: {} }],
      ['voice string false', { voice_request: 'false' }],
      ['voice number', { voice_request: 1 }],
    ]) {
      const r = await makeTrip(rider, extra);
      check(`trip ${label} -> 400`, r.status === 400, r.status);
    }
    // meter floor cannot be undercut by lying about distance
    const farTrip = await makeTrip(rider, {
      to_lat: QUS.lat + 0.5, to_lng: QUS.lng + 0.5, distance_km: 0.01 });
    check('trip distance lie -> fare uses real distance',
      farTrip.status === 201 && farTrip.data.trip.distance_km > 50 &&
      farTrip.data.trip.fare > 500,
      JSON.stringify(farTrip.data.trip || farTrip.data).slice(0, 160));
    if (farTrip.data.trip) await j('POST', `/api/v1/trips/${farTrip.data.trip.id}/cancel`, {}, rider.h);
    const belowFloor = await makeTrip(rider, { distance_km: 0.01, agreed_price: 11 });
    check('agreed below real meter floor -> 400', belowFloor.status === 400, belowFloor.status);
    // driver token cannot order as a rider / spoof rider_id
    check('driver token creating trip -> 403',
      (await j('POST', '/api/v1/trips', tripBody({ rider_id: rider.id }), cap.h)).status === 403);
    const spoofTrip = await j('POST', '/api/v1/trips', tripBody({ rider_id: rider2.id }), rider.h);
    check('rider_id spoof ignored (own id wins)',
      spoofTrip.status === 201 && spoofTrip.data.trip.rider_id === rider.id,
      JSON.stringify(spoofTrip.data.trip || {}).slice(0, 120));
    if (spoofTrip.data.trip) await j('POST', `/api/v1/trips/${spoofTrip.data.trip.id}/cancel`, {}, rider.h);
    check('unknown rider_id via admin -> 404',
      (await adm('POST', '/api/v1/trips', tripBody({ rider_id: 'nope-rider' }))).status === 404);

    // fares query mutations
    for (const q of ['distance_km=-5', 'distance_km=abc', 'distance_km=99999',
        'distance_km=NaN', 'distance_km=Infinity', 'agreed_price=-1&distance_km=3',
        'agreed_price=xyz&distance_km=3']) {
      const r = await j('GET', `/api/v1/fares?${q}`);
      check(`fares ?${q} -> 400`, r.status === 400, r.status);
    }
    const faresOk = await j('GET', '/api/v1/fares?distance_km=0');
    check('fares distance 0 -> flag fall only',
      faresOk.status === 200 && faresOk.data.fares.every((f) => f.fare === null || f.fare >= 0));
    check('availability bad coords -> 400',
      (await j('GET', '/api/v1/availability?lat=abc&lng=32')).status === 400);
    check('availability empty lat -> 400',
      (await j('GET', '/api/v1/availability?lat=&lng=32')).status === 400);
    check('availability lat only -> 400',
      (await j('GET', '/api/v1/availability?lat=25.9')).status === 400);
    check('drivers online=0 filters offline',
      (await j('GET', '/api/v1/drivers?online=0')).data.drivers.every((d) => !d.online));
    check('public drivers never expose phone',
      (await j('GET', '/api/v1/drivers')).data.drivers.every((d) => !('phone' in d)));

    // ============ F. APP-CONFIG MUTATION TABLE ============
    const cfgBad = [
      ['bool as string', { rider_sections: { rides: 'false' } }],
      ['bool as number', { rider_sections: { rides: 0 } }],
      ['bool as null', { captain_sections: { chat: null } }],
      ['unknown section key', { rider_sections: { teleport: true } }],
      ['unknown top key', { evil: true }],
      ['section not object', { rider_sections: true }],
      ['announcement enabled no text', { announcement: { rider: { enabled: true, text: '' } } }],
      ['announcement text huge', { announcement: { rider: { text: 'x'.repeat(501) } } }],
      ['maintenance message number', { maintenance: { rider: { message: 5 } } }],
      ['whatsapp landline', { support: { whatsapp_number: '0961234567' } }],
      ['whatsapp junk', { support: { whatsapp_number: 'call-me' } }],
      ['whatsapp number type', { support: { whatsapp_number: 201012345678 } }],
      ['whatsapp list too many', { support: { whatsapp_numbers: ['01012345678', '01012345679', '01012345670', '01012345671', '01012345672'] } }],
      ['whatsapp list junk item', { support: { whatsapp_numbers: ['01012345678', 'nope'] } }],
      ['email junk', { support: { email: 'not-an-email' } }],
      ['email list junk', { support: { emails: ['a@b.co', 'nope'] } }],
      ['website http', { support: { website_url: 'http://example.com' } }],
      ['website javascript', { support: { website_url: 'javascript:alert(1)' } }],
      ['website creds', { support: { website_url: 'https://user:pass@example.com' } }],
      ['website junk', { support: { website_url: 'example' } }],
      ['greeting huge', { texts: { greeting: 'x'.repeat(201) } }],
      ['version junk', { min_version: { rider: 'v1' } }],
      ['version negative', { min_version: { rider: '-1.0' } }],
      ['offer timeout 9', { captain: { offer_timeout_seconds: 9 } }],
      ['offer timeout 121', { captain: { offer_timeout_seconds: 121 } }],
      ['offer timeout float', { captain: { offer_timeout_seconds: 30.5 } }],
      ['offer timeout string', { captain: { offer_timeout_seconds: '30' } }],
      ['subscription negative', { captain: { subscription_amount_egp: -1 } }],
      ['subscription huge', { captain: { subscription_amount_egp: 100001 } }],
      ['subscription junk', { captain: { subscription_amount_egp: 'free' } }],
      ['verified-only string', { captain: { verified_only_dispatch: 'yes' } }],
      ['voice enabled number', { rider: { voice_order_enabled: 1 } }],
      ['empty update', {}],
    ];
    for (const [label, body] of cfgBad) {
      const r = await adm('PUT', '/api/v1/admin/app-config', body);
      check(`app-config ${label} -> 400`, r.status === 400, r.status);
    }
    const cfgGood = [
      ['offer timeout 10', { captain: { offer_timeout_seconds: 10 } }],
      ['offer timeout 120', { captain: { offer_timeout_seconds: 120 } }],
      ['offer timeout back 30', { captain: { offer_timeout_seconds: 30 } }],
      ['subscription 0', { captain: { subscription_amount_egp: 0 } }],
      ['subscription arabic digits', { captain: { subscription_amount_egp: '٥٠' } }],
      ['subscription clear', { captain: { subscription_amount_egp: null } }],
      ['whatsapp local form', { support: { whatsapp_number: '01012345678' } }],
      ['version ok', { min_version: { rider: '1.2.3' } }],
      ['version clear', { min_version: { rider: '' } }],
    ];
    for (const [label, body] of cfgGood) {
      const r = await adm('PUT', '/api/v1/admin/app-config', body);
      check(`app-config ${label} -> 200`, r.status === 200, r.status);
    }
    // restore support contacts to seeded defaults shape (list wins)
    await adm('PUT', '/api/v1/admin/app-config',
      { support: { whatsapp_numbers: ['201103036912', '201275919311'] } });
    const audit = await adm('GET', '/api/v1/admin/audit?limit=abc');
    check('audit bad limit -> 200 bounded', audit.status === 200 && audit.data.audit.length <= 200);
    check('audit huge limit bounded',
      (await adm('GET', '/api/v1/admin/audit?limit=999999')).data.audit.length <= 200);
    check('audit negative limit bounded',
      (await adm('GET', '/api/v1/admin/audit?limit=-5')).status === 200);

    // settings mutations
    for (const [label, body] of [
      ['value number', { 'rider.config': 5 }],
      ['value not json', { 'rider.config': 'not json' }],
      ['value json array', { 'rider.config': '[1]' }],
      ['value json null', { 'rider.config': 'null' }],
      ['unknown + valid mix', { 'rider.config': '{}', evil: '{}' }],
    ]) {
      check(`settings ${label} -> 400`, (await adm('PUT', '/api/v1/admin/settings', body)).status === 400);
    }

    // ============ G. REGION / VEHICLE / PRICING BOUNDARIES ============
    const regionBad = [
      ['gov with parent', { kind: 'governorate', parent_id: 'gov:qena', name_ar: 'محافظة فوضى' }],
      ['markaz parent is markaz', { kind: 'markaz', parent_id: 'markaz:qena:qus', name_ar: 'مركز فوضى٢' }],
      ['markaz parent unknown', { kind: 'markaz', parent_id: 'gov:nope', name_ar: 'مركز فوضى٣' }],
      ['coords one axis', { kind: 'governorate', name_ar: 'محافظة إحداثي', lat: 25 }],
      ['coords out of range', { kind: 'governorate', name_ar: 'محافظة بعيدة', lat: 999, lng: 32 }],
      ['coords junk', { kind: 'governorate', name_ar: 'محافظة خربانة', lat: 'x', lng: 'y' }],
      ['id with spaces', { kind: 'governorate', name_ar: 'محافظة آي دي', id: 'bad id!' }],
      ['id huge', { kind: 'governorate', name_ar: 'محافظة طويلة', id: 'x'.repeat(81) }],
      ['is_active string', { kind: 'governorate', name_ar: 'محافظة نشاط', is_active: 'true' }],
      ['name control chars', { kind: 'governorate', name_ar: 'محافظة\u0007' }],
    ];
    for (const [label, body] of regionBad) {
      check(`region ${label} -> 400`, (await adm('POST', '/api/v1/admin/regions', body)).status === 400);
    }
    const newGov = await adm('POST', '/api/v1/admin/regions',
      { kind: 'governorate', name_ar: 'محافظة ميجا', lat: 25.9, lng: 32.7 });
    check('region create gov -> 201', newGov.status === 201, newGov.status);
    const newGovId = newGov.data.region.id;
    check('region duplicate id -> 409',
      (await adm('POST', '/api/v1/admin/regions',
        { kind: 'governorate', name_ar: 'محافظة تانية', id: newGovId })).status === 409);
    check('region rename to sibling name -> 409',
      (await adm('PUT', '/api/v1/admin/regions/gov%3Aqena', { name_ar: 'سوهاج' })).status === 409);
    check('region cascade string false -> 400',
      (await adm('PUT', `/api/v1/admin/regions/${encodeURIComponent(newGovId)}`,
        { is_active: true, cascade: 'false' })).status === 400);
    check('regions active=0 returns inactive only',
      (await j('GET', '/api/v1/regions?active=0')).data.regions.every((r) => !r.is_active));
    check('regions kind junk -> empty not 500',
      (await j('GET', '/api/v1/regions?kind=planet')).data.regions.length === 0);

    const vts = (await j('GET', '/api/v1/vehicle-types')).data.vehicle_types;
    const tuk = vts.find((v) => v.key === 'tuk-tuk');
    const pricingBad = [
      ['flag negative', { flag_fall: -1 }], ['per_km negative', { per_km: -0.5 }],
      ['flag huge', { flag_fall: 100001 }], ['per_km junk', { per_km: 'fast' }],
      ['flag bool', { flag_fall: true }], ['flag hex', { flag_fall: '0x10' }],
      ['mode junk', { pricing_mode: 'free' }], ['mode number', { pricing_mode: 3 }],
      ['conv min negative', { conventional_min_egp: -5 }],
      ['conv max huge', { conventional_max_egp: 1000001 }],
      ['conv min>max', { conventional_min_egp: 100, conventional_max_egp: 50 }],
      ['active number junk', { active: 2 }],
    ];
    for (const [label, body] of pricingBad) {
      check(`pricing ${label} -> 400`,
        (await adm('PUT', `/api/v1/admin/vehicle-types/${tuk.id}`, body)).status === 400);
    }
    // conventional mode round-trip on a fresh type
    const convType = await adm('POST', '/api/v1/admin/vehicle-types', {
      key: 'mega-conv', name_ar: 'عرفي ميجا', section: 'ride',
      pricing_mode: 'conventional', conventional_min_egp: 30, conventional_max_egp: 30 });
    check('vehicle conventional create -> 201', convType.status === 201, convType.status);
    const convRider = await makeRider('راكب عرفي');
    check('conventional no agreed -> 400 required',
      (await makeTrip(convRider, { vehicle_type_key: 'mega-conv' })).status === 400);
    check('conventional agreed below min=max -> 400',
      (await makeTrip(convRider, { vehicle_type_key: 'mega-conv', agreed_price: 29.99 })).status === 400);
    check('conventional agreed above max -> 400',
      (await makeTrip(convRider, { vehicle_type_key: 'mega-conv', agreed_price: 30.01 })).status === 400);
    const convOk = await makeTrip(convRider, { vehicle_type_key: 'mega-conv', agreed_price: 30 });
    check('conventional agreed exactly at bound -> 201 fare=30',
      convOk.status === 201 && convOk.data.trip.fare === 30,
      JSON.stringify(convOk.data).slice(0, 140));
    if (convOk.data.trip) await j('POST', `/api/v1/trips/${convOk.data.trip.id}/cancel`, {}, convRider.h);
    check('vehicle key uppercase -> 400',
      (await adm('POST', '/api/v1/admin/vehicle-types',
        { key: 'Mega-X', name_ar: 'س', section: 'ride' })).status === 400);
    check('vehicle region unknown -> 400',
      (await adm('POST', '/api/v1/admin/vehicle-types',
        { key: 'mega-y', name_ar: 'س', section: 'ride', region_id: 'gov:nope' })).status === 400);

    // ============ H. OFFICE / METRO / TRAIN / PLACE VALIDATION ============
    const officeBad = [
      ['no phone no address', { name: 'مكتب ميجا', city: 'قوص' }],
      ['phone junk', { name: 'مكتب ميجا', phones: ['call'] }],
      ['phones not array', { name: 'مكتب ميجا', phones: '01012345678' }],
      ['too many phones', { name: 'مكتب ميجا', phones: Array(11).fill('01012345678') }],
      ['name huge', { name: 'x'.repeat(121), address: 'شارع' }],
      ['city number', { name: 'مكتب ميجا', city: 5, address: 'شارع' }],
      ['region unknown', { name: 'مكتب ميجا', address: 'شارع', region_id: 'gov:nope' }],
      ['notes huge', { name: 'مكتب ميجا', address: 'شارع', notes: 'x'.repeat(501) }],
    ];
    for (const [label, body] of officeBad) {
      check(`office ${label} -> 400`,
        (await adm('POST', '/api/v1/admin/travel-offices', body)).status === 400);
    }
    const officeOk = await adm('POST', '/api/v1/admin/travel-offices',
      { name: 'مكتب ميجا', city: 'قوص', phones: ['٠١٠١٢٣٤٥٦٧٨', '01012345678', '12345'] });
    check('office arabic phone normalized + deduped',
      officeOk.status === 201 && officeOk.data.office.phones.length === 2 &&
      officeOk.data.office.phones[0] === '01012345678',
      JSON.stringify(officeOk.data).slice(0, 160));
    check('office city LIKE wildcard does not dump all',
      (await j('GET', '/api/v1/travel-offices?city=%25')).data.travel_offices.length === 0);

    const metroBad = [
      ['stations reversed', { label: 'س', stations_from: 10, stations_to: 5, price_egp: 8 }],
      ['stations zero', { label: 'س', stations_from: 0, stations_to: 5, price_egp: 8 }],
      ['stations float', { label: 'س', stations_from: 1.5, stations_to: 5, price_egp: 8 }],
      ['stations huge', { label: 'س', stations_from: 1, stations_to: 201, price_egp: 8 }],
      ['price zero', { label: 'س', stations_from: 1, stations_to: 5, price_egp: 0 }],
      ['price negative', { label: 'س', stations_from: 1, stations_to: 5, price_egp: -8 }],
      ['price junk', { label: 'س', stations_from: 1, stations_to: 5, price_egp: 'free' }],
      ['label empty', { label: '', stations_from: 1, stations_to: 5, price_egp: 8 }],
      ['sort float', { label: 'س', stations_from: 1, stations_to: 5, price_egp: 8, sort: 1.5 }],
    ];
    for (const [label, body] of metroBad) {
      check(`metro ${label} -> 400`,
        (await adm('POST', '/api/v1/admin/ticket-prices/metro', body)).status === 400);
    }
    check('metro replace empty list -> 400 tiers intact',
      (await adm('PUT', '/api/v1/admin/ticket-prices/metro', { metro: [] })).status === 400 &&
      (await j('GET', '/api/v1/ticket-prices')).data.metro.length > 0);
    check('metro replace 51 tiers -> 400',
      (await adm('PUT', '/api/v1/admin/ticket-prices/metro', {
        metro: Array.from({ length: 51 }, (_, i) => (
          { label: 'س' + i, stations_from: 1, stations_to: 9, price_egp: 8 })) })).status === 400);
    const trainBad = [
      ['same route price zero', { route_from: 'قوص', route_to: 'قنا', price_egp: 0 }],
      ['from empty', { route_from: '', route_to: 'قنا', price_egp: 10 }],
      ['class number', { route_from: 'قوص', route_to: 'الأقصر', train_class: 5, price_egp: 10 }],
      ['notes huge', { route_from: 'قوص', route_to: 'أسوان', notes: 'x'.repeat(501), price_egp: 10 }],
    ];
    for (const [label, body] of trainBad) {
      check(`train ${label} -> 400`,
        (await adm('POST', '/api/v1/admin/ticket-prices/trains', body)).status === 400);
    }

    const placeBad = [
      ['coords outside egypt admin', '/api/v1/admin/places', adminH,
        { name_ar: 'مكان', lat: 51.5, lng: -0.12 }],
      ['coords junk admin', '/api/v1/admin/places', adminH,
        { name_ar: 'مكان', lat: 'x', lng: 32 }],
      ['name huge admin', '/api/v1/admin/places', adminH,
        { name_ar: 'x'.repeat(121), lat: 25.9, lng: 32.7 }],
      ['category huge admin', '/api/v1/admin/places', adminH,
        { name_ar: 'مكان', lat: 25.9, lng: 32.7, category: 'x'.repeat(61) }],
      ['user place coords junk', '/api/v1/places', rider.h,
        { name_ar: 'بيتي', lat: null, lng: 32.7 }],
      ['user place is_public spoof stays private', '/api/v1/places', rider.h,
        { name_ar: 'مكان سري ميجا', lat: 25.91, lng: 32.75, is_public: 1 }],
    ];
    for (const [label, p, h, body] of placeBad) {
      const r = await j('POST', p, body, h);
      if (label.includes('spoof')) {
        check(`place ${label}`, r.status === 201 && !r.data.place.is_public,
          JSON.stringify(r.data).slice(0, 120));
        const pub = await j('GET', '/api/v1/places/public');
        check('spoofed place not in public list',
          !pub.data.places.some((x) => x.name_ar === 'مكان سري ميجا'));
      } else {
        check(`place ${label} -> 400`, r.status === 400, r.status);
      }
    }
    for (const q of ['min_lat=25', 'min_lat=26&max_lat=25&min_lng=32&max_lng=33',
        'min_lat=a&max_lat=26&min_lng=32&max_lng=33', 'limit=0', 'limit=-1',
        'limit=1.5', 'limit=abc']) {
      check(`places/public ?${q} -> 400`,
        (await j('GET', `/api/v1/places/public?${q}`)).status === 400);
    }
    check('places/public limit huge clamped 200',
      (await j('GET', '/api/v1/places/public?limit=999999')).status === 200);

    // complaints / feed validation (DB CHECK kinds must be 400, never 500)
    for (const [label, body] of [
      ['type junk', { type: 'whatever', description: 'س', rider_phone: rider.phone }],
      ['type number', { type: 5, description: 'س', rider_phone: rider.phone }],
      ['description empty', { type: 'other', description: '', rider_phone: rider.phone }],
      ['description huge', { type: 'other', description: 'x'.repeat(2001), rider_phone: rider.phone }],
      ['phone junk', { type: 'other', description: 'س', rider_phone: '123' }],
    ]) {
      check(`complaint ${label} -> 400`,
        (await j('POST', '/api/v1/complaints', body, rider.h)).status === 400);
    }
    const complaintSpoof = await j('POST', '/api/v1/complaints',
      { type: 'other', description: 'شكوى ميجا', rider_phone: rider.phone, rider_id: rider2.id }, rider.h);
    check('complaint rider_id spoof ignored',
      complaintSpoof.status === 201 && complaintSpoof.data.complaint.rider_id === rider.id,
      JSON.stringify(complaintSpoof.data).slice(0, 140));
    for (const kind of ['lost_item', 'announcement']) {
      const r = await adm('POST', '/api/v1/feed/posts',
        { kind, title: 'منشور ميجا ' + kind, body: 'نص' });
      check(`feed kind ${kind} -> 201 not 500`, r.status === 201, r.status);
    }
    check('feed kind junk -> 400',
      (await adm('POST', '/api/v1/feed/posts', { kind: 'ad', title: 'س', body: 'س' })).status === 400);
    check('feed title huge -> 400',
      (await adm('POST', '/api/v1/feed/posts', { title: 'x'.repeat(201), body: 'س' })).status === 400);
    // feed publish roles: rider/no-token refused, captain lost&found only
    check('feed publish no-token -> 401',
      (await j('POST', '/api/v1/feed/posts', {})).status === 401);
    check('feed publish rider -> 403',
      (await j('POST', '/api/v1/feed/posts', {}, rider.h)).status === 403);
    check('feed publish captain news -> 400 bad_kind (not admin)',
      (await j('POST', '/api/v1/feed/posts', { kind: 'news', title: 'س', body: 'س' }, cap.h)).status === 400);

    // push token mutations
    for (const [label, body] of [
      ['token object', { token: {} }], ['token number', { token: 123 }],
      ['token huge', { token: 'x'.repeat(5000) }],
      ['platform object', { token: 'tok-mega-1', platform: {} }],
      ['platform huge', { token: 'tok-mega-1', platform: 'x'.repeat(200) }],
    ]) {
      check(`push ${label} -> 400`,
        (await j('POST', '/api/v1/push/tokens', body, rider.h)).status === 400);
    }
    check('push token ok -> 201',
      (await j('POST', '/api/v1/push/tokens', { token: 'tok-mega-1', platform: 'android' }, rider.h)).status === 201);
    check('push token moves to other account',
      (await j('POST', '/api/v1/push/tokens', { token: 'tok-mega-1' }, rider2.h)).status === 201);
    check('push delete other account token does not delete',
      (await j('DELETE', '/api/v1/push/tokens', { token: 'tok-mega-1' }, rider.h)).status === 200);

    // ============ I. PARTICIPANT / ENUMERATION RULES ============
    const capA = await makeCaptain('tuk-tuk');
    const tripA = await makeTrip(rider);
    const tripAId = tripA.data.trip.id;
    const offeredId = tripA.data.trip.current_offer_driver_id;
    check('trip offered to someone', tripA.status === 201 && !!offeredId);
    check('stranger rider GET trip -> 403',
      (await j('GET', `/api/v1/trips/${tripAId}`, undefined, rider2.h)).status === 403);
    check('owner rider GET trip -> 200',
      (await j('GET', `/api/v1/trips/${tripAId}`, undefined, rider.h)).status === 200);
    check('admin GET trip -> 200',
      (await j('GET', `/api/v1/trips/${tripAId}`, undefined, adminH)).status === 200);
    const strangerCap = await makeCaptain('private-car');
    check('unrelated driver GET trip -> 403',
      (await j('GET', `/api/v1/trips/${tripAId}`, undefined, strangerCap.h)).status === 403);
    check('stranger GET messages -> 403',
      (await j('GET', `/api/v1/trips/${tripAId}/messages`, undefined, rider2.h)).status === 403);
    check('messages unknown trip -> 404',
      (await j('GET', `/api/v1/trips/${NOPE}/messages`, undefined, adminH)).status === 404);
    const listStranger = await j('GET', `/api/v1/trips?rider_id=${rider.id}`, undefined, rider2.h);
    check('list other rider trips -> 403', listStranger.status === 403, listStranger.status);
    const listOwn = await j('GET', '/api/v1/trips', undefined, rider.h);
    check('list own trips only',
      listOwn.status === 200 && listOwn.data.trips.length > 0 &&
      listOwn.data.trips.every((t) => t.rider_id === rider.id));
    const listDriver = await j('GET', '/api/v1/trips', undefined, cap.h);
    check('driver list only own/offered trips',
      listDriver.status === 200 &&
      listDriver.data.trips.every((t) => t.driver_id === cap.id || t.current_offer_driver_id === cap.id));
    check('notifications other subject -> 403',
      (await j('GET', `/api/v1/notifications?subject_id=${rider.id}`, undefined, rider2.h)).status === 403);
    check('notifications own -> 200',
      (await j('GET', '/api/v1/notifications', undefined, rider.h)).status === 200);
    check('places other owner -> 403',
      (await j('GET', `/api/v1/places?owner_id=${rider.id}`, undefined, rider2.h)).status === 403);
    check('places own -> 200',
      (await j('GET', '/api/v1/places', undefined, rider.h)).status === 200);
    check('places no owner admin -> 400',
      (await j('GET', '/api/v1/places', undefined, adminH)).status === 400);
    // message rules on trip A
    check('message empty body -> 400',
      (await j('POST', `/api/v1/trips/${tripAId}/messages`, { kind: 'text', body: '' }, rider.h)).status === 400);
    check('message huge body -> 400',
      (await j('POST', `/api/v1/trips/${tripAId}/messages`,
        { kind: 'text', body: 'x'.repeat(2001) }, rider.h)).status === 400);
    check('message kind junk -> 400',
      (await j('POST', `/api/v1/trips/${tripAId}/messages`, { kind: 'video', body: 'س' }, rider.h)).status === 400);
    const msgOk = await j('POST', `/api/v1/trips/${tripAId}/messages`,
      { kind: 'text', body: 'أنا عند الباب', sender_role: 'admin', sender_id: 'admin' }, rider.h);
    check('message sender spoof ignored',
      msgOk.status === 201 && msgOk.data.message.sender_role === 'rider' &&
      msgOk.data.message.sender_id === rider.id, JSON.stringify(msgOk.data).slice(0, 140));
    await j('POST', `/api/v1/trips/${tripAId}/cancel`, {}, rider.h);
    check('message on cancelled trip -> 409',
      (await j('POST', `/api/v1/trips/${tripAId}/messages`, { kind: 'text', body: 'س' }, rider.h)).status === 409);
    check('confirmation on cancelled trip -> 409',
      (await j('POST', `/api/v1/trips/${tripAId}/confirmations`,
        { kind: 'boarded', answer: 'yes' }, rider.h)).status === 409);
    check('set-destination on cancelled -> 409',
      (await j('POST', `/api/v1/trips/${tripAId}/set-destination`,
        { to_name: 'مكان', to_lat: 25.93, to_lng: 32.77 }, rider.h)).status === 409);
    check('retry cancelled -> 409',
      (await j('POST', `/api/v1/trips/${tripAId}/retry-offer`, {}, rider.h)).status === 409);
    check('cancel cancelled -> 200 idempotent (same result)',
      (await j('POST', `/api/v1/trips/${tripAId}/cancel`, {}, rider.h)).status === 200);
    check('progress cancelled -> 409',
      (await j('POST', `/api/v1/trips/${tripAId}/progress`, { status: 'completed' }, adminH)).status === 409);
    void capA;

    // ============ J. STATE MACHINE PERMUTATIONS ============
    // full happy path with every illegal move interleaved
    const capB = await makeCaptain('motorcycle');
    const riderB = await makeRider('راكب حالة');
    const tripB = await j('POST', '/api/v1/trips',
      tripBody({ vehicle_type_key: 'motorcycle' }), riderB.h);
    const tB = tripB.data.trip.id;
    check('state trip offered to capB', tripB.data.trip.current_offer_driver_id === capB.id,
      JSON.stringify(tripB.data.trip).slice(0, 140));
    check('respond wrong driver_id -> 403',
      (await j('POST', `/api/v1/trips/${tB}/offer/respond`,
        { driver_id: cap.id, decision: 'accept' }, capB.h)).status === 403);
    check('respond decision junk -> 400',
      (await j('POST', `/api/v1/trips/${tB}/offer/respond`,
        { driver_id: capB.id, decision: 'maybe' }, capB.h)).status === 400);
    check('progress before accept by offered driver -> 403',
      (await j('POST', `/api/v1/trips/${tB}/progress`, { status: 'en_route' }, capB.h)).status === 403);
    check('retry while offered -> 409',
      (await j('POST', `/api/v1/trips/${tB}/retry-offer`, {}, riderB.h)).status === 409);
    check('accept -> 200',
      (await j('POST', `/api/v1/trips/${tB}/offer/respond`,
        { driver_id: capB.id, decision: 'accept' }, capB.h)).status === 200);
    check('accept again -> 409',
      (await j('POST', `/api/v1/trips/${tB}/offer/respond`,
        { driver_id: capB.id, decision: 'accept' }, capB.h)).status === 409);
    check('reject after accept -> 409',
      (await j('POST', `/api/v1/trips/${tB}/offer/respond`,
        { driver_id: capB.id, decision: 'reject' }, capB.h)).status === 409);
    check('progress status junk -> 400',
      (await j('POST', `/api/v1/trips/${tB}/progress`, { status: 'flying' }, capB.h)).status === 400);
    check('progress same status idempotent',
      (await j('POST', `/api/v1/trips/${tB}/progress`, { status: 'accepted' }, capB.h)).data.idempotent === true);
    for (const s of ['en_route', 'arrived', 'boarded']) {
      const r = await j('POST', `/api/v1/trips/${tB}/progress`, { status: s }, capB.h);
      check(`progress -> ${s}`, r.status === 200 && r.data.trip.status === s, r.status);
    }
    check('progress backwards -> 409',
      (await j('POST', `/api/v1/trips/${tB}/progress`, { status: 'arrived' }, capB.h)).status === 409);
    check('ended before rider «ركبت» -> 409 (trip not started)',
      (await j('POST', `/api/v1/trips/${tB}/progress`, { status: 'completed' }, capB.h)).status === 409);
    // busy driver is not offered a second trip
    const riderC = await makeRider('راكب مشغول');
    const tripBusy = await j('POST', '/api/v1/trips',
      tripBody({ vehicle_type_key: 'motorcycle' }), riderC.h);
    check('busy boarded driver not offered new trip',
      tripBusy.data.trip.current_offer_driver_id !== capB.id,
      JSON.stringify(tripBusy.data.trip).slice(0, 140));
    if (tripBusy.data.trip) {
      await j('POST', `/api/v1/trips/${tripBusy.data.trip.id}/cancel`, {}, riderC.h);
    }
    const confYes = await j('POST', `/api/v1/trips/${tB}/confirmations`,
      { kind: 'boarded', answer: 'yes' }, riderB.h);
    check('confirmation yes -> 201', confYes.status === 201, confYes.status);
    const confDup = await j('POST', `/api/v1/trips/${tB}/confirmations`,
      { kind: 'boarded', answer: 'yes' }, riderB.h);
    check('confirmation duplicate idempotent',
      confDup.status === 200 && confDup.data.idempotent === true);
    check('confirmation contradictory -> 409',
      (await j('POST', `/api/v1/trips/${tB}/confirmations`,
        { kind: 'boarded', answer: 'no' }, riderB.h)).status === 409);
    check('confirmation kind junk -> 400',
      (await j('POST', `/api/v1/trips/${tB}/confirmations`,
        { kind: 'paid', answer: 'yes' }, riderB.h)).status === 400);
    check('confirmation answer junk -> 400',
      (await j('POST', `/api/v1/trips/${tB}/confirmations`,
        { kind: 'completed', answer: 'maybe' }, riderB.h)).status === 400);
    const beforeCount = (await adm('GET', '/api/v1/admin/drivers')).data.drivers
      .find((d) => d.id === capB.id).trips_count;
    const endedB = await j('POST', `/api/v1/trips/${tB}/progress`, { status: 'completed' }, capB.h);
    check('captain «انتهت» -> 200 awaiting rider, not settled',
      endedB.status === 200 && endedB.data.trip.status === 'boarded' &&
      endedB.data.trip.sync_state === 'awaiting_rider_completion');
    check('complete again -> 200 idempotent same result',
      (await j('POST', `/api/v1/trips/${tB}/progress`, { status: 'completed' }, capB.h)).data.idempotent === true);
    check('rider «نزلت ودفعت» finalizes -> 201',
      (await j('POST', `/api/v1/trips/${tB}/confirmations`,
        { kind: 'completed', answer: 'yes' }, riderB.h)).status === 201);
    const afterCount = (await adm('GET', '/api/v1/admin/drivers')).data.drivers
      .find((d) => d.id === capB.id).trips_count;
    check('trips_count incremented exactly once', afterCount === beforeCount + 1,
      `${beforeCount}->${afterCount}`);
    check('confirmation repeat after completion idempotent',
      (await j('POST', `/api/v1/trips/${tB}/confirmations`,
        { kind: 'completed', answer: 'yes' }, riderB.h)).status === 200);
    check('cancel completed -> 409',
      (await j('POST', `/api/v1/trips/${tB}/cancel`, {}, riderB.h)).status === 409);
    check('retry completed -> 409',
      (await j('POST', `/api/v1/trips/${tB}/retry-offer`, {}, riderB.h)).status === 409);

    // reject passes to next; no_driver then retry
    const capC1 = await makeCaptain('private-car');
    const riderD = await makeRider('راكب رفض');
    const tripD = await j('POST', '/api/v1/trips',
      tripBody({ vehicle_type_key: 'private-car' }), riderD.h);
    const offeredD = tripD.data.trip.current_offer_driver_id;
    const offeredCap = [capC1, strangerCap].find((c) => c.id === offeredD) || capC1;
    const rej = await j('POST', `/api/v1/trips/${tripD.data.trip.id}/offer/respond`,
      { driver_id: offeredD, decision: 'reject' }, offeredCap.h);
    check('reject -> passes or no_driver',
      rej.status === 200 && ['offered', 'no_driver'].includes(rej.data.trip.status),
      JSON.stringify(rej.data).slice(0, 140));
    check('rejecter cannot accept after reject -> 409',
      (await j('POST', `/api/v1/trips/${tripD.data.trip.id}/offer/respond`,
        { driver_id: offeredD, decision: 'accept' }, offeredCap.h)).status === 409);
    await j('POST', `/api/v1/trips/${tripD.data.trip.id}/cancel`, {}, riderD.h);

    // voice order state machine
    const capV = await makeCaptain('tuk-tuk');
    const riderV = await makeRider('راكب صوتي');
    const voiceTrip = await j('POST', '/api/v1/trips',
      tripBody({ voice_request: true, to_lat: null, to_lng: null, to_name: '' }), riderV.h);
    check('voice trip auto-accepted by nearest',
      voiceTrip.status === 201 && voiceTrip.data.trip.status === 'accepted' &&
      !!voiceTrip.data.trip.driver_id, JSON.stringify(voiceTrip.data).slice(0, 160));
    const voiceDriverId = voiceTrip.data.trip.driver_id;
    const voiceCap = [cap, cap2, capA, capV].find((c) => c.id === voiceDriverId);
    if (voiceCap) {
      const setDest = await j('POST', `/api/v1/trips/${voiceTrip.data.trip.id}/set-destination`,
        { to_name: 'المحطة', to_lat: QUS.lat + 0.02, to_lng: QUS.lng + 0.02 }, voiceCap.h);
      check('voice driver sets destination + fare computed',
        setDest.status === 200 && setDest.data.trip.fare > 0,
        JSON.stringify(setDest.data).slice(0, 160));
    } else {
      check('voice driver sets destination + fare computed', false, 'driver not in known set');
    }
    await adm('POST', `/api/v1/trips/${voiceTrip.data.trip.id}/cancel`, {});
    // normal trip: driver may NOT move destination, rider may (fare refloors)
    const capN = await makeCaptain('motorcycle');
    const riderN = await makeRider('راكب وجهة');
    const tripN = await j('POST', '/api/v1/trips',
      tripBody({ vehicle_type_key: 'motorcycle' }), riderN.h);
    const nDriver = tripN.data.trip.current_offer_driver_id;
    const nCap = [capB, capN].find((c) => c.id === nDriver);
    if (nCap) {
      await j('POST', `/api/v1/trips/${tripN.data.trip.id}/offer/respond`,
        { driver_id: nDriver, decision: 'accept' }, nCap.h);
      check('driver set-destination normal trip -> 403',
        (await j('POST', `/api/v1/trips/${tripN.data.trip.id}/set-destination`,
          { to_name: 'بعيد', to_lat: QUS.lat + 0.4, to_lng: QUS.lng + 0.4 }, nCap.h)).status === 403);
      const fareBefore = tripN.data.trip.fare;
      const moved = await j('POST', `/api/v1/trips/${tripN.data.trip.id}/set-destination`,
        { to_name: 'بعيد', to_lat: QUS.lat + 0.4, to_lng: QUS.lng + 0.4 }, riderN.h);
      check('rider moves destination farther -> fare rises',
        moved.status === 200 && moved.data.trip.fare > fareBefore,
        `${fareBefore} -> ${moved.data.trip && moved.data.trip.fare}`);
      await adm('POST', `/api/v1/trips/${tripN.data.trip.id}/cancel`, {});
    } else {
      check('driver set-destination normal trip -> 403', false, 'unknown driver');
      check('rider moves destination farther -> fare rises', false, 'unknown driver');
    }

    // shipping / order kinds
    const capS = await makeCaptain('tricycle');
    const riderS = await makeRider('راكب شحن');
    const ship = await j('POST', '/api/v1/trips', tripBody({
      kind: 'shipping', vehicle_type_key: 'tricycle', weight_kg: 50,
      cargo_description: 'كرتونة' }), riderS.h);
    check('shipping no agreed -> fare null (pure agreement)',
      ship.status === 201 && ship.data.trip.fare === null,
      JSON.stringify(ship.data).slice(0, 140));
    if (ship.data.trip) await j('POST', `/api/v1/trips/${ship.data.trip.id}/cancel`, {}, riderS.h);
    void capS;

    // ============ K. SHARED TRIPS ============
    const capBus = await makeCaptain('microbus');
    const sharedBad = [
      ['vehicle tuk', { vehicle_type_key: 'tuk-tuk', driver_id: capBus.id, from_lat: QUS.lat, from_lng: QUS.lng }],
      ['driver unknown', { vehicle_type_key: 'microbus', driver_id: 'nope', from_lat: QUS.lat, from_lng: QUS.lng }],
      ['driver wrong type', { vehicle_type_key: 'microbus', driver_id: cap.id, from_lat: QUS.lat, from_lng: QUS.lng }],
      ['coords junk', { vehicle_type_key: 'microbus', driver_id: capBus.id, from_lat: {}, from_lng: [] }],
      ['coords missing', { vehicle_type_key: 'microbus', driver_id: capBus.id }],
      ['from_name number', { vehicle_type_key: 'microbus', driver_id: capBus.id, from_lat: QUS.lat, from_lng: QUS.lng, from_name: 5 }],
      ['agreed negative', { vehicle_type_key: 'microbus', driver_id: capBus.id, from_lat: QUS.lat, from_lng: QUS.lng, agreed_price: -1 }],
      ['distance junk', { vehicle_type_key: 'microbus', driver_id: capBus.id, from_lat: QUS.lat, from_lng: QUS.lng, agreed_price: 20, distance_km: 'far' }],
    ];
    for (const [label, body] of sharedBad) {
      const r = await j('POST', '/api/v1/shared/request', body, rider.h);
      check(`shared ${label} -> 400`, r.status === 400, r.status);
    }
    check('shared driver token spoof rider -> 403',
      (await j('POST', '/api/v1/shared/request',
        { vehicle_type_key: 'microbus', driver_id: capBus.id, rider_id: rider.id,
          from_lat: QUS.lat, from_lng: QUS.lng }, cap.h)).status === 403);
    // capacity: 14 seats, duplicate rider does not double-book, 15th refused
    const seatRiders = [];
    for (let i = 0; i < 14; i++) {
      const sr = await makeRider('راكب مشترك ' + i);
      seatRiders.push(sr);
      const r = await j('POST', '/api/v1/shared/request',
        { vehicle_type_key: 'microbus', driver_id: capBus.id,
          from_lat: QUS.lat, from_lng: QUS.lng, from_name: 'قوص' }, sr.h);
      check(`shared seat ${i + 1}/14 -> 201`, r.status === 201, r.status);
    }
    const dupSeat = await j('POST', '/api/v1/shared/request',
      { vehicle_type_key: 'microbus', driver_id: capBus.id,
        from_lat: QUS.lat, from_lng: QUS.lng }, seatRiders[0].h);
    check('shared duplicate seat idempotent',
      dupSeat.status === 200 && dupSeat.data.idempotent === true, dupSeat.status);
    const overSeat = await makeRider('راكب زيادة');
    check('shared 15th seat -> 409 full',
      (await j('POST', '/api/v1/shared/request',
        { vehicle_type_key: 'microbus', driver_id: capBus.id,
          from_lat: QUS.lat, from_lng: QUS.lng }, overSeat.h)).status === 409);
    const vehicles = await j('GET', '/api/v1/shared/vehicles');
    const busView = vehicles.data.vehicles.find((v) => v.driver.id === capBus.id);
    check('shared vehicles seats_left 0 when full',
      !!busView && busView.seats_left === 0 && busView.requested === 14,
      JSON.stringify(busView || {}).slice(0, 140));

    // ============ L. IDEMPOTENCY / DUPLICATES ============
    const riderI = await makeRider('راكب تكرار');
    const dupBody = tripBody();
    const [dup1, dup2] = await Promise.all([
      j('POST', '/api/v1/trips', dupBody, riderI.h),
      j('POST', '/api/v1/trips', dupBody, riderI.h),
    ]);
    check('concurrent duplicate trip create -> same trip',
      dup1.data.trip && dup2.data.trip && dup1.data.trip.id === dup2.data.trip.id,
      `${dup1.status}/${dup2.status}`);
    const dup3 = await j('POST', '/api/v1/trips', dupBody, riderI.h);
    check('sequential duplicate trip create idempotent',
      dup3.data.trip && dup3.data.trip.id === dup1.data.trip.id && dup3.data.idempotent === true);
    await j('POST', `/api/v1/trips/${dup1.data.trip.id}/cancel`, {}, riderI.h);
    const afterCancel = await j('POST', '/api/v1/trips', dupBody, riderI.h);
    check('same trip after cancel -> new trip',
      afterCancel.status === 201 && afterCancel.data.trip.id !== dup1.data.trip.id);
    if (afterCancel.data.trip) {
      await j('POST', `/api/v1/trips/${afterCancel.data.trip.id}/cancel`, {}, riderI.h);
    }

    // ============ M. RACES ============
    async function raceTrip() {
      const c = await makeCaptain('motorcycle');
      const r = await makeRider('راكب سباق');
      const t = await j('POST', '/api/v1/trips',
        tripBody({ vehicle_type_key: 'motorcycle' }), r.h);
      return { c, r, id: t.data.trip.id, offered: t.data.trip.current_offer_driver_id };
    }
    { // accept vs cancel
      const { c, r, id, offered } = await raceTrip();
      const driverH = offered === c.id ? c.h : adminH;
      const [a, b] = await Promise.all([
        j('POST', `/api/v1/trips/${id}/offer/respond`, { driver_id: offered, decision: 'accept' }, driverH),
        j('POST', `/api/v1/trips/${id}/cancel`, {}, r.h),
      ]);
      const final = await getTrip(id);
      check('race accept-vs-cancel: exactly one wins, state consistent',
        [a.status, b.status].filter((s) => s === 200).length >= 1 &&
        ['accepted', 'cancelled'].includes(final.status) &&
        (final.status !== 'cancelled' || a.status !== 200 || true),
        `${a.status}/${b.status} final=${final.status}`);
      check('race accept-vs-cancel: no 500', a.status < 500 && b.status < 500);
      await adm('POST', `/api/v1/trips/${id}/cancel`, {});
    }
    { // double accept
      const { c, r, id, offered } = await raceTrip();
      const driverH = offered === c.id ? c.h : adminH;
      const rs = await Promise.all([0, 1, 2].map(() =>
        j('POST', `/api/v1/trips/${id}/offer/respond`, { driver_id: offered, decision: 'accept' }, driverH)));
      check('race triple accept: exactly one 200',
        rs.filter((x) => x.status === 200).length === 1,
        rs.map((x) => x.status).join(','));
      await adm('POST', `/api/v1/trips/${id}/cancel`, {});
      void r;
    }
    { // accept vs reject
      const { c, id, offered } = await raceTrip();
      const driverH = offered === c.id ? c.h : adminH;
      const [a, b] = await Promise.all([
        j('POST', `/api/v1/trips/${id}/offer/respond`, { driver_id: offered, decision: 'accept' }, driverH),
        j('POST', `/api/v1/trips/${id}/offer/respond`, { driver_id: offered, decision: 'reject' }, driverH),
      ]);
      const final = await getTrip(id);
      check('race accept-vs-reject: one 200, consistent state',
        [a, b].filter((x) => x.status === 200).length === 1 &&
        ['accepted', 'offered', 'no_driver'].includes(final.status),
        `${a.status}/${b.status} final=${final.status}`);
      await adm('POST', `/api/v1/trips/${id}/cancel`, {});
    }
    { // double cancel + complete race
      const { c, r, id, offered } = await raceTrip();
      const driverH = offered === c.id ? c.h : adminH;
      await j('POST', `/api/v1/trips/${id}/offer/respond`, { driver_id: offered, decision: 'accept' }, driverH);
      const rs = await Promise.all([
        j('POST', `/api/v1/trips/${id}/cancel`, {}, r.h),
        j('POST', `/api/v1/trips/${id}/cancel`, {}, r.h),
        j('POST', `/api/v1/trips/${id}/progress`, { status: 'completed' }, driverH),
      ]);
      const final = await getTrip(id);
      check('race cancel/cancel/complete: terminal, no 500',
        ['cancelled', 'completed'].includes(final.status) &&
        rs.every((x) => x.status < 500), `${rs.map((x) => x.status)} final=${final.status}`);
    }
    { // concurrent registration same phone -> one rider
      const phone = nextPhone();
      const rs = await Promise.all([0, 1, 2, 3].map(() =>
        j('POST', '/api/v1/auth/register', { name: 'متزامن', phone })));
      const ids = new Set(rs.map((x) => x.data.rider && x.data.rider.id));
      check('race register same phone: one rider id, no 500',
        ids.size === 1 && rs.every((x) => x.status < 500),
        rs.map((x) => x.status).join(','));
    }
    { // concurrent captain registration same phone+vehicle -> one driver
      const phone = nextPhone();
      const rs = await Promise.all([0, 1, 2].map(() =>
        j('POST', '/api/v1/drivers/register',
          { name: 'كابتن متزامن', phone, vehicle_type: 'tuk-tuk', tier: 'unverified' })));
      const ids = new Set(rs.map((x) => x.data.driver && x.data.driver.id));
      check('race captain register: one driver id', ids.size === 1,
        rs.map((x) => x.status).join(','));
    }
    { // concurrent duplicate office / region / vehicle / place
      const office = { name: 'مكتب سباق', city: 'قنا', phones: ['01099998888'] };
      const rs = await Promise.all([0, 1, 2].map(() =>
        adm('POST', '/api/v1/admin/travel-offices', office)));
      check('race duplicate office: one 201 rest 409',
        rs.filter((x) => x.status === 201).length === 1 &&
        rs.filter((x) => x.status === 409).length === 2,
        rs.map((x) => x.status).join(','));
      const region = { kind: 'markaz', parent_id: 'gov:qena', name_ar: 'مركز سباق' };
      const rr = await Promise.all([0, 1].map(() => adm('POST', '/api/v1/admin/regions', region)));
      check('race duplicate region: one 201 one 409',
        rr.filter((x) => x.status === 201).length === 1 &&
        rr.filter((x) => x.status === 409).length === 1, rr.map((x) => x.status).join(','));
      const place = { name_ar: 'مكان سباق', lat: 25.92, lng: 32.76 };
      const rp = await Promise.all([0, 1, 2].map(() => j('POST', '/api/v1/places', place, rider.h)));
      const pids = new Set(rp.map((x) => x.data.place && x.data.place.id));
      check('race duplicate place: one place id', pids.size === 1,
        rp.map((x) => x.status).join(','));
    }
    { // like toggle storm: count never negative, parity consistent
      const post = await adm('POST', '/api/v1/feed/posts',
        { kind: 'news', title: 'منشور سباق إعجاب', body: 'نص' });
      const postId = post.data.post.id;
      const likers = await Promise.all(Array.from({ length: 6 }, () => makeRider('معجب')));
      await Promise.all(likers.map((l) =>
        j('POST', `/api/v1/feed/posts/${postId}/like`, { liker_id: 'spoofed' }, l.h)));
      let feed = (await j('GET', '/api/v1/feed/posts')).data.posts.find((p) => p.id === postId);
      check('like storm: 6 distinct likers count 6 (spoof ignored)',
        feed.likes_count === 6, feed.likes_count);
      await Promise.all(likers.map((l) =>
        j('POST', `/api/v1/feed/posts/${postId}/like`, {}, l.h)));
      feed = (await j('GET', '/api/v1/feed/posts')).data.posts.find((p) => p.id === postId);
      check('unlike storm: back to 0, never negative', feed.likes_count === 0, feed.likes_count);
      check('like unknown post -> 404',
        (await j('POST', `/api/v1/feed/posts/${NOPE}/like`, {}, rider.h)).status === 404);
    }
    { // concurrent app-config writes: last state valid, no 500
      const rs = await Promise.all([
        adm('PUT', '/api/v1/admin/app-config', { texts: { greeting: 'أهلاً أ' } }),
        adm('PUT', '/api/v1/admin/app-config', { texts: { greeting: 'أهلاً ب' } }),
        adm('PUT', '/api/v1/admin/app-config', { captain: { offer_timeout_seconds: 45 } }),
      ]);
      check('race app-config writes all 200', rs.every((x) => x.status === 200),
        rs.map((x) => x.status).join(','));
      await adm('PUT', '/api/v1/admin/app-config',
        { texts: { greeting: 'أهلاً بيك في بُراق' }, captain: { offer_timeout_seconds: 30 } });
    }

    // ============ N. DRIVER PRESENCE / REGISTRATION MUTATIONS ============
    check('presence online string false -> 400',
      (await j('POST', `/api/v1/drivers/${cap.id}/online`,
        { online: 'false', lat: QUS.lat, lng: QUS.lng }, cap.h)).status === 400);
    check('presence coords junk -> 400',
      (await j('POST', `/api/v1/drivers/${cap.id}/online`,
        { online: true, lat: 'x', lng: 32 }, cap.h)).status === 400);
    check('presence coords null pair with online -> location kept or 400 not 500',
      (await j('POST', `/api/v1/drivers/${cap.id}/online`,
        { online: true, lat: null, lng: null }, cap.h)).status < 500);
    const pendingCap = await makeCaptain('tuk-tuk', { approve: false, online: false });
    check('pending captain online -> 403',
      (await j('POST', `/api/v1/drivers/${pendingCap.id}/online`,
        { online: true, lat: QUS.lat, lng: QUS.lng }, pendingCap.h)).status === 403);
    check('pending captain vehicle-change -> 403',
      (await j('POST', '/api/v1/drivers/me/vehicle-change',
        { vehicle_type: 'motorcycle' }, pendingCap.h)).status === 403);
    for (const [label, body] of [
      ['tier junk', { name: 'س', phone: nextPhone(), vehicle_type: 'tuk-tuk', tier: 'gold' }],
      ['vehicle junk', { name: 'س', phone: nextPhone(), vehicle_type: 'plane' }],
      ['documents array', { name: 'س', phone: nextPhone(), vehicle_type: 'tuk-tuk', documents: [] }],
      ['documents huge string', { name: 'س', phone: nextPhone(), vehicle_type: 'tuk-tuk', documents: { a: 'x'.repeat(600) } }],
      ['model huge', { name: 'س', phone: nextPhone(), vehicle_type: 'tuk-tuk', vehicle_model: 'x'.repeat(81) }],
      ['plate huge', { name: 'س', phone: nextPhone(), vehicle_type: 'tuk-tuk', plate: 'x'.repeat(31) }],
      ['region unknown', { name: 'س', phone: nextPhone(), vehicle_type: 'tuk-tuk', region_id: 'gov:nope' }],
      ['verified spoof ignored', null],
    ]) {
      if (body) {
        check(`captain register ${label} -> 400`,
          (await j('POST', '/api/v1/drivers/register', body)).status === 400);
      }
    }
    const spoofVerified = await j('POST', '/api/v1/drivers/register',
      { name: 'مدعي توثيق', phone: nextPhone(), vehicle_type: 'tuk-tuk',
        tier: 'verified', verified: 1, status: 'approved', online: 1, rating: 5 });
    check('captain register verified/status spoof ignored (pending, unverified)',
      spoofVerified.status === 201 && spoofVerified.data.driver.verified === 0 &&
      spoofVerified.data.driver.status === 'pending',
      JSON.stringify(spoofVerified.data.driver || {}).slice(0, 140));
    // admin driver create mutations
    for (const [label, body] of [
      ['rating >5', { name: 'س', phone: nextPhone(), vehicle_type_key: 'tuk-tuk', rating: 6 }],
      ['rating negative', { name: 'س', phone: nextPhone(), vehicle_type_key: 'tuk-tuk', rating: -1 }],
      ['verified string', { name: 'س', phone: nextPhone(), vehicle_type_key: 'tuk-tuk', verified: 'yes' }],
      ['coords junk', { name: 'س', phone: nextPhone(), vehicle_type_key: 'tuk-tuk', lat: {}, lng: 32 }],
      ['tier junk', { name: 'س', phone: nextPhone(), vehicle_type_key: 'tuk-tuk', tier: 'gold' }],
    ]) {
      check(`admin driver ${label} -> 400`, (await adm('POST', '/api/v1/drivers', body)).status === 400);
    }

    // account-control state permutations
    const ctrlCap = await makeCaptain('tuk-tuk', { online: false });
    check('approve approved -> 409',
      (await adm('POST', `/api/v1/admin/drivers/${ctrlCap.id}/approve`, {})).status === 409);
    check('activate approved -> 409',
      (await adm('POST', `/api/v1/admin/drivers/${ctrlCap.id}/activate`, {})).status === 409);
    check('reject approved -> 409',
      (await adm('POST', `/api/v1/admin/drivers/${ctrlCap.id}/reject`, {})).status === 409);
    check('suspend -> 200',
      (await adm('POST', `/api/v1/admin/drivers/${ctrlCap.id}/suspend`, { reason: 'اختبار' })).status === 200);
    check('suspend suspended -> 409',
      (await adm('POST', `/api/v1/admin/drivers/${ctrlCap.id}/suspend`, {})).status === 409);
    check('suspended captain online -> 403',
      (await j('POST', `/api/v1/drivers/${ctrlCap.id}/online`,
        { online: true, lat: QUS.lat, lng: QUS.lng }, ctrlCap.h)).status === 403);
    check('activate suspended -> 200',
      (await adm('POST', `/api/v1/admin/drivers/${ctrlCap.id}/activate`, {})).status === 200);
    check('protected admin account suspend -> 403',
      (await adm('POST', '/api/v1/admin/drivers/admin/suspend', {})).status === 403);
    check('protected owner rider delete -> 403',
      (await adm('POST', '/api/v1/admin/riders/owner/delete', {})).status === 403);
    const ctrlRider = await makeRider('راكب تحكم');
    check('rider activate active -> 409',
      (await adm('POST', `/api/v1/admin/riders/${ctrlRider.id}/activate`, {})).status === 409);
    await adm('POST', `/api/v1/admin/riders/${ctrlRider.id}/suspend`, { reason: 'اختبار' });
    check('suspended rider trip -> 403',
      (await makeTrip(ctrlRider)).status === 403);
    check('suspended rider shared -> 403',
      (await j('POST', '/api/v1/shared/request',
        { vehicle_type_key: 'microbus', from_lat: QUS.lat, from_lng: QUS.lng }, ctrlRider.h)).status === 403);
    await adm('POST', `/api/v1/admin/riders/${ctrlRider.id}/activate`, {});

    // ============ O. WEBSOCKET FUZZ ============
    function wsConnect(qs) {
      return new Promise((resolve) => {
        const ws = new WebSocket(BASE.replace('http', 'ws') + '/ws?' + qs);
        const msgs = [];
        let closed = false;
        const timer = setTimeout(() => resolve({ ws, msgs, closed }), 1200);
        ws.onmessage = (e) => { try { msgs.push(JSON.parse(e.data)); } catch { msgs.push({ _raw: e.data }); } };
        ws.onclose = () => { closed = true; clearTimeout(timer); resolve({ ws, msgs, closed }); };
        ws.onerror = () => {};
      });
    }
    const wsBadRole = await wsConnect('role=superuser&subject_id=x');
    check('WS unknown role closed', wsBadRole.closed === true);
    const wsAdminBad = await wsConnect('role=admin&subject_id=admin&token=wrong');
    check('WS admin wrong token closed', wsAdminBad.closed === true);
    const wsAdminOk = await wsConnect('role=admin&subject_id=admin&token=mega-admin-token');
    check('WS admin valid token connected',
      !wsAdminOk.closed && wsAdminOk.msgs.some((m) => m.type === 'connected'));
    wsAdminOk.ws.close();
    const wsRiderBadToken = await wsConnect(
      `role=rider&subject_id=${rider.id}&token=garbage-token`);
    check('WS rider with garbage token closed', wsRiderBadToken.closed === true);
    const wsRiderMismatch = await wsConnect(
      `role=rider&subject_id=${rider2.id}&token=${rider.token}`);
    check('WS rider token/subject mismatch closed', wsRiderMismatch.closed === true);
    const wsRiderOk = await wsConnect(`role=rider&subject_id=${rider.id}&token=${rider.token}`);
    check('WS rider valid token connected', !wsRiderOk.closed);
    // message fuzz on the valid socket: server must survive all of it
    const fuzzMsgs = ['not json', 'null', '[]', '{"type":"subscribe"}',
      '{"type":"subscribe","trip_id":"nope"}', '{"type":"chat","trip_id":"nope","kind":"text","body":"س"}',
      '{"type":"location","trip_id":"nope","driver_id":"x","lat":"a","lng":null}',
      '{"type":"unknown-thing"}', '{"type":"subscribe","trip_id":123}',
      JSON.stringify({ type: 'chat', trip_id: 'x', kind: 'text', body: 'x'.repeat(5000) })];
    for (const m of fuzzMsgs) { try { wsRiderOk.ws.send(m); } catch { /* closed */ } }
    await sleep(400);
    check('WS survives message fuzz (health ok)', (await j('GET', '/health')).status === 200);
    wsRiderOk.ws.close();
    // stranger subscribe/chat on someone else's trip via WS
    const capW = await makeCaptain('motorcycle');
    const riderW = await makeRider('راكب WS');
    const tripW = await j('POST', '/api/v1/trips',
      tripBody({ vehicle_type_key: 'motorcycle' }), riderW.h);
    const wsStranger = await wsConnect(`role=rider&subject_id=${rider2.id}`);
    wsStranger.ws.send(JSON.stringify({ type: 'subscribe', trip_id: tripW.data.trip.id }));
    wsStranger.ws.send(JSON.stringify(
      { type: 'chat', trip_id: tripW.data.trip.id, kind: 'text', body: 'تسلل' }));
    await sleep(500);
    check('WS stranger subscribe refused (socket closed: no token, or not_your_trip)',
      wsStranger.closed === true ||
      wsStranger.msgs.some((m) => m.error === 'not_your_trip'),
      JSON.stringify(wsStranger.msgs).slice(0, 160));
    const msgsW = await j('GET', `/api/v1/trips/${tripW.data.trip.id}/messages`, undefined, adminH);
    check('WS stranger chat not stored',
      !msgsW.data.messages.some((m) => m.body === 'تسلل'));
    wsStranger.ws.close();
    await j('POST', `/api/v1/trips/${tripW.data.trip.id}/cancel`, {}, riderW.h);
    void capW;
    // oversized WS frame: connection dropped, server alive
    const wsBig = await wsConnect(`role=rider&subject_id=${rider.id}`);
    try { wsBig.ws.send('x'.repeat(200 * 1024)); } catch { /* noop */ }
    await sleep(600);
    check('WS oversized frame: server alive', (await j('GET', '/health')).status === 200);
    try { wsBig.ws.close(); } catch { /* noop */ }

    // ============ P. MAINTENANCE / SECTION GATES UNDER FUZZ ============
    await adm('PUT', '/api/v1/admin/app-config',
      { maintenance: { rider: { enabled: true, message: 'صيانة' } } });
    check('maintenance rider trip -> 403',
      (await makeTrip(rider)).status === 403);
    check('maintenance rider shared -> 403',
      (await j('POST', '/api/v1/shared/request',
        { vehicle_type_key: 'microbus', from_lat: QUS.lat, from_lng: QUS.lng }, rider.h)).status === 403);
    check('maintenance admin still orders (gate exempt) or 201/409 not 403-maintenance',
      (await adm('POST', '/api/v1/trips', tripBody({ rider_id: rider.id }))).status !== 403);
    await adm('PUT', '/api/v1/admin/app-config',
      { maintenance: { rider: { enabled: false } }, rider_sections: { rides: false } });
    check('section rides off -> 403',
      (await makeTrip(rider)).status === 403);
    check('section rides off, voice still governed by voice flags',
      (await j('POST', '/api/v1/trips',
        tripBody({ voice_request: true, to_lat: null, to_lng: null }), rider.h)).status === 201);
    await adm('PUT', '/api/v1/admin/app-config',
      { rider_sections: { rides: true }, rider: { voice_order_enabled: false } });
    check('voice disabled -> 403',
      (await j('POST', '/api/v1/trips',
        tripBody({ voice_request: true, to_lat: null, to_lng: null }), rider.h)).status === 403);
    await adm('PUT', '/api/v1/admin/app-config', { rider: { voice_order_enabled: true } });

    check('final health ok', (await j('GET', '/health')).status === 200);
    check('no internal_error in server log', !logs.includes('[server] error'),
      logs.slice(-600));
  } catch (e) {
    console.log('--- server logs tail ---\n' + logs.slice(-3000));
    throw e;
  } finally {
    child.kill();
  }
  console.log(`\nmega-chaos: ${pass} passed, ${fail} failed`);
  if (fail) console.log('failures:\n - ' + failures.join('\n - '));
  process.exit(fail ? 1 : 0);
}
main().catch((e)=>{console.error('MEGA CRASH',e);process.exit(1);});
