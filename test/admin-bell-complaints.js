// Admin bell event feed + complaints control (Saleh):
// complaint -> admin bell notified (Arabic who-did-what + tap target)
// -> helper replies -> sender sees reply+status in his app data +
// notification; status انتظار/قيد المعالجة/تم الحل; delete owner-only.
// Bell: owner+helper same feed, read state per admin, backfill of a
// legacy complaint, trip/order created+cancelled, captain application,
// SOS, vehicle-change request events with exact tap targets.
// Run: node test/admin-bell-complaints.js
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from 'ws';

const PORT = 34793;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-bell-test-'));
const DB_PATH = join(tmp, 'test.db');
const env = { ...process.env, PORT: String(PORT), DB_PATH,
  REQUIRE_AUTH: 'true', ALLOW_DEV_OTP: 'true', REQUIRE_PASSWORD: 'false',
  ADMIN_TOKEN: 'test-admin-token' };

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
const adminH = bearer('test-admin-token');

// Legacy complaint predating the bell -> must backfill on boot.
{
  const db = new DatabaseSync(DB_PATH);
  db.exec(`
    CREATE TABLE complaints (
      id TEXT PRIMARY KEY, rider_id TEXT, rider_phone TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('lost_item','driver_behavior','app_problem','other')),
      description TEXT NOT NULL, confirmation_number TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'received',
      created_at TEXT NOT NULL DEFAULT (datetime('now')));
    INSERT INTO complaints (id, rider_id, rider_phone, type, description, confirmation_number)
      VALUES ('legacy-bell-complaint', NULL, '01055554444', 'other',
              'شكوى قديمة قبل الجرس', 'BRQ-222222');`);
  db.close();
}

