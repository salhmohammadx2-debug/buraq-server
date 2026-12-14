// Travel offices + ticket prices + pricing modes + sync events + migration.
// Fresh DB: zero offices, zero train prices, metro tiers exactly as the
// rider app documented them (9/16/23/39 stations -> 10/12/15/20 EGP).
// Old DB (pre-feature schema): boots, gains tables/columns, keeps its rows,
// vehicle types default to meter. Run via: npm test
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from 'ws';

let pass = 0, fail = 0;
function check(name, ok, extra = '') {
  if (ok) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot(port, dbPath) {
  const env = { ...process.env, PORT: String(port), DB_PATH: dbPath,
    REQUIRE_AUTH: 'true', ALLOW_DEV_OTP: 'true', REQUIRE_PASSWORD: 'false', ADMIN_TOKEN: 'travel-test-admin', METRO_PRICE_CHECK: 'off', METRO_PRICE_SOURCE_URL: 'http://127.0.0.1:9/none' };
  delete env.TICKET_PRICE_SOURCE_URL;
  const child = spawn('node', ['src/server.js'],
    { env, cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(base + '/health'); if (r.ok) return { child, base, logs: () => logs }; } catch { /* up soon */ }
    await sleep(200);
  }
  throw new Error('server did not start: ' + logs);
}
function client(base) {
  return async (method, path, body, headers = {}) => {
    const r = await fetch(base + path, { method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body) });
    let data; try { data = JSON.parse(await r.text()); } catch { data = {}; }
    return { status: r.status, data };
  };
}
const adminH = { Authorization: 'Bearer travel-test-admin' };

