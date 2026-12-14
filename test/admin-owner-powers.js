// Owner powers + admin live overview (Saleh, admin redesign):
// - owner controls helper accounts: edit / disable / delete / disconnect
//   their admin-app sessions from the server (tokens revoked + WS closed)
// - nobody controls/edits/deletes/disconnects the owner, and nobody sends
//   him a private notification (helper or owner himself)
// - owner sends a private notification to ONE helper individually; the
//   other helper never sees it
// - helpers message the owner via complaints/contact; owner replies; a
//   helper sees only his own thread
// - GET /admin/live: active trips / captains online-offline-in-trip /
//   clients ordered-online-offline with amounts, admin-scoped only
// Run: node test/admin-owner-powers.js (also part of npm test)
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';

const PORT = 34641;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-owner-powers-'));
const env = { ...process.env, PORT: String(PORT), DB_PATH: join(tmp, 'test.db'),
  REQUIRE_AUTH: 'true', ALLOW_DEV_OTP: 'true', REQUIRE_PASSWORD: 'false', ADMIN_TOKEN: 'owner-powers-admin',
  METRO_PRICE_CHECK: 'off' };
const adminH = { Authorization: 'Bearer owner-powers-admin' };
const bearer = (t) => ({ Authorization: `Bearer ${t}` });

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
let child = null, logs = '';
async function boot() {
  child = spawn('node', ['src/server.js'],
    { env, cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(BASE + '/health')).ok) return true; } catch {}
    await sleep(200);
  }
  return false;
}
async function stop() { if (child) { child.kill('SIGTERM'); await sleep(400); child = null; } }
function adminWs(token, subject) {
  return new Promise((resolve) => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${PORT}/ws?role=admin&subject_id=${encodeURIComponent(subject)}&token=${encodeURIComponent(token)}`);
    const events = [];
    ws.on('message', (m) => { try { events.push(JSON.parse(m.toString())); } catch {} });
    ws.on('open', () => resolve({ ws, events }));
    ws.on('error', () => resolve({ ws, events }));
    setTimeout(() => resolve({ ws, events }), 3000);
  });
}

async function main() {
  console.log('Buraq admin owner-powers + live overview test');
  check('server boots', await boot(), logs.slice(-300));
  try {
    // ---- owner + two helpers ----
    const boot1 = await j('POST', '/api/v1/admin/accounts/bootstrap',
      { username: 'saleh', name: 'صالح محمد محمدين', password: 'owner-pass-123' }, adminH);
    check('bootstrap owner', boot1.status === 201 && boot1.data.admin.role === 'owner');
    const ownerId = boot1.data.admin.id;
    const ownerLogin = await j('POST', '/api/v1/auth/admin/login',
      { username: 'saleh', password: 'owner-pass-123' });
    const ownerH = bearer(ownerLogin.data.token);
    const mkHelper = async (u, name) => {
      const c = await j('POST', '/api/v1/admin/accounts',
        { username: u, name, password: 'helper-pass-123', role: 'helper' }, ownerH);
      const login = await j('POST', '/api/v1/auth/admin/login',
        { username: u, password: 'helper-pass-123' });
      return { id: c.data.admin.id, token: login.data.token,
        refresh: login.data.refresh_token, h: bearer(login.data.token), create: c };
    };
    const h1 = await mkHelper('helper1', 'مساعد أول');
    const h2 = await mkHelper('helper2', 'مساعد تاني');
    check('owner creates two helpers', h1.create.status === 201 && h2.create.status === 201);
    const secondOwner = await j('POST', '/api/v1/admin/accounts',
      { username: 'owner2', name: 'مالك تاني', password: 'owner2-pass-123', role: 'owner' }, ownerH);
    check('second owner can never be minted', secondOwner.status === 400);

    // ---- helper cannot touch owner (any action) ----
    for (const action of ['suspend', 'activate', 'delete', 'kick', 'disconnect', 'edit', 'reset-password']) {
      const r = await j('POST', `/api/v1/admin/accounts/${ownerId}/${action}`,
        { name: 'مخترق', new_password: 'hacked-pass-123' }, h1.h);
      check(`helper cannot ${action} owner`, r.status === 403, JSON.stringify(r.data));
    }
    const helperNotifyOwner = await j('POST', `/api/v1/admin/accounts/${ownerId}/notify`,
      { title: 'تنبيه', body: 'للمالك' }, h1.h);
    check('helper cannot notify owner', helperNotifyOwner.status === 403);
    const helperNotifyHelper = await j('POST', `/api/v1/admin/accounts/${h2.id}/notify`,
      { title: 'تنبيه', body: 'لمساعد' }, h1.h);
    check('helper cannot notify anyone', helperNotifyHelper.status === 403);
    // ---- owner himself cannot be controlled/notified either ----
    for (const action of ['suspend', 'delete', 'kick', 'disconnect', 'edit', 'reset-password']) {
      const r = await j('POST', `/api/v1/admin/accounts/${ownerId}/${action}`,
        { name: 'تعديل', new_password: 'owner-new-pass-1' }, ownerH);
      check(`owner account protected from ${action}`, r.status === 403 &&
        r.data.error === 'owner_protected', JSON.stringify(r.data));
    }
    const ownerNotifySelf = await j('POST', `/api/v1/admin/accounts/${ownerId}/notify`,
      { title: 'لنفسي', body: 'x' }, ownerH);
    check('nobody sends notification to owner (owner self too)',
      ownerNotifySelf.status === 403 && ownerNotifySelf.data.error === 'owner_protected');
    const ownerNotifyBootstrap = await j('POST', '/api/v1/admin/accounts/admin/notify',
      { title: 'x', body: 'y' }, ownerH);
    check('notification to bootstrap owner identity refused',
      ownerNotifyBootstrap.status === 403);
    const ownerStill = await j('GET', '/api/v1/auth/me', undefined, ownerH);
    check('owner session untouched by all attempts',
      ownerStill.status === 200 && ownerStill.data.admin.name === 'صالح محمد محمدين');

    // ---- owner edits a helper ----
    const edit = await j('POST', `/api/v1/admin/accounts/${h1.id}/edit`,
      { name: 'مساعد أول المعدّل', phone: '01012345678' }, ownerH);
    check('owner edits helper name+phone', edit.status === 200 &&
      edit.data.admin.name === 'مساعد أول المعدّل' && !!edit.data.admin.phone,
      JSON.stringify(edit.data));
    const editTaken = await j('POST', `/api/v1/admin/accounts/${h1.id}/edit`,
      { username: 'helper2' }, ownerH);
    check('edit to taken username refused', editTaken.status === 409);
    const helperEditSelf = await j('POST', `/api/v1/admin/accounts/${h1.id}/edit`,
      { name: 'أنا' }, h1.h);
    check('helper cannot edit accounts (even himself)', helperEditSelf.status === 403);

    // ---- private notification: only the target sees it (REST + WS) ----
    const ws1 = await adminWs(h1.token, h1.id);
    const ws2 = await adminWs(h2.token, 'spoofed-owner-id');
    await sleep(250);
    const notify = await j('POST', `/api/v1/admin/accounts/${h1.id}/notify`,
      { title: 'تنبيه خاص', body: 'ده ليك انت بس يا مساعد أول' }, ownerH);
    check('owner sends private notification to one helper',
      notify.status === 201 && notify.data.notification.recipient_admin_id === h1.id,
      JSON.stringify(notify.data));
    await sleep(350);
    check('target helper got it live on WS',
      ws1.events.some((e) => e.type === 'admin.notification' &&
        e.notification.title === 'تنبيه خاص'));
    check('other helper got NOTHING live (spoofed subject ignored)',
      !ws2.events.some((e) => e.type === 'admin.notification'));
    const inbox1 = await j('GET', '/api/v1/admin/notifications', undefined, h1.h);
    const inbox2 = await j('GET', '/api/v1/admin/notifications', undefined, h2.h);
    check('target inbox has it, unread=1',
      inbox1.data.notifications.length === 1 && inbox1.data.unread === 1);
    check('other helper inbox empty', inbox2.data.notifications.length === 0);
    const readOther = await j('POST',
      `/api/v1/admin/notifications/${notify.data.notification.id}/read`, {}, h2.h);
    check('other helper cannot read/mark it', readOther.status === 404);
    const readMine = await j('POST',
      `/api/v1/admin/notifications/${notify.data.notification.id}/read`, {}, h1.h);
    check('target marks read', readMine.status === 200 && !!readMine.data.notification.read_at);
    const ownerInbox = await j('GET', '/api/v1/admin/notifications', undefined, ownerH);
    check('owner inbox = sent only, unread 0 (none addressed to him)',
      ownerInbox.data.unread === 0 &&
      ownerInbox.data.notifications.every((n) => n.recipient_admin_id !== ownerId));

    // ---- helper -> owner complaint/contact, owner replies ----
    const msg = await j('POST', '/api/v1/admin/messages',
      { kind: 'complaint', subject: 'مشكلة في الوردية', body: 'عندي شكوى يا مدير' }, h1.h);
    check('helper messages owner via complaint', msg.status === 201 &&
      msg.data.message.to_admin_id === ownerId, JSON.stringify(msg.data));
    const msg2 = await j('POST', '/api/v1/admin/messages',
      { kind: 'contact', body: 'رسالة تواصل من المساعد التاني' }, h2.h);
    check('second helper contacts owner', msg2.status === 201);
    const ownerMsgs = await j('GET', '/api/v1/admin/messages', undefined, ownerH);
    check('owner sees both helper messages, unread=2',
      ownerMsgs.data.messages.length === 2 && ownerMsgs.data.unread === 2);
    const h1MsgsBefore = await j('GET', '/api/v1/admin/messages', undefined, h1.h);
    check('helper1 sees only his own thread',
      h1MsgsBefore.data.messages.length === 1 &&
      h1MsgsBefore.data.messages[0].from_admin_id === h1.id);
    const helperReply = await j('POST', `/api/v1/admin/messages/${msg.data.message.id}/reply`,
      { body: 'رد من مساعد' }, h2.h);
    check('helper cannot reply as owner', helperReply.status === 403);
    const reply = await j('POST', `/api/v1/admin/messages/${msg.data.message.id}/reply`,
      { body: 'وصلت الشكوى وهنتابعها' }, ownerH);
    check('owner replies to helper1', reply.status === 201 &&
      reply.data.message.to_admin_id === h1.id && reply.data.message.kind === 'reply');
    await sleep(350);
    check('helper1 got reply live', ws1.events.some((e) =>
      e.type === 'admin.message' && e.message.kind === 'reply'));
    check('helper2 got no reply live', !ws2.events.some((e) =>
      e.type === 'admin.message' && e.message.kind === 'reply'));
    const h1Msgs = await j('GET', '/api/v1/admin/messages', undefined, h1.h);
    const h2Msgs = await j('GET', '/api/v1/admin/messages', undefined, h2.h);
    check('helper1 thread = his complaint + owner reply, unread=1',
      h1Msgs.data.messages.length === 2 && h1Msgs.data.unread === 1);
    check('helper2 thread untouched by reply', h2Msgs.data.messages.length === 1);

    // ---- disconnect: sessions + live socket die, account survives ----
    const disc = await j('POST', `/api/v1/admin/accounts/${h1.id}/disconnect`, {}, ownerH);
    check('owner disconnects helper1 app', disc.status === 200);
    await sleep(400);
    check('helper1 live WS closed by disconnect', ws1.ws.readyState !== 1,
      String(ws1.ws.readyState));
    const meAfterDisc = await j('GET', '/api/v1/auth/me', undefined, h1.h);
    check('helper1 access token dead after disconnect', [401,403].includes(meAfterDisc.status), String(meAfterDisc.status));
    const refreshAfterDisc = await j('POST', '/api/v1/auth/refresh',
      { refresh_token: h1.refresh });
    check('helper1 refresh token dead after disconnect',
      refreshAfterDisc.status === 401 || refreshAfterDisc.status === 403,
      JSON.stringify(refreshAfterDisc.data));
    const relogin = await j('POST', '/api/v1/auth/admin/login',
      { username: 'helper1', password: 'helper-pass-123' });
    check('disconnected helper can log in again (account not disabled)',
      relogin.status === 200 && !!relogin.data.token);
    h1.token = relogin.data.token; h1.h = bearer(relogin.data.token);

    // ---- disable (suspend) kills sessions; delete removes ----
    const susp = await j('POST', `/api/v1/admin/accounts/${h1.id}/suspend`, {}, ownerH);
    check('owner disables helper1', susp.status === 200 &&
      susp.data.admin.status === 'suspended');
    const meSusp = await j('GET', '/api/v1/auth/me', undefined, h1.h);
    check('disabled helper session dead', [401,403].includes(meSusp.status), String(meSusp.status));
    const loginSusp = await j('POST', '/api/v1/auth/admin/login',
      { username: 'helper1', password: 'helper-pass-123' });
    check('disabled helper cannot log in', loginSusp.status === 403);
    await j('POST', `/api/v1/admin/accounts/${h1.id}/activate`, {}, ownerH);
    const relogin2 = await j('POST', '/api/v1/auth/admin/login',
      { username: 'helper1', password: 'helper-pass-123' });
    check('re-activated helper logs in again', relogin2.status === 200);
    h1.h = bearer(relogin2.data.token); h1.token = relogin2.data.token;
    const del = await j('POST', `/api/v1/admin/accounts/${h2.id}/delete`, {}, ownerH);
    check('owner deletes helper2', del.status === 200 && del.data.deleted === true);
    const meDel = await j('GET', '/api/v1/auth/me', undefined, h2.h);
    check('deleted helper session dead', [401,403].includes(meDel.status), String(meDel.status));
    try { ws1.ws.close(); ws2.ws.close(); } catch {}

    // ---- live overview data ----
    const regions = await j('GET', '/api/v1/regions');
    const qus = regions.data.regions.find((r) => r.is_pilot && r.kind === 'markaz') ||
      regions.data.regions.find((r) => r.kind === 'markaz');
    const rider = await j('POST', '/api/v1/auth/register',
      { name: 'عميل حي', phone: '01077770001', password: 'rider-pass-9' });
    const riderH = bearer(rider.data.token);
    const rider2 = await j('POST', '/api/v1/auth/register',
      { name: 'عميل ساكت', phone: '01077770002', password: 'rider-pass-9' });
    const cap = await j('POST', '/api/v1/drivers/register', {
      name: 'كابتن حي', phone: '01077770003', vehicle_type: 'tuk-tuk',
      tier: 'unverified', plate: 'ق ن أ 2222' });
    const capId = cap.data.driver.id, capH = bearer(cap.data.token);
    await j('POST', `/api/v1/admin/drivers/${capId}/approve`, {}, adminH);
    await j('POST', `/api/v1/drivers/${capId}/online`,
      { online: true, lat: 25.9160, lng: 32.7635 }, capH);
    const capOff = await j('POST', '/api/v1/drivers/register', {
      name: 'كابتن أوفلاين', phone: '01077770004', vehicle_type: 'motorcycle',
      tier: 'unverified' });
    await j('POST', `/api/v1/admin/drivers/${capOff.data.driver.id}/approve`, {}, adminH);
    const trip = await j('POST', '/api/v1/trips', {
      rider_id: rider.data.rider.id, region_id: qus.id, kind: 'ride',
      vehicle_type_key: 'tuk-tuk', from_name: 'السوق', from_lat: 25.9157,
      from_lng: 32.7630, to_name: 'المستشفى', to_lat: 25.9200, to_lng: 32.7700,
      distance_km: 3 }, riderH);
    check('trip offered to online captain', trip.status === 201 &&
      trip.data.trip.current_offer_driver_id === capId, JSON.stringify(trip.data.trip));
    await j('POST', `/api/v1/trips/${trip.data.trip.id}/offer/respond`,
      { driver_id: capId, decision: 'accept' }, capH);

    const liveAnon = await j('GET', '/api/v1/admin/live');
    check('live overview refused without admin', [401,403].includes(liveAnon.status), String(liveAnon.status));
    const liveRider = await j('GET', '/api/v1/admin/live', undefined, riderH);
    check('live overview refused for rider', liveRider.status === 403);
    const live = await j('GET', '/api/v1/admin/live', undefined, ownerH);
    const c = live.data.counts || {};
    check('live counts: 1 active trip', live.status === 200 && c.active_trips === 1,
      JSON.stringify(c));
    check('live counts: captains online/offline/in-trip',
      c.captains_online === 1 && c.captains_offline === 1 && c.captains_in_trip === 1,
      JSON.stringify(c));
    check('live counts: clients total/ordered',
      c.clients_total === 2 && c.clients_ordered === 1, JSON.stringify(c));
    const lt = (live.data.trips || [])[0] || {};
    check('live trip: from/to + amount + who + progress',
      lt.from_name === 'السوق' && lt.to_name === 'المستشفى' &&
      lt.amount_due_egp > 0 && lt.rider_name === 'عميل حي' &&
      lt.driver && lt.driver.name === 'كابتن حي' && lt.progress.percent > 0,
      JSON.stringify(lt).slice(0, 300));
    const lc = (live.data.captains || []).find((x) => x.id === capId) || {};
    check('live captain: in trip, location, going where, amount',
      lc.in_trip === true && lc.lat != null && lc.current_trip &&
      lc.current_trip.to_name === 'المستشفى' && lc.current_trip.amount_due_egp > 0);
    const lcl = (live.data.clients || []).find((x) => x.id === rider.data.rider.id) || {};
    const lcl2 = (live.data.clients || []).find((x) => x.id === rider2.data.rider.id) || {};
    check('live client ordered: trip + pickup location + amount',
      lcl.has_active_trip === true && lcl.current_trip.from_lat != null &&
      lcl.current_trip.amount_due_egp > 0);
    check('live client not ordered: no trip, no invented location',
      lcl2.has_active_trip === false && lcl2.current_trip === null);
    check('no password hashes in live payload',
      !JSON.stringify(live.data).includes('password_hash'));
  } finally {
    await stop();
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch(async (e) => { console.error(e); await stop(); process.exit(1); });