function wsConnect(role, subject, token) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?role=${role}` +
      `&subject_id=${encodeURIComponent(subject)}&token=${encodeURIComponent(token)}`);
    const events = [];
    ws.on('message', (m) => { try { events.push(JSON.parse(m.toString())); } catch {} });
    ws.on('open', () => resolve({ ws, events }));
    ws.on('error', () => resolve({ ws, events }));
    setTimeout(() => resolve({ ws, events }), 3000);
  });
}

async function main() {
  console.log('Buraq admin bell + complaints control test');
  const child = spawn('node', ['src/server.js'],
    { env, cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  try {
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      try { up = (await fetch(BASE + '/health')).ok; } catch {}
      if (!up) await sleep(200);
    }
    check('server boots', up, logs.slice(-400));

    // Owner + helper.
    const boot1 = await j('POST', '/api/v1/admin/accounts/bootstrap',
      { username: 'saleh', name: 'صالح', password: 'owner-pass-123' }, adminH);
    const ownerLogin = await j('POST', '/api/v1/auth/admin/login',
      { username: 'saleh', password: 'owner-pass-123' });
    const ownerH = bearer(ownerLogin.data.token);
    const hc = await j('POST', '/api/v1/admin/accounts',
      { username: 'helper1', name: 'مساعد أول', password: 'helper-pass-123', role: 'helper' }, ownerH);
    const hLogin = await j('POST', '/api/v1/auth/admin/login',
      { username: 'helper1', password: 'helper-pass-123' });
    const helperH = bearer(hLogin.data.token);
    check('owner+helper ready', boot1.status === 201 && hc.status === 201);

    // Backfill: legacy complaint is in the bell with tap target.
    let ev = await j('GET', '/api/v1/admin/events', undefined, ownerH);
    const legacyEv = (ev.data.events || []).find((e) => e.target_id === 'legacy-bell-complaint');
    check('backfilled legacy complaint in bell', !!legacyEv &&
      legacyEv.kind === 'complaint.created' && legacyEv.target_page === 'inbox' &&
      legacyEv.target_kind === 'complaint' && /شكوى/.test(legacyEv.title_ar) &&
      !!legacyEv.created_at, JSON.stringify(ev.data).slice(0, 300));
    check('unread badge count present', ev.data.unread >= 1);

    // Rider + captain register -> bell events.
    const rider = await j('POST', '/api/v1/auth/register',
      { name: 'راكب الجرس', phone: '01099990001' });
    const riderId = rider.data.rider.id, riderH = bearer(rider.data.token);
    const cap = await j('POST', '/api/v1/drivers/register',
      { name: 'كابتن الجرس', phone: '01011110001', vehicle_type: 'tuk-tuk', tier: 'unverified' });
    const capId = cap.data.driver.id, capH = bearer(cap.data.token);
    ev = await j('GET', '/api/v1/admin/events?limit=50', undefined, helperH);
    const kinds = (ev.data.events || []).map((e) => e.kind);
    check('rider.registered + captain.application in bell (helper sees feed)',
      kinds.includes('rider.registered') && kinds.includes('captain.application'),
      kinds.join(','));
    const appEv = ev.data.events.find((e) => e.kind === 'captain.application');
    check('application tap target = applications/captain/id',
      appEv.target_page === 'applications' && appEv.target_kind === 'captain' &&
      appEv.target_id === capId && /كابتن الجرس/.test(appEv.title_ar));

    // Admin WS live bell + rider complaint.
    const adminWs = await wsConnect('admin', boot1.data.admin.id, ownerLogin.data.token);
    const riderWs = await wsConnect('rider', riderId, rider.data.token);
    const comp = await j('POST', '/api/v1/complaints',
      { type: 'lost_item', description: 'نسيت شنطة سودا في التوك توك',
        rider_phone: '01099990001' }, riderH);
    check('rider complaint created', comp.status === 201, JSON.stringify(comp.data).slice(0, 200));
    const compId = comp.data.complaint.id;
    await sleep(300);
    const liveBell = adminWs.events.find((e) => e.type === 'admin.event' &&
      e.event?.kind === 'complaint.created' && e.event?.target_id === compId);
    check('admin notified live on WS bell', !!liveBell &&
      /راكب الجرس/.test(liveBell.event.title_ar) &&
      liveBell.event.target.page === 'inbox', JSON.stringify(adminWs.events).slice(0, 300));

    ev = await j('GET', '/api/v1/admin/events?limit=50', undefined, ownerH);
    const compEv = ev.data.events.find((e) => e.kind === 'complaint.created' && e.target_id === compId);
    check('complaint bell event tap target exact', !!compEv &&
      compEv.target_page === 'inbox' && compEv.target_kind === 'complaint' &&
      compEv.actor_name === 'راكب الجرس' && compEv.read === false);

    // Read state per admin: helper reads it, owner badge unchanged.
    const ownerUnreadBefore = ev.data.unread;
    const read1 = await j('POST', `/api/v1/admin/events/${compEv.id}/read`, {}, helperH);
    check('helper marks event read', read1.status === 200 && read1.data.event.read === true);
    const ownerAfter = await j('GET', '/api/v1/admin/events/unread-count', undefined, ownerH);
    check('owner unread unchanged by helper read', ownerAfter.data.unread === ownerUnreadBefore,
      `${ownerUnreadBefore} -> ${ownerAfter.data.unread}`);
    const helperEv = await j('GET', '/api/v1/admin/events?limit=50', undefined, helperH);
    check('helper sees it read, owner sees it unread',
      helperEv.data.events.find((e) => e.id === compEv.id)?.read === true &&
      ev.data.events.find((e) => e.id === compEv.id)?.read === false);

    // Complaint detail + helper reply -> sender sees reply/status + notif.
    const detail = await j('GET', `/api/v1/admin/complaints/${compId}`, undefined, helperH);
    check('complaint detail opens for helper', detail.status === 200 &&
      detail.data.complaint.id === compId && detail.data.can_delete === false);
    const reply = await j('POST', `/api/v1/admin/complaints/${compId}/reply`,
      { reply: 'لقينا الشنطة عند الكابتن، هنكلمك النهاردة' }, helperH);
    check('helper reply ok, status -> قيد المعالجة', reply.status === 200 &&
      reply.data.complaint.admin_reply.includes('لقينا الشنطة') &&
      reply.data.complaint.status === 'in_progress' &&
      reply.data.complaint.status_ar === 'قيد المعالجة',
      JSON.stringify(reply.data).slice(0, 300));
    await sleep(300);
    const liveReply = riderWs.events.find((e) => e.type === 'complaint.reply');
    check('sender notified live (WS complaint.reply)', !!liveReply &&
      liveReply.complaint.admin_reply.includes('لقينا الشنطة'));
    const mine = await j('GET', '/api/v1/complaints/mine', undefined, riderH);
    const myComp = (mine.data.complaints || []).find((c) => c.id === compId);
    check('sender sees reply+status in his complaints', !!myComp &&
      myComp.admin_reply.includes('لقينا الشنطة') && myComp.status_ar === 'قيد المعالجة' &&
      !('admin_reply_by_name' in myComp) && !('target_rider_phone' in myComp));
    const notifs = await j('GET', '/api/v1/notifications', undefined, riderH);
    check('sender notification logged', (notifs.data.notifications || [])
      .some((n) => /شكواك/.test(n.title) && n.body.includes('لقينا الشنطة')));

    // Status change by helper (Arabic value) -> تم الحل.
    const st = await j('POST', `/api/v1/admin/complaints/${compId}/status`,
      { status: 'تم الحل' }, helperH);
    check('helper sets status تم الحل', st.status === 200 &&
      st.data.complaint.status === 'resolved' && st.data.complaint.status_ar === 'تم الحل');
    const mine2 = await j('GET', '/api/v1/complaints/mine', undefined, riderH);
    check('sender sees تم الحل', mine2.data.complaints.find((c) => c.id === compId)?.status === 'resolved');

    // Captain complaint + reply -> captain sees it.
    const capComp = await j('POST', '/api/v1/captain/complaints',
      { type: 'app_problem', description: 'الخريطة بتعلق عندي' }, capH);
    const capCompId = capComp.data.complaint.id;
    await j('POST', `/api/v1/admin/complaints/${capCompId}/reply`,
      { reply: 'حدّث التطبيق وهتتصلح', status: 'resolved' }, ownerH);
    const capMine = await j('GET', '/api/v1/captain/complaints', undefined, capH);
    const capMy = (capMine.data.complaints || []).find((c) => c.id === capCompId);
    check('captain sees admin reply+status', !!capMy &&
      capMy.admin_reply.includes('حدّث التطبيق') && capMy.status_ar === 'تم الحل');

    // Delete: helper forbidden, owner allowed, then gone.
    const helperDel = await j('DELETE', `/api/v1/admin/complaints/${capCompId}`, undefined, helperH);
    check('helper cannot delete complaint (owner-only)', helperDel.status === 403 &&
      helperDel.data.error === 'owner_only');
    const ownerDel = await j('DELETE', `/api/v1/admin/complaints/${capCompId}`, undefined, ownerH);
    check('owner deletes complaint', ownerDel.status === 200 && ownerDel.data.deleted === true);
    const gone = await j('GET', `/api/v1/admin/complaints/${capCompId}`, undefined, ownerH);
    check('deleted complaint is gone', gone.status === 404);
    const riderDel = await j('DELETE', `/api/v1/admin/complaints/${compId}`, undefined, riderH);
    check('rider cannot use admin delete', riderDel.status === 403);

    // Trip/order created + cancelled events (order kind).
    const regions = await j('GET', '/api/v1/regions?active=1');
    const qus = (regions.data.regions || [])[0];
    const order = await j('POST', '/api/v1/trips', {
      rider_id: riderId, region_id: qus?.id, kind: 'order',
      vehicle_type_key: 'motorcycle',
      from_name: 'السوق', from_lat: 25.9157, from_lng: 32.7630,
      to_name: 'البيت', to_lat: 25.92, to_lng: 32.77 }, riderH);
    check('order created', order.status === 201, JSON.stringify(order.data).slice(0, 250));
    const tripId = order.data.trip?.id;
    if (tripId) {
      await j('POST', `/api/v1/trips/${tripId}/cancel`, { reason: 'غيرت رأيي' }, riderH);
    }
    ev = await j('GET', '/api/v1/admin/events?limit=80', undefined, ownerH);
    const orderEv = ev.data.events.find((e) => e.kind === 'trip.created' && e.target_id === tripId);
    const cancelEv = ev.data.events.find((e) => e.kind === 'trip.cancelled' && e.target_id === tripId);
    check('order created bell event (أوردر + tap trip)', !!orderEv &&
      /أوردر/.test(orderEv.title_ar) && orderEv.target_page === 'liveTrips' &&
      orderEv.target_kind === 'trip', JSON.stringify(orderEv));
    check('trip cancelled/no-driver bell event', !!(cancelEv ||
      ev.data.events.find((e) => e.kind === 'trip.no_driver' && e.target_id === tripId)),
      JSON.stringify(ev.data.events.filter((e) => e.target_id === tripId)));
    // Scheduled ride cancelled by rider -> explicit cancelled event.
    const sched = await j('POST', '/api/v1/trips', {
      rider_id: riderId, region_id: qus?.id, kind: 'ride',
      vehicle_type_key: 'tuk-tuk',
      from_name: 'السوق', from_lat: 25.9157, from_lng: 32.7630,
      to_name: 'البيت', to_lat: 25.92, to_lng: 32.77,
      scheduled_at: new Date(Date.now() + 3600000).toISOString() }, riderH);
    const schedId = sched.data.trip?.id;
    const cancelRes = schedId
      ? await j('POST', `/api/v1/trips/${schedId}/cancel`, { reason: 'غيرت رأيي' }, riderH)
      : null;
    ev = await j('GET', '/api/v1/admin/events?limit=80', undefined, ownerH);
    const schedCancelEv = ev.data.events.find((e) =>
      e.kind === 'trip.cancelled' && e.target_id === schedId);
    check('rider-cancelled trip bell event (who cancelled)', !!schedCancelEv &&
      /الراكب لغى/.test(schedCancelEv.title_ar),
      JSON.stringify({ sched: sched.status, cancel: cancelRes?.status,
        ev: schedCancelEv }));

    // SOS event.
    const sos = await j('POST', '/api/v1/sos',
      { lat: 25.9157, lng: 32.7630, message: 'محتاج مساعدة' }, riderH);
    check('SOS created', sos.status === 201 || sos.status === 200);
    ev = await j('GET', '/api/v1/admin/events?limit=80', undefined, ownerH);
    const sosEv = ev.data.events.find((e) => e.kind === 'sos.alert');
    check('SOS bell event tap -> alerts', !!sosEv && sosEv.target_page === 'alerts' &&
      /SOS/.test(sosEv.title_ar) && /راكب الجرس/.test(sosEv.title_ar));

    // Vehicle-change request event: approve captain first, then request.
    await j('POST', `/api/v1/admin/drivers/${capId}/approve`, {}, ownerH);
    const vc = await j('POST', '/api/v1/drivers/me/vehicle-change',
      { vehicle_type: 'motorcycle', tier: 'unverified' }, capH);
    check('vehicle change requested', vc.status === 201, JSON.stringify(vc.data).slice(0, 200));
    ev = await j('GET', '/api/v1/admin/events?limit=80', undefined, ownerH);
    const vcEv = ev.data.events.find((e) => e.kind === 'vehicle_change.requested');
    check('vehicle-change bell event tap -> applications', !!vcEv &&
      vcEv.target_page === 'applications' && vcEv.target_kind === 'vehicle_change' &&
      /كابتن الجرس/.test(vcEv.title_ar));

    // Read-all clears only own badge.
    const readAll = await j('POST', '/api/v1/admin/events/read-all', {}, ownerH);
    check('owner read-all clears own badge', readAll.status === 200 && readAll.data.unread === 0, JSON.stringify(readAll.data));
    const helperUnread = await j('GET', '/api/v1/admin/events/unread-count', undefined, helperH);
    check('helper badge untouched by owner read-all', helperUnread.data.unread > 0);

    // Non-admin cannot read bell.
    const riderEv = await j('GET', '/api/v1/admin/events', undefined, riderH);
    check('rider cannot read admin bell', riderEv.status === 403);

    adminWs.ws.close(); riderWs.ws.close();
  } finally {
    child.kill('SIGTERM');
    await sleep(400);
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