async function freshTests() {
  const tmp = mkdtempSync(join(tmpdir(), 'buraq-travel-test-'));
  const { child, base } = await boot(34574, join(tmp, 'fresh.db'));
  const j = client(base);
  try {
    // Public reads work without token even with REQUIRE_AUTH=true.
    const offices0 = await j('GET', '/api/v1/travel-offices');
    check('fresh: zero travel offices (never invented)',
      offices0.status === 200 && offices0.data.travel_offices.length === 0, JSON.stringify(offices0.data));
    const prices0 = await j('GET', '/api/v1/ticket-prices');
    check('fresh: metro tiers exactly rider-app values 10/12/15/20',
      prices0.status === 200 && prices0.data.metro.length === 4 &&
      prices0.data.metro.map((m) => m.price_egp).join(',') === '10,12,15,20' &&
      prices0.data.metro.map((m) => m.stations_to).join(',') === '9,16,23,39' &&
      prices0.data.metro[0].stations_from === 1 && prices0.data.metro[3].stations_from === 24,
      JSON.stringify(prices0.data.metro));
    check('fresh: zero train prices (never invented), source إدارة بُراق',
      prices0.data.trains.length === 0 && prices0.data.source === 'إدارة بُراق' &&
      !!prices0.data.updated_at);
    check('auto-update: daily check + admin approval, never auto-publish',
      prices0.data.auto_update.connected === true &&
      prices0.data.auto_update.auto_publish === false &&
      prices0.data.auto_update.mode === 'daily_check_admin_approval' &&
      prices0.data.auto_update.manual_admin_edit === true);

    // WS sync listener (rider socket, no trip subscription).
    const events = [];
    const wsReg = await j('POST', '/api/v1/auth/register', { name: 'راكب متابعة', phone: '01012345679' });
    const ws = new WebSocket(`ws://127.0.0.1:34574/ws?role=rider&subject_id=${wsReg.data.rider.id}&token=${wsReg.data.token}`);
    ws.on('message', (raw) => { try { events.push(JSON.parse(raw.toString())); } catch { /* ignore */ } });
    await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
    await sleep(150);

    // Office auth + validation.
    const noAuth = await j('POST', '/api/v1/admin/travel-offices', { name: 'مكتب', address: 'قوص' });
    check('office create without admin token rejected', noAuth.status === 401 || noAuth.status === 403,
      `status=${noAuth.status}`);
    const riderReg = await j('POST', '/api/v1/auth/register', { name: 'راكب', phone: '01012345678' });
    const riderH = { Authorization: `Bearer ${riderReg.data.token}` };
    const riderTry = await j('POST', '/api/v1/admin/travel-offices',
      { name: 'مكتب', address: 'قوص' }, riderH);
    check('office create with rider token is admin_only',
      riderTry.status === 403 && riderTry.data.error === 'admin_only', JSON.stringify(riderTry.data));
    const noName = await j('POST', '/api/v1/admin/travel-offices', { address: 'قوص' }, adminH);
    check('office name required', noName.status === 400 && noName.data.error === 'name_required');
    const noContact = await j('POST', '/api/v1/admin/travel-offices', { name: 'مكتب تجريبي' }, adminH);
    check('office needs phone or address',
      noContact.status === 400 && noContact.data.error === 'phone_or_address_required');
    const badPhone = await j('POST', '/api/v1/admin/travel-offices',
      { name: 'مكتب تجريبي', phones: ['123'] }, adminH);
    check('office invalid phone rejected', badPhone.status === 400 && badPhone.data.error === 'invalid_phone');
    const badRegion = await j('POST', '/api/v1/admin/travel-offices',
      { name: 'مكتب تجريبي', address: 'قوص', region_id: 'nowhere' }, adminH);
    check('office unknown region rejected', badRegion.status === 400 && badRegion.data.error === 'region_not_found');

    // Create with Arabic-Indic mobile + landline: normalised, deduped.
    const regions = await j('GET', '/api/v1/regions?kind=governorate');
    const qena = regions.data.regions.find((r) => r.name_ar === 'قنا');
    const created = await j('POST', '/api/v1/admin/travel-offices', {
      name: 'مكتب سفر تجريبي', city: 'قوص', region_id: qena.id,
      phones: ['٠١٠١٢٣٤٥٦٧٨', '+20 101 234 5678', '0961234567'],
      address: 'شارع المحطة، قوص', notes: 'يفتح صباحًا',
    }, adminH);
    check('office created, phones normalised + deduped',
      created.status === 201 && created.data.office.phones.join(',') === '01012345678,0961234567' &&
      created.data.office.is_active === 1, JSON.stringify(created.data));
    const officeId = created.data.office.id;
    const adminOne = await j('GET', `/api/v1/admin/travel-offices/${officeId}`, undefined, adminH);
    check('admin gets single office', adminOne.status === 200 && adminOne.data.office.id === officeId);
    const pubList = await j('GET', '/api/v1/travel-offices?city=' + encodeURIComponent('قوص'));
    check('public list filters by city', pubList.data.travel_offices.length === 1);
    const pubMiss = await j('GET', '/api/v1/travel-offices?city=' + encodeURIComponent('أسوان'));
    check('public list city miss is empty', pubMiss.data.travel_offices.length === 0);

    const patched = await j('PATCH', `/api/v1/admin/travel-offices/${officeId}`,
      { is_active: false }, adminH);
    check('office deactivated by admin', patched.status === 200 && patched.data.office.is_active === 0);
    const pubAfterOff = await j('GET', '/api/v1/travel-offices');
    check('inactive office hidden from public', pubAfterOff.data.travel_offices.length === 0);
    const adminList = await j('GET', '/api/v1/admin/travel-offices', undefined, adminH);
    check('admin list still sees inactive office', adminList.data.travel_offices.length === 1);
    const patch404 = await j('PATCH', '/api/v1/admin/travel-offices/nope', { city: 'قنا' }, adminH);
    check('office patch unknown id 404', patch404.status === 404);
    const deleted = await j('DELETE', `/api/v1/admin/travel-offices/${officeId}`, undefined, adminH);
    check('office deleted', deleted.status === 200 && deleted.data.deleted === true);
    const del404 = await j('DELETE', `/api/v1/admin/travel-offices/${officeId}`, undefined, adminH);
    check('office delete unknown id 404', del404.status === 404);

    // Ticket price edits.
    const before = (await j('GET', '/api/v1/ticket-prices')).data;
    const tier = before.metro[0];
    const editNoAuth = await j('PATCH', `/api/v1/admin/ticket-prices/metro/${tier.id}`, { price_egp: 11 });
    check('metro edit without admin rejected', editNoAuth.status === 401 || editNoAuth.status === 403);
    const badPrice = await j('PATCH', `/api/v1/admin/ticket-prices/metro/${tier.id}`,
      { price_egp: -5 }, adminH);
    check('metro negative price rejected', badPrice.status === 400 && badPrice.data.error === 'price_egp_invalid');
    const edited = await j('PATCH', `/api/v1/admin/ticket-prices/metro/${tier.id}`,
      { price_egp: 11 }, adminH);
    check('metro tier edited + updated_at moved',
      edited.status === 200 && edited.data.metro_fare.price_egp === 11 &&
      edited.data.updated_at > before.updated_at, JSON.stringify(edited.data.updated_at));
    const replaced = await j('PUT', '/api/v1/admin/ticket-prices/metro', {
      metro: before.metro.map((m) => ({ id: m.id, label: m.label,
        stations_from: m.stations_from, stations_to: m.stations_to,
        price_egp: m.price_egp, sort: m.sort })),
    }, adminH);
    check('metro tiers replace-all restores values',
      replaced.status === 200 && replaced.data.metro.map((m) => m.price_egp).join(',') === '10,12,15,20');

    const trainBad = await j('POST', '/api/v1/admin/ticket-prices/trains',
      { route_from: 'قوص', price_egp: 100 }, adminH);
    check('train price needs route_to', trainBad.status === 400 && trainBad.data.error === 'route_to_required');
    const train = await j('POST', '/api/v1/admin/ticket-prices/trains', {
      route_from: 'قوص', route_to: 'القاهرة', train_class: 'درجة ثانية مكيفة',
      price_egp: 250, notes: 'سعر تجريبي من الإدارة للاختبار',
    }, adminH);
    check('admin adds train price', train.status === 201 && train.data.train_price.price_egp === 250);
    const trainId = train.data.train_price.id;
    const trainPatch = await j('PATCH', `/api/v1/admin/ticket-prices/trains/${trainId}`,
      { price_egp: 260 }, adminH);
    check('admin edits train price', trainPatch.status === 200 && trainPatch.data.train_price.price_egp === 260);
    const trainDel = await j('DELETE', `/api/v1/admin/ticket-prices/trains/${trainId}`, undefined, adminH);
    check('admin deletes train price, back to empty',
      trainDel.status === 200 && trainDel.data.trains.length === 0);

    const refresh = await j('POST', '/api/v1/admin/ticket-prices/auto-update/refresh', {}, adminH);
    check('metro check with unreachable source: honest error, nothing published',
      refresh.status === 200 && refresh.data.metro_check.status === 'error' &&
      !!refresh.data.metro_check.error, JSON.stringify(refresh.data));

    // Pricing modes. Region = Qus pilot (default fares region).
    const fares0 = await j('GET', '/api/v1/fares?distance_km=4');
    const tuk = fares0.data.fares.find((f) => f.key === 'tuk-tuk');
    check('default pricing_mode meter, shipping types owner_quote (Saleh)',
      fares0.data.fares.every((f) =>
        f.pricing_mode === (['tricycle', 'quarter-truck'].includes(f.key)
          ? 'owner_quote' : 'meter') &&
        f.conventional_min_egp === null && f.conventional_max_egp === null));
    const meterFare = tuk.fare;
    const badMode = await j('PUT', `/api/v1/admin/vehicle-types/${tuk.id}`,
      { pricing_mode: 'whatever' }, adminH);
    check('bad pricing_mode rejected', badMode.status === 400 && badMode.data.error === 'pricing_mode_invalid');
    const badRange = await j('PUT', `/api/v1/admin/vehicle-types/${tuk.id}`,
      { pricing_mode: 'conventional', conventional_min_egp: 80, conventional_max_egp: 50 }, adminH);
    check('min>max range rejected', badRange.status === 400 && badRange.data.error === 'conventional_range_invalid');
    const setConv = await j('PUT', `/api/v1/admin/vehicle-types/${tuk.id}`,
      { pricing_mode: 'conventional', conventional_min_egp: 30, conventional_max_egp: 60 }, adminH);
    check('admin sets conventional mode + range',
      setConv.status === 200 && setConv.data.vehicle_type.pricing_mode === 'conventional' &&
      setConv.data.vehicle_type.conventional_min_egp === 30 &&
      setConv.data.vehicle_type.conventional_max_egp === 60, JSON.stringify(setConv.data));
    const quote = await j('GET', '/api/v1/fares?distance_km=4&agreed_price=100');
    const tukQuote = quote.data.fares.find((f) => f.key === 'tuk-tuk');
    check('conventional quote clamps preview to max, exposes range',
      tukQuote.pricing_mode === 'conventional' && tukQuote.fare === 60 &&
      tukQuote.quoted_price === 60 && tukQuote.requires_agreed_price === true);
    const quoteNone = await j('GET', '/api/v1/fares?distance_km=4');
    check('conventional quote without agreed price is null fare + range',
      quoteNone.data.fares.find((f) => f.key === 'tuk-tuk').fare === null);

    const tripBase = { rider_id: riderReg.data.rider.id, kind: 'ride', vehicle_type_key: 'tuk-tuk',
      from_name: 'قوص', from_lat: 25.9157, from_lng: 32.7630,
      to_name: 'المحطة', to_lat: 25.9154, to_lng: 32.7584, distance_km: 4 };
    const noAgreed = await j('POST', '/api/v1/trips', tripBase, riderH);
    check('conventional trip without agreed_price rejected',
      noAgreed.status === 400 && noAgreed.data.error === 'agreed_price_required' &&
      noAgreed.data.conventional_min_egp === 30 && noAgreed.data.conventional_max_egp === 60,
      JSON.stringify(noAgreed.data));
    const tooLow = await j('POST', '/api/v1/trips', { ...tripBase, agreed_price: 20 }, riderH);
    check('conventional agreed below min rejected (not clamped)',
      tooLow.status === 400 && tooLow.data.error === 'agreed_price_out_of_range');
    const tooHigh = await j('POST', '/api/v1/trips', { ...tripBase, agreed_price: 90 }, riderH);
    check('conventional agreed above max rejected',
      tooHigh.status === 400 && tooHigh.data.error === 'agreed_price_out_of_range');
    const convTrip = await j('POST', '/api/v1/trips', { ...tripBase, agreed_price: 45 }, riderH);
    check('conventional trip fare = agreed price, mode snapshotted',
      convTrip.status === 201 && convTrip.data.trip.fare === 45 &&
      convTrip.data.trip.agreed_price === 45 && convTrip.data.trip.pricing_mode === 'conventional',
      JSON.stringify(convTrip.data.trip));

    // Back to meter: floor enforced, higher-by-agreement allowed.
    const setMeter = await j('PUT', `/api/v1/admin/vehicle-types/${tuk.id}`,
      { pricing_mode: 'meter', conventional_min_egp: null, conventional_max_egp: null }, adminH);
    check('admin returns type to meter, bounds cleared',
      setMeter.data.vehicle_type.pricing_mode === 'meter' &&
      setMeter.data.vehicle_type.conventional_min_egp === null);
    const belowFloor = await j('POST', '/api/v1/trips',
      { ...tripBase, agreed_price: meterFare - 1 }, riderH);
    check('meter agreed below floor rejected',
      belowFloor.status === 400 && belowFloor.data.error === 'agreed_price_below_meter_floor' &&
      belowFloor.data.meter_fare === meterFare, JSON.stringify(belowFloor.data));
    const meterTrip = await j('POST', '/api/v1/trips', tripBase, riderH);
    check('meter trip fare unchanged (flag + per_km*distance)',
      meterTrip.status === 201 && meterTrip.data.trip.fare === meterFare &&
      meterTrip.data.trip.pricing_mode === 'meter');
    const aboveFloor = await j('POST', '/api/v1/trips',
      { ...tripBase, agreed_price: meterFare + 10 }, riderH);
    check('meter agreed above floor accepted',
      aboveFloor.status === 201 && aboveFloor.data.trip.fare === meterFare + 10);

    // Sync events arrived on the plain rider socket.
    await sleep(300);
    const types = events.map((e) => e.type);
    check('WS travel_offices_updated broadcast', types.includes('travel_offices_updated'), types.join(','));
    check('WS ticket_prices_updated broadcast', types.includes('ticket_prices_updated'), types.join(','));
    check('WS fares_updated broadcast', types.includes('fares_updated'), types.join(','));
    ws.close();
  } finally {
    child.kill();
    await sleep(300);
  }
}

