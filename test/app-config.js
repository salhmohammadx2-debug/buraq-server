// App-config backend (admin remote controls): defaults, public read under
// REQUIRE_AUTH=true, admin-only partial-merge PUT with per-field validation,
// audit log, WS broadcast, and server-side enforcement (rider/captain
// maintenance, voice order, section toggles, verified-only dispatch,
// offer timeout). Run via: npm test
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';

const PORT = 34576;
let pass = 0, fail = 0;
function check(name, ok, extra = '') {
  if (ok) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const adminH = { Authorization: 'Bearer app-config-test-admin' };
const bearer = (t) => ({ Authorization: `Bearer ${t}` });
const QUS = { lat: 25.9157, lng: 32.7630 };

async function boot(dbPath) {
  const env = { ...process.env, PORT: String(PORT), DB_PATH: dbPath,
    REQUIRE_AUTH: 'true', ALLOW_DEV_OTP: 'true', REQUIRE_PASSWORD: 'false',
    ADMIN_TOKEN: 'app-config-test-admin' };
  delete env.OFFER_TIMEOUT_MS;
  const child = spawn('node', ['src/server.js'],
    { env, cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  const base = `http://127.0.0.1:${PORT}`;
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

async function main() {
  console.log('Buraq app-config test');
  const tmp = mkdtempSync(join(tmpdir(), 'buraq-app-config-'));
  const dbPath = join(tmp, 'test.db');
  let { child, base } = await boot(dbPath);
  let j = client(base);
  try {
    // ---- defaults + public read (no token, REQUIRE_AUTH=true) ----
    const pub = await j('GET', '/api/v1/app-config');
    const cfg = pub.data.config || {};
    check('public GET app-config without token', pub.status === 200, JSON.stringify(pub.data).slice(0, 200));
    check('defaults: all rider sections on',
      ['rides', 'shipping', 'orders', 'shared', 'travel', 'metro',
        'voice_order', 'chat', 'favorites'].every((k) => cfg.rider_sections?.[k] === true));
    check('defaults: captain sections on',
      cfg.captain_sections?.chat === true &&
      cfg.captain_sections?.vehicle_change === true &&
      cfg.captain_sections?.earnings === true);
    check('defaults: announcement + maintenance off',
      cfg.announcement?.rider?.enabled === false &&
      cfg.announcement?.captain?.enabled === false &&
      cfg.maintenance?.rider?.enabled === false &&
      cfg.maintenance?.captain?.enabled === false &&
      typeof cfg.maintenance?.rider?.message === 'string' &&
      cfg.maintenance.rider.message.length > 0);
    check('defaults: support empty (nothing invented)',
      cfg.support?.whatsapp_number === '201103036912' && JSON.stringify(cfg.support?.whatsapp_numbers) === JSON.stringify(['201103036912','201275919311']) && cfg.support?.website_url === '');
    check('defaults: texts present, cash notice',
      !!cfg.texts?.greeting && !!cfg.texts?.about_short &&
      cfg.texts?.cash_notice === 'الدفع كاش فقط');
    check('defaults: min_version empty + update message',
      cfg.min_version?.rider === '' && cfg.min_version?.captain === '' &&
      !!cfg.min_version?.update_message);
    check('defaults: captain timeout 30, subscription null, verified-only off',
      cfg.captain?.offer_timeout_seconds === 30 &&
      cfg.captain?.subscription_amount_egp === null &&
      cfg.captain?.verified_only_dispatch === false);
    check('defaults: voice order on, updated_at null',
      cfg.rider?.voice_order_enabled === true && pub.data.updated_at === null);
    check('defaults: ui rider features all on',
      ['quick_chips', 'fare_estimate', 'free_trip_toggle', 'discount_code',
        'scheduled', 'sos', 'rating', 'search_mic']
        .every((k) => cfg.ui?.rider?.[k] === true) &&
      Object.keys(cfg.ui?.rider || {}).length === 8);
    check('defaults: ui captain features all on',
      ['weekly_report', 'peak_alerts', 'battery_saver', 'mode_rides',
        'mode_orders', 'mode_shipping', 'mode_shared']
        .every((k) => cfg.ui?.captain?.[k] === true) &&
      Object.keys(cfg.ui?.captain || {}).length === 7);
    check('defaults: ui theme red/gold, font_scale 1',
      cfg.ui?.theme?.accent_color === '#d8232a' &&
      cfg.ui?.theme?.gold_color === '#c9a227' &&
      cfg.ui?.theme?.font_scale === 1);

    // ---- auth ----
    const riderReg = await j('POST', '/api/v1/auth/register',
      { name: 'راكب', phone: '01012345678' });
    const riderH = bearer(riderReg.data.token);
    const riderId = riderReg.data.rider.id;
    const adminNoTok = await j('GET', '/api/v1/admin/app-config');
    check('admin GET without token refused', adminNoTok.status === 401);
    const adminRiderTok = await j('GET', '/api/v1/admin/app-config', undefined, riderH);
    check('admin GET with rider token is admin_only',
      adminRiderTok.status === 403 && adminRiderTok.data.error === 'admin_only');
    const putNoTok = await j('PUT', '/api/v1/admin/app-config', { texts: { greeting: 'x' } });
    check('admin PUT without token refused', putNoTok.status === 401);
    const putRiderTok = await j('PUT', '/api/v1/admin/app-config',
      { texts: { greeting: 'x' } }, riderH);
    check('admin PUT with rider token is admin_only',
      putRiderTok.status === 403 && putRiderTok.data.error === 'admin_only');
    const adminOk = await j('GET', '/api/v1/admin/app-config', undefined, adminH);
    check('admin GET with admin token', adminOk.status === 200 && !!adminOk.data.config);
    const auditNoTok = await j('GET', '/api/v1/admin/audit');
    check('audit without token refused', auditNoTok.status === 401);
    const audit0 = await j('GET', '/api/v1/admin/audit', undefined, adminH);
    check('audit starts empty', audit0.status === 200 && audit0.data.audit.length === 0);

    // ---- validation rejects (nothing stored, no audit row) ----
    const rejects = [
      ['empty body', {}, 'empty_update'],
      ['unknown top key', { hack: { code: 'x' } }, 'unknown_config_key'],
      ['unknown nested key', { rider_sections: { wallet: true } }, 'unknown_config_key'],
      ['bool as string', { rider_sections: { rides: 'yes' } }, 'invalid_boolean'],
      ['section not object', { rider_sections: true }, 'invalid_section'],
      ['announcement enabled without text',
        { announcement: { rider: { enabled: true } } }, 'announcement_text_required'],
      ['bad whatsapp', { support: { whatsapp_number: '123' } }, 'invalid_whatsapp_number'],
      ['landline whatsapp', { support: { whatsapp_number: '0961234567' } }, 'invalid_whatsapp_number'],
      ['http website', { support: { website_url: 'http://example.com' } }, 'invalid_website_url'],
      ['website not url', { support: { website_url: 'example' } }, 'invalid_website_url'],
      ['bad min_version', { min_version: { rider: 'latest' } }, 'invalid_version'],
      ['timeout too small', { captain: { offer_timeout_seconds: 9 } }, 'invalid_offer_timeout_seconds'],
      ['timeout too big', { captain: { offer_timeout_seconds: 121 } }, 'invalid_offer_timeout_seconds'],
      ['timeout fractional', { captain: { offer_timeout_seconds: 10.5 } }, 'invalid_offer_timeout_seconds'],
      ['subscription negative', { captain: { subscription_amount_egp: -5 } }, 'invalid_subscription_amount_egp'],
      ['text too long', { texts: { greeting: 'x'.repeat(201) } }, 'text_too_long'],
      ['unknown ui key', { ui: { rider: { wallet: true } } }, 'unknown_config_key'],
      ['unknown ui section', { ui: { admin: { sos: true } } }, 'unknown_config_key'],
      ['unknown ui theme key', { ui: { theme: { bg_color: '#000000' } } }, 'unknown_config_key'],
      ['ui bool as string', { ui: { captain: { peak_alerts: 'yes' } } }, 'invalid_boolean'],
      ['ui color name', { ui: { theme: { accent_color: 'red' } } }, 'invalid_color'],
      ['ui color shorthand', { ui: { theme: { accent_color: '#f00' } } }, 'invalid_color'],
      ['ui color alpha', { ui: { theme: { gold_color: '#c9a227ff' } } }, 'invalid_color'],
      ['ui color no hash', { ui: { theme: { gold_color: 'c9a227' } } }, 'invalid_color'],
      ['ui color bad hex', { ui: { theme: { accent_color: '#gggggg' } } }, 'invalid_color'],
      ['ui font_scale too small', { ui: { theme: { font_scale: 0.84 } } }, 'invalid_font_scale'],
      ['ui font_scale too big', { ui: { theme: { font_scale: 1.31 } } }, 'invalid_font_scale'],
      ['ui font_scale not number', { ui: { theme: { font_scale: 'big' } } }, 'invalid_font_scale'],
    ];
    for (const [name, body, error] of rejects) {
      const r = await j('PUT', '/api/v1/admin/app-config', body, adminH);
      check(`validation rejects: ${name}`,
        r.status === 400 && r.data.error === error, JSON.stringify(r.data));
    }
    const afterRejects = await j('GET', '/api/v1/app-config');
    check('rejected PUTs stored nothing',
      afterRejects.data.updated_at === null &&
      afterRejects.data.config.texts.greeting === cfg.texts.greeting);
    const auditAfterRejects = await j('GET', '/api/v1/admin/audit', undefined, adminH);
    check('rejected PUTs wrote no audit rows', auditAfterRejects.data.audit.length === 0);

    // ---- WS listener + partial merge PUT ----
    const events = [];
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?role=rider&subject_id=${riderId}&token=${riderReg.data.token}`);
    ws.on('message', (raw) => { try { events.push(JSON.parse(raw.toString())); } catch { /* ignore */ } });
    await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
    await sleep(150);

    const put1 = await j('PUT', '/api/v1/admin/app-config', {
      announcement: { rider: { enabled: true, text: 'أهلاً بيكم في بُراق' } },
      support: { whatsapp_number: '٠١٠١٢٣٤٥٦٧٨', website_url: 'https://example.com/buraq' },
    }, adminH);
    check('partial PUT ok + updated keys',
      put1.status === 200 && put1.data.updated.includes('announcement') &&
      put1.data.updated.includes('support') && !!put1.data.updated_at,
      JSON.stringify(put1.data).slice(0, 300));
    check('whatsapp normalised to intl digits',
      put1.data.config.support.whatsapp_number === '201012345678');
    check('partial merge keeps other defaults',
      put1.data.config.rider_sections.rides === true &&
      put1.data.config.announcement.captain.enabled === false &&
      put1.data.config.captain.offer_timeout_seconds === 30 &&
      put1.data.config.texts.cash_notice === 'الدفع كاش فقط');
    const put2 = await j('PUT', '/api/v1/admin/app-config',
      { texts: { greeting: 'أهلاً بيك يا بطل' } }, adminH);
    check('second partial PUT keeps first PUT values',
      put2.data.config.announcement.rider.text === 'أهلاً بيكم في بُراق' &&
      put2.data.config.support.whatsapp_number === '201012345678' &&
      put2.data.config.texts.greeting === 'أهلاً بيك يا بطل');
    await sleep(300);
    const cfgEvents = events.filter((e) => e.type === 'app_config_updated');
    check('WS app_config_updated broadcast to all sockets with config',
      cfgEvents.length >= 2 &&
      cfgEvents[cfgEvents.length - 1].config.texts.greeting === 'أهلاً بيك يا بطل' &&
      !!cfgEvents[cfgEvents.length - 1].updated_at,
      JSON.stringify(events.map((e) => e.type)));

    // ---- audit rows ----
    const audit = await j('GET', '/api/v1/admin/audit', undefined, adminH);
    check('audit rows written, newest first',
      audit.data.audit.length === 2 &&
      audit.data.audit[0].who === 'admin' &&
      audit.data.audit[0].action === 'app_config.update' &&
      !!audit.data.audit[0].ts &&
      audit.data.audit[0].payload.keys.includes('texts') &&
      audit.data.audit[0].payload.changes['texts.greeting'].to === 'أهلاً بيك يا بطل' &&
      audit.data.audit[1].payload.changes['support.whatsapp_number'].to === '201012345678',
      JSON.stringify(audit.data.audit).slice(0, 400));
    const auditLimit = await j('GET', '/api/v1/admin/audit?limit=1', undefined, adminH);
    check('audit limit respected', auditLimit.data.audit.length === 1);

    // ---- captains: unverified nearer, verified farther ----
    async function makeCaptain(phone, name) {
      const reg = await j('POST', '/api/v1/drivers/register',
        { name, phone, vehicle_type: 'motorcycle', tier: 'unverified' });
      const id = reg.data.driver.id;
      await j('POST', `/api/v1/admin/drivers/${id}/approve`, {}, adminH);
      return { id, h: bearer(reg.data.token) };
    }
    const capU = await makeCaptain('01000000011', 'كابتن غير موثق');
    const capV = await makeCaptain('01000000012', 'كابتن موثق');
    await j('POST', `/api/v1/admin/drivers/${capV.id}/verify`, {}, adminH);
    const onU = await j('POST', `/api/v1/drivers/${capU.id}/online`,
      { online: true, ...QUS }, capU.h);
    const onV = await j('POST', `/api/v1/drivers/${capV.id}/online`,
      { online: true, lat: 25.9200, lng: 32.7700 }, capV.h);
    check('both captains online', onU.data.driver.online === 1 && onV.data.driver.online === 1);

    const tripBody = { rider_id: riderId, kind: 'ride', vehicle_type_key: 'motorcycle',
      from_name: 'قوص', from_lat: QUS.lat, from_lng: QUS.lng,
      to_name: 'المحطة', to_lat: 25.9154, to_lng: 32.7584, distance_km: 2 };
    async function cancelTrip(id) {
      return j('POST', `/api/v1/trips/${id}/cancel`, {}, riderH);
    }

    // Default dispatch: nearest (unverified) + ~30s offer window.
    const t1 = await j('POST', '/api/v1/trips', tripBody, riderH);
    const t1Window = (new Date(t1.data.trip.offer_expires_at) -
      new Date(t1.data.trip.offered_at)) / 1000;
    check('default dispatch offers nearest captain, 30s window',
      t1.status === 201 && t1.data.trip.current_offer_driver_id === capU.id &&
      t1Window >= 29 && t1Window <= 31 && t1.data.offer.offer_timeout_seconds === 30,
      JSON.stringify(t1.data).slice(0, 300));
    await cancelTrip(t1.data.trip.id);

    // Verified-only + offer timeout 10s actually used by dispatch.
    await j('PUT', '/api/v1/admin/app-config',
      { captain: { verified_only_dispatch: true, offer_timeout_seconds: 10 } }, adminH);
    const t2 = await j('POST', '/api/v1/trips', tripBody, riderH);
    const t2Window = (new Date(t2.data.trip.offer_expires_at) -
      new Date(t2.data.trip.offered_at)) / 1000;
    check('verified-only dispatch skips nearer unverified captain',
      t2.data.trip.current_offer_driver_id === capV.id, JSON.stringify(t2.data.trip));
    check('offer timeout config respected (10s window)',
      t2Window >= 9 && t2Window <= 11 && t2.data.offer.offer_timeout_seconds === 10,
      `window=${t2Window}`);
    await cancelTrip(t2.data.trip.id);
    const availVerified = await j('GET',
      `/api/v1/availability?lat=${QUS.lat}&lng=${QUS.lng}`);
    check('availability counts verified only when verified-only on',
      availVerified.data.availability.find((a) => a.vehicle_type_key === 'motorcycle')
        .online_count === 1);
    await j('PUT', '/api/v1/admin/app-config',
      { captain: { verified_only_dispatch: false, offer_timeout_seconds: 30 } }, adminH);

    // ---- voice order enforcement (both flags) ----
    await j('PUT', '/api/v1/admin/app-config',
      { rider: { voice_order_enabled: false } }, adminH);
    const voiceOff = await j('POST', '/api/v1/trips',
      { ...tripBody, voice_request: true }, riderH);
    check('voice trip blocked when voice_order_enabled off',
      voiceOff.status === 403 && voiceOff.data.error === 'voice_order_disabled');
    await j('PUT', '/api/v1/admin/app-config',
      { rider: { voice_order_enabled: true },
        rider_sections: { voice_order: false } }, adminH);
    const voiceSectionOff = await j('POST', '/api/v1/trips',
      { ...tripBody, voice_request: true }, riderH);
    check('voice trip blocked when voice_order section off',
      voiceSectionOff.status === 403 && voiceSectionOff.data.error === 'voice_order_disabled');
    await j('PUT', '/api/v1/admin/app-config',
      { rider_sections: { voice_order: true } }, adminH);
    const voiceOn = await j('POST', '/api/v1/trips',
      { ...tripBody, voice_request: true }, riderH);
    check('voice trip works again when re-enabled (auto-accept)',
      voiceOn.status === 201 && voiceOn.data.trip.status === 'accepted');
    await cancelTrip(voiceOn.data.trip.id);

    // ---- section toggle enforcement ----
    await j('PUT', '/api/v1/admin/app-config',
      { rider_sections: { orders: false } }, adminH);
    const orderOff = await j('POST', '/api/v1/trips',
      { ...tripBody, kind: 'order' }, riderH);
    check('order trip blocked when orders section off',
      orderOff.status === 403 && orderOff.data.error === 'section_disabled' &&
      orderOff.data.section === 'orders', JSON.stringify(orderOff.data).slice(0, 300));
    await j('PUT', '/api/v1/admin/app-config',
      { rider_sections: { orders: true }, captain_sections: { vehicle_change: false } },
      adminH);
    const vcOff = await j('POST', '/api/v1/drivers/me/vehicle-change',
      { vehicle_type: 'tuk-tuk', tier: 'unverified' }, capU.h);
    check('vehicle-change blocked when captain section off',
      vcOff.status === 403 && vcOff.data.error === 'section_disabled',
      JSON.stringify(vcOff.data).slice(0, 300));
    await j('PUT', '/api/v1/admin/app-config',
      { captain_sections: { vehicle_change: true } }, adminH);

    // Chat toggle enforcement (admin exempt, role spoofing does not bypass).
    const chatTrip = await j('POST', '/api/v1/trips', tripBody, riderH);
    await j('PUT', '/api/v1/admin/app-config',
      { rider_sections: { chat: false } }, adminH);
    const chatOff = await j('POST', `/api/v1/trips/${chatTrip.data.trip.id}/messages`,
      { kind: 'text', body: 'سلام', sender_role: 'admin' }, riderH);
    check('rider chat blocked when chat section off (no role spoof)',
      chatOff.status === 403 && chatOff.data.error === 'chat_disabled');
    const adminChat = await j('POST', `/api/v1/trips/${chatTrip.data.trip.id}/messages`,
      { kind: 'text', body: 'من الإدارة' }, adminH);
    check('admin chat unaffected by chat toggle', adminChat.status === 201);
    await j('PUT', '/api/v1/admin/app-config',
      { rider_sections: { chat: true } }, adminH);
    const chatOn = await j('POST', `/api/v1/trips/${chatTrip.data.trip.id}/messages`,
      { kind: 'text', body: 'سلام' }, riderH);
    check('rider chat back when re-enabled', chatOn.status === 201);
    await cancelTrip(chatTrip.data.trip.id);

    // ---- rider maintenance ----
    await j('PUT', '/api/v1/admin/app-config',
      { maintenance: { rider: { enabled: true, message: 'صيانة مجدولة الليلة' } } },
      adminH);
    const maintTrip = await j('POST', '/api/v1/trips', tripBody, riderH);
    check('rider maintenance blocks trip creation with message',
      maintTrip.status === 403 && maintTrip.data.error === 'maintenance' &&
      maintTrip.data.message === 'صيانة مجدولة الليلة', JSON.stringify(maintTrip.data));
    const maintShared = await j('POST', '/api/v1/shared/request',
      { rider_id: riderId, vehicle_type_key: 'microbus',
        from_lat: QUS.lat, from_lng: QUS.lng }, riderH);
    check('rider maintenance blocks shared request',
      maintShared.status === 403 && maintShared.data.error === 'maintenance');
    const adminTrip = await j('POST', '/api/v1/trips', tripBody, adminH);
    check('admin unaffected by rider maintenance',
      adminTrip.status === 201, JSON.stringify(adminTrip.data).slice(0, 200));
    await cancelTrip(adminTrip.data.trip.id);
    const pubMaint = await j('GET', '/api/v1/app-config');
    check('public config shows rider maintenance (banner data)',
      pubMaint.data.config.maintenance.rider.enabled === true &&
      pubMaint.data.config.maintenance.rider.message === 'صيانة مجدولة الليلة');
    await j('PUT', '/api/v1/admin/app-config',
      { maintenance: { rider: { enabled: false } } }, adminH);
    const afterMaint = await j('POST', '/api/v1/trips', tripBody, riderH);
    check('trip creation back after rider maintenance off',
      afterMaint.status === 201 && afterMaint.data.trip.status === 'offered');
    // Leave this offer pending: captain maintenance must end it honestly.
    const pendingTripId = afterMaint.data.trip.id;
    const pendingDriverId = afterMaint.data.trip.current_offer_driver_id;

    // ---- captain maintenance ----
    const capMaintPut = await j('PUT', '/api/v1/admin/app-config',
      { maintenance: { captain: { enabled: true, message: 'صيانة الكابتن' } } }, adminH);
    check('captain maintenance PUT passes pending offers',
      capMaintPut.status === 200 && capMaintPut.data.maintenance_passed_offers >= 1,
      JSON.stringify(capMaintPut.data.maintenance_passed_offers));
    const passedTrip = await j('GET', `/api/v1/trips/${pendingTripId}`, undefined, riderH);
    check('pending offer ended as no_driver under captain maintenance',
      passedTrip.data.trip.status === 'no_driver' &&
      passedTrip.data.trip.offer_status === 'maintenance',
      JSON.stringify(passedTrip.data.trip));
    const availMaint = await j('GET', `/api/v1/availability?lat=${QUS.lat}&lng=${QUS.lng}`);
    check('availability honestly 0 under captain maintenance',
      availMaint.data.availability.find((a) => a.vehicle_type_key === 'motorcycle')
        .online_count === 0);
    const noOfferTrip = await j('POST', '/api/v1/trips', tripBody, riderH);
    check('no offers dispatched under captain maintenance (no_driver)',
      noOfferTrip.status === 201 && noOfferTrip.data.trip.status === 'no_driver');
    await cancelTrip(noOfferTrip.data.trip.id);
    // Go-offline allowed, go-online blocked, admin exempt.
    const capPending = pendingDriverId === capU.id ? capU : capV;
    await j('POST', `/api/v1/drivers/${capPending.id}/online`,
      { online: false }, capPending.h);
    const onlineBlocked = await j('POST', `/api/v1/drivers/${capPending.id}/online`,
      { online: true, ...QUS }, capPending.h);
    check('captain maintenance blocks go-online with message',
      onlineBlocked.status === 403 && onlineBlocked.data.error === 'maintenance' &&
      onlineBlocked.data.message === 'صيانة الكابتن', JSON.stringify(onlineBlocked.data));
    const adminOnline = await j('POST', `/api/v1/drivers/${capPending.id}/online`,
      { online: true, ...QUS }, adminH);
    check('admin unaffected by captain maintenance (presence)',
      adminOnline.status === 200 && adminOnline.data.driver.online === 1);
    await j('PUT', '/api/v1/admin/app-config',
      { maintenance: { captain: { enabled: false } } }, adminH);
    await j('POST', `/api/v1/drivers/${capPending.id}/online`,
      { online: false }, capPending.h);
    const onlineBack = await j('POST', `/api/v1/drivers/${capPending.id}/online`,
      { online: true, ...QUS }, capPending.h);
    check('captain can go online again after maintenance off',
      onlineBack.status === 200 && onlineBack.data.driver.online === 1);

    // ---- remaining fields round-trip ----
    const putFields = await j('PUT', '/api/v1/admin/app-config', {
      captain: { subscription_amount_egp: 150.5 },
      min_version: { rider: '1.2.0', captain: '1.3.1' },
      support: { whatsapp_number: '+44 20 7946 0958' },
      announcement: { captain: { enabled: true, text: 'تنبيه للكباتن' } },
    }, adminH);
    check('subscription/min_version/intl whatsapp/announcement stored',
      putFields.data.config.captain.subscription_amount_egp === 150.5 &&
      putFields.data.config.min_version.rider === '1.2.0' &&
      putFields.data.config.min_version.captain === '1.3.1' &&
      putFields.data.config.support.whatsapp_number === '442079460958' &&
      putFields.data.config.announcement.captain.text === 'تنبيه للكباتن');
    // ui section: partial update merges, untouched ui keys keep defaults.
    const putUi = await j('PUT', '/api/v1/admin/app-config', {
      ui: {
        rider: { sos: false, search_mic: false },
        captain: { mode_shipping: false },
        theme: { accent_color: '#00AA55', gold_color: '#123abc', font_scale: 1.15 },
      },
    }, adminH);
    check('ui partial PUT ok, colors normalised, scale stored',
      putUi.status === 200 && putUi.data.updated.includes('ui') &&
      putUi.data.config.ui.rider.sos === false &&
      putUi.data.config.ui.rider.search_mic === false &&
      putUi.data.config.ui.captain.mode_shipping === false &&
      putUi.data.config.ui.theme.accent_color === '#00aa55' &&
      putUi.data.config.ui.theme.gold_color === '#123abc' &&
      putUi.data.config.ui.theme.font_scale === 1.15,
      JSON.stringify(putUi.data).slice(0, 300));
    check('ui partial merge keeps other ui defaults',
      putUi.data.config.ui.rider.quick_chips === true &&
      putUi.data.config.ui.rider.rating === true &&
      putUi.data.config.ui.captain.weekly_report === true &&
      putUi.data.config.ui.captain.mode_rides === true);
    const putUiBounds = await j('PUT', '/api/v1/admin/app-config',
      { ui: { theme: { font_scale: 0.85 } } }, adminH);
    check('ui font_scale lower bound 0.85 accepted',
      putUiBounds.status === 200 &&
      putUiBounds.data.config.ui.theme.font_scale === 0.85 &&
      putUiBounds.data.config.ui.theme.accent_color === '#00aa55');
    const putUiBounds2 = await j('PUT', '/api/v1/admin/app-config',
      { ui: { theme: { font_scale: 1.3 } } }, adminH);
    check('ui font_scale upper bound 1.3 accepted',
      putUiBounds2.status === 200 &&
      putUiBounds2.data.config.ui.theme.font_scale === 1.3);
    const clearSub = await j('PUT', '/api/v1/admin/app-config',
      { captain: { subscription_amount_egp: null },
        support: { whatsapp_number: '', website_url: '' } }, adminH);
    check('subscription/support clearable to null/empty',
      clearSub.data.config.captain.subscription_amount_egp === null &&
      clearSub.data.config.support.whatsapp_number === '' &&
      clearSub.data.config.support.website_url === '');

    const auditAll = await j('GET', '/api/v1/admin/audit?limit=200', undefined, adminH);
    check('audit accumulated every successful PUT',
      auditAll.data.audit.length >= 12 &&
      auditAll.data.audit.every((a) => a.who === 'admin' &&
        a.action === 'app_config.update' && !!a.ts),
      `count=${auditAll.data.audit.length}`);
    ws.close();
  } finally {
    child.kill();
    await sleep(400);
  }

  // ---- persistence across restart (existing DB gains/keeps tables) ----
  ({ child, base } = await boot(dbPath));
  j = client(base);
  try {
    const pub = await j('GET', '/api/v1/app-config');
    check('config persists across restart',
      pub.data.config.texts.greeting === 'أهلاً بيك يا بطل' &&
      pub.data.config.min_version.rider === '1.2.0' &&
      pub.data.config.ui.rider.sos === false &&
      pub.data.config.ui.theme.accent_color === '#00aa55' &&
      pub.data.config.ui.theme.font_scale === 1.3 &&
      pub.data.config.maintenance.captain.enabled === false &&
      !!pub.data.updated_at);
    const audit = await j('GET', '/api/v1/admin/audit?limit=5', undefined, adminH);
    check('audit persists across restart', audit.data.audit.length === 5);
  } finally {
    child.kill();
    await sleep(300);
  }

  console.log(`\nResult: ${pass} passed, ${fail} failed.`);
  process.exitCode = fail ? 1 : 0;
}
main().catch((e) => { console.error('APP-CONFIG TEST CRASH', e); process.exit(1); });