async function migrationTests() {
  const tmp = mkdtempSync(join(tmpdir(), 'buraq-travel-mig-'));
  const dbPath = join(tmp, 'old.db');
  // Pre-feature DB: old vehicle_types/trips shapes, real rows inside.
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE regions (id TEXT PRIMARY KEY, kind TEXT NOT NULL, parent_id TEXT,
      name_ar TEXT NOT NULL, lat REAL, lng REAL, is_active INTEGER NOT NULL DEFAULT 0,
      is_pilot INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE vehicle_types (id TEXT PRIMARY KEY, region_id TEXT, key TEXT NOT NULL,
      name_ar TEXT NOT NULL, section TEXT NOT NULL, flag_fall REAL NOT NULL DEFAULT 0,
      per_km REAL NOT NULL DEFAULT 0, fare_source TEXT NOT NULL DEFAULT 'placeholder',
      active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(region_id, key));
    CREATE TABLE trips (id TEXT PRIMARY KEY, kind TEXT NOT NULL, rider_id TEXT,
      region_id TEXT, vehicle_type_key TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'requested'
        CHECK (status IN ('requested','offered','accepted','en_route','arrived','boarded','completed','cancelled','no_driver')),
      from_name TEXT DEFAULT '', from_lat REAL, from_lng REAL, to_name TEXT DEFAULT '',
      to_lat REAL, to_lng REAL, distance_km REAL, fare REAL, weight_kg REAL,
      cargo_description TEXT DEFAULT '', driver_id TEXT, offered_driver_ids TEXT NOT NULL DEFAULT '[]',
      current_offer_driver_id TEXT, offer_status TEXT DEFAULT '', offered_at TEXT,
      offer_expires_at TEXT, voice_request INTEGER NOT NULL DEFAULT 0,
      cancelled_by TEXT DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')));
  `);
  db.prepare("INSERT INTO regions (id,kind,parent_id,name_ar,lat,lng,is_active,is_pilot) VALUES ('gov:qena','governorate',NULL,'قنا',26.16,32.72,1,0)").run();
  db.prepare("INSERT INTO regions (id,kind,parent_id,name_ar,lat,lng,is_active,is_pilot) VALUES ('markaz:qena:1','markaz','gov:qena','قوص',25.915666,32.762969,1,1)").run();
  db.prepare(`INSERT INTO vehicle_types (id,region_id,key,name_ar,section,flag_fall,per_km,fare_source)
    VALUES ('vt-old','markaz:qena:1','tuk-tuk','توك توك','ride',9,11,'admin')`).run();
  db.prepare(`INSERT INTO trips (id,kind,region_id,vehicle_type_key,status,from_lat,from_lng,distance_km,fare)
    VALUES ('trip-old','ride','markaz:qena:1','tuk-tuk','completed',25.9157,32.763,3,42)`).run();
  db.close();

  const { child, base } = await boot(34575, dbPath);
  const j = client(base);
  try {
    const fares = await j('GET', '/api/v1/fares?region_id=markaz:qena:1&distance_km=3');
    const tuk = fares.data.fares.find((f) => f.key === 'tuk-tuk');
    check('migration: old vehicle type kept, defaults to meter, fare math intact',
      !!tuk && tuk.id === 'vt-old' && tuk.pricing_mode === 'meter' && tuk.fare === 42,
      JSON.stringify(tuk));
    const prices = await j('GET', '/api/v1/ticket-prices');
    check('migration: metro tiers seeded on old DB, trains empty',
      prices.data.metro.length === 4 && prices.data.trains.length === 0);
    const offices = await j('GET', '/api/v1/travel-offices');
    check('migration: offices table exists and is empty', offices.data.travel_offices.length === 0);
    const oldTrip = await j('GET', '/api/v1/trips/trip-old', undefined, adminH);
    check('migration: old trip preserved with meter snapshot default',
      oldTrip.status === 200 && oldTrip.data.trip.fare === 42 &&
      oldTrip.data.trip.pricing_mode === 'meter' && oldTrip.data.trip.agreed_price === null,
      JSON.stringify(oldTrip.data.trip));
  } finally {
    child.kill();
    await sleep(300);
  }
  // Re-boot idempotent: metro not duplicated.
  const again = await boot(34575, dbPath);
  try {
    const j2 = client(again.base);
    const prices = await j2('GET', '/api/v1/ticket-prices');
    check('migration re-boot: metro tiers not duplicated', prices.data.metro.length === 4);
  } finally {
    again.child.kill();
    await sleep(300);
  }
}

async function main() {
  console.log('Buraq travel offices / ticket prices / pricing modes test');
  await freshTests();
  await migrationTests();
  console.log(`\nResult: ${pass} passed, ${fail} failed.`);
  process.exitCode = fail ? 1 : 0;
}
main().catch((e) => { console.error('TRAVEL-PRICING TEST CRASH', e); process.exit(1); });
