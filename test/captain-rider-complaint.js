// Captain complaint ABOUT a rider (Saleh): the reported rider is derived
// server-side from a trip the captain drove (or an explicit target he
// actually drove — a stranger claim is refused), lands in the admin queue,
// and the admin acts per complaint: block-pair (dispatch never offers that
// captain that rider again, pending offer passes on), suspend-rider
// (ordering blocked, pre-boarded trips cancelled), delete-ban-rider
// (account deleted + phone ban list enforced at register/login/OTP in any
// written form, captain role with the same phone unaffected, admin unban),
// or dismiss. Every action is admin-audited. NO rider rating anywhere:
// stars in the complaint body are ignored. Ban/block/queue survive restart.
// Run: node test/captain-rider-complaint.js (also part of npm test)
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 34793;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-captain-rider-complaint-test-'));
const DB_PATH = join(tmp, 'test.db');
const env = { ...process.env, PORT: String(PORT), DB_PATH,
  REQUIRE_AUTH: 'true', ALLOW_DEV_OTP: 'true', REQUIRE_PASSWORD: 'false', ADMIN_TOKEN: 'test-admin-token' };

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
const FROM = { from_name: 'السوق', from_lat: 25.9157, from_lng: 32.7630,
  to_name: 'المستشفى', to_lat: 25.92, to_lng: 32.77 };

let child = null;
async function boot() {
  child = spawn('node', ['src/server.js'],
    { env, cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(BASE + '/health')).ok) return true; } catch { /* not up */ }
    await sleep(200);
  }
  console.log(logs.slice(-600));
  return false;
}
async function shutdown() {
  if (child) { child.kill('SIGKILL'); child = null; await sleep(300); }
}

async function main() {
  console.log('Buraq captain complaint about rider test');
  check('server boots', await boot());
  try {
    // Region (Qus) + two approved captains online, capA nearer than capB.
    const regions = await j('GET', '/api/v1/regions?kind=governorate');
    const qena = regions.data.regions.find((r) => r.name_ar === 'قنا');
    const detail = await j('GET', `/api/v1/regions/${qena.id}`);
    const qus = detail.data.markazes.find((m) => m.name_ar === 'قوص');
    async function captain(name, phone, lat, lng) {
      const c = await j('POST', '/api/v1/drivers/register',
        { name, phone, vehicle_type: 'tuk-tuk', tier: 'unverified' });
      await j('POST', `/api/v1/admin/drivers/${c.data.driver.id}/approve`, {}, adminH);
      const h = bearer(c.data.token);
      await j('POST', `/api/v1/drivers/${c.data.driver.id}/online`,
        { online: true, lat, lng }, h);
      return { id: c.data.driver.id, h, phone };
    }
    const capA = await captain('كابتن أ', '01011110001', 25.9157, 32.7630);
    const capB = await captain('كابتن ب', '01011110002', 25.9180, 32.7660);
    async function rider(name, phone, password) {
      const r = await j('POST', '/api/v1/auth/register',
        { name, phone, ...(password ? { password } : {}) });
      return { id: r.data.rider.id, h: bearer(r.data.token), phone, reg: r };
    }
    async function ride(r, { complete = true } = {}) {
      const t = await j('POST', '/api/v1/trips', {
        rider_id: r.id, region_id: qus.id, kind: 'ride',
        vehicle_type_key: 'tuk-tuk', ...FROM }, r.h);
      const trip = t.data.trip;
      if (!trip) return { create: t, trip: null };
      const offeredTo = trip.current_offer_driver_id;
      let accepted = null;
      if (offeredTo) {
        const cap = offeredTo === capA.id ? capA : capB;
        accepted = await j('POST', `/api/v1/trips/${trip.id}/offer/respond`,
          { driver_id: cap.id, decision: 'accept' }, cap.h);
        if (complete && accepted.data.trip?.driver_id) {
          for (const s of ['en_route','arrived','boarded']) await j('POST', `/api/v1/trips/${trip.id}/progress`, { status: s }, cap.h);
          await j('POST', `/api/v1/trips/${trip.id}/confirmations`, { kind: 'boarded', answer: 'yes' }, r.h);
          await j('POST', `/api/v1/trips/${trip.id}/progress`, { status: 'completed' }, cap.h);
          await j('POST', `/api/v1/trips/${trip.id}/confirmations`, { kind: 'completed', answer: 'yes' }, r.h);
        }
      }
      return { create: t, trip, offeredTo, accepted };
    }

    // ---------- A: block-pair ----------
    const rider1 = await rider('راكب مزعج', '01022220001');
    const ride1 = await ride(rider1);
    check('ride1 offered to nearest capA and completed',
      ride1.offeredTo === capA.id, JSON.stringify(ride1.create.data).slice(0, 200));
    // Stranger captain cannot report a rider he never drove.
    const stranger = await j('POST', '/api/v1/captain/complaints',
      { type: 'rider_behavior', description: 'مش عاجبني', target_rider_id: rider1.id }, capB.h);
    check('captain reporting a rider he never drove -> 403 no_shared_trip_with_rider',
      stranger.status === 403 && stranger.data.error === 'no_shared_trip_with_rider',
      JSON.stringify(stranger.data));
    const mismatch = await j('POST', '/api/v1/captain/complaints',
      { type: 'rider_behavior', description: 'س', trip_id: ride1.trip.id,
        target_rider_id: capB.id }, capA.h);
    check('target_rider_id mismatching the trip rider -> 400',
      mismatch.status === 400 && mismatch.data.error === 'target_rider_mismatch');
    const comp1 = await j('POST', '/api/v1/captain/complaints',
      { type: 'rider_behavior', description: 'رفض يدفع وشتم', trip_id: ride1.trip.id,
        stars: 1, rating: 1 }, capA.h);
    const c1 = comp1.data.complaint;
    check('complaint about rider -> 201, target derived from trip, status received',
      comp1.status === 201 && c1.target_rider_id === rider1.id &&
      c1.reported_rider_id === rider1.id && c1.target_rider_name === 'راكب مزعج' &&
      c1.status === 'received' && c1.trip_id === ride1.trip.id,
      JSON.stringify(c1).slice(0, 300));
    check('captain view hides rider phone + admin fields, no rating stored',
      !('target_rider_phone' in c1) && !JSON.stringify(comp1.data).includes(rider1.phone) &&
      !('stars' in c1) && !('rating' in c1) && !('resolution_reason' in c1));
    const dup = await j('POST', '/api/v1/captain/complaints',
      { type: 'rider_behavior', description: 'رفض يدفع وشتم', trip_id: ride1.trip.id }, capA.h);
    check('same open complaint again -> 200 duplicate, same queue entry',
      dup.status === 200 && dup.data.duplicate === true && dup.data.complaint.id === c1.id);
    // Queue: admin only, enriched, phone visible to admin only.
    check('captain token on admin queue -> 403',
      (await j('GET', '/api/v1/admin/captain-complaints', undefined, capA.h)).status === 403);
    check('rider token on admin queue -> 403',
      (await j('GET', '/api/v1/admin/captain-complaints', undefined, rider1.h)).status === 403);
    const queue1 = await j('GET', '/api/v1/admin/captain-complaints', undefined, adminH);
    const q1 = queue1.data.complaints.find((c) => c.id === c1.id);
    check('admin queue (default received) has complaint + counts',
      !!q1 && queue1.data.counts.received >= 1 && queue1.data.status === 'received',
      JSON.stringify(queue1.data.counts));
    check('queue item enriched: rider/captain/trip + admin-only rider phone',
      q1.rider.id === rider1.id && q1.rider.phone === rider1.phone &&
      q1.rider.exists === true && q1.captain.id === capA.id &&
      q1.trip.id === ride1.trip.id && q1.pair_blocked === false &&
      q1.phone_banned === false && q1.complaints_about_rider === 1,
      JSON.stringify(q1).slice(0, 300));
    check('captain token cannot block-pair (admin only)',
      (await j('POST', `/api/v1/admin/captain-complaints/${c1.id}/block-pair`, {}, capA.h)).status === 403);
    const block = await j('POST', `/api/v1/admin/captain-complaints/${c1.id}/block-pair`,
      { reason: 'إساءة موثقة' }, adminH);
    check('block-pair -> pair_blocked, complaint resolved/block_pair',
      block.status === 200 && block.data.pair_blocked === true &&
      block.data.complaint.status === 'resolved' &&
      block.data.complaint.resolution_action === 'block_pair' &&
      block.data.complaint.pair_blocked === true,
      JSON.stringify(block.data).slice(0, 250));
    // Dispatch: rider1 orders again — nearer capA is pair-blocked, capB gets
    // the offer; capB rejects -> no_driver (never falls back to capA).
    const ride1b = await j('POST', '/api/v1/trips', {
      rider_id: rider1.id, region_id: qus.id, kind: 'ride',
      vehicle_type_key: 'tuk-tuk', ...FROM }, rider1.h);
    check('blocked pair: dispatch skips nearer capA, offers capB',
      ride1b.data.trip?.current_offer_driver_id === capB.id,
      JSON.stringify(ride1b.data.trip?.current_offer_driver_id));
    const rej = await j('POST', `/api/v1/trips/${ride1b.data.trip.id}/offer/respond`,
      { driver_id: capB.id, decision: 'reject' }, capB.h);
    check('after capB rejects, trip is no_driver (capA never offered)',
      rej.data.trip?.status === 'no_driver', JSON.stringify(rej.data.trip?.status));
    // Other rider still gets capA (pair block is per-rider).
    const riderX = await rider('راكب تاني', '01022220009');
    const rideX = await ride(riderX, { complete: false });
    check('pair block does not affect other riders (capA offered)',
      rideX.offeredTo === capA.id);
    await j('POST', `/api/v1/trips/${rideX.trip.id}/cancel`, {}, riderX.h);
    // Captain sees the outcome on his own list, still no rider phone/reason.
    const own1 = await j('GET', '/api/v1/captain/complaints', undefined, capA.h);
    const ownC1 = own1.data.complaints.find((c) => c.id === c1.id);
    check('captain own list shows resolved/block_pair, no phone, no admin reason',
      ownC1.status === 'resolved' && ownC1.resolution_action === 'block_pair' &&
      !('target_rider_phone' in ownC1) && !('resolution_reason' in ownC1));

    // ---------- E: block-pair passes a pending offer ----------
    const rider4 = await rider('راكب رابع', '01022220004');
    const ride4 = await ride(rider4);
    const comp4 = await j('POST', '/api/v1/captain/complaints',
      { type: 'rider_behavior', description: 'بيهدد الكباتن', trip_id: ride4.trip.id }, capA.h);
    const ride4b = await j('POST', '/api/v1/trips', {
      rider_id: rider4.id, region_id: qus.id, kind: 'ride',
      vehicle_type_key: 'tuk-tuk', ...FROM }, rider4.h);
    check('pending offer to capA before block',
      ride4b.data.trip?.current_offer_driver_id === capA.id);
    const block4 = await j('POST',
      `/api/v1/admin/captain-complaints/${comp4.data.complaint.id}/block-pair`,
      { reason: 'تهديد' }, adminH);
    const trip4b = await j('GET', `/api/v1/trips/${ride4b.data.trip.id}`, undefined, adminH);
    check('block-pair passes pending offer to capB (offers_passed=1)',
      block4.data.offers_passed === 1 &&
      trip4b.data.trip?.current_offer_driver_id === capB.id,
      JSON.stringify({ passed: block4.data.offers_passed,
        now: trip4b.data.trip?.current_offer_driver_id }));
    await j('POST', `/api/v1/trips/${ride4b.data.trip.id}/cancel`, {}, rider4.h);
    // Unblock restores dispatch to capA.
    const unblock = await j('POST',
      `/api/v1/admin/captain-complaints/${comp4.data.complaint.id}/unblock-pair`, {}, adminH);
    check('unblock-pair -> pair_blocked false',
      unblock.status === 200 && unblock.data.pair_blocked === false);

    // ---------- B: suspend-rider ----------
    const rider2 = await rider('راكب مسيء', '01022220002');
    const ride2 = await ride(rider2, { complete: false }); // accepted, not boarded
    const comp2 = await j('POST', '/api/v1/captain/complaints',
      { type: 'rider_behavior', description: 'نزل وهرب من الأجرة', trip_id: ride2.trip.id }, capA.h);
    const susp = await j('POST',
      `/api/v1/admin/captain-complaints/${comp2.data.complaint.id}/suspend-rider`,
      { reason: 'هرب من الأجرة' }, adminH);
    check('suspend-rider -> rider suspended + active trip cancelled',
      susp.status === 200 && susp.data.rider.status === 'suspended' &&
      susp.data.rider.status_reason === 'هرب من الأجرة' &&
      susp.data.active_trips_cancelled === 1 &&
      susp.data.complaint.resolution_action === 'suspend_rider',
      JSON.stringify(susp.data).slice(0, 250));
    const trip2 = await j('GET', `/api/v1/trips/${ride2.trip.id}`, undefined, adminH);
    check('suspended rider pre-boarded trip is cancelled by admin',
      trip2.data.trip?.status === 'cancelled' && trip2.data.trip?.cancelled_by === 'admin');
    const orderBlocked = await j('POST', '/api/v1/trips', {
      rider_id: rider2.id, region_id: qus.id, kind: 'ride',
      vehicle_type_key: 'tuk-tuk', ...FROM }, rider2.h);
    check('suspended rider cannot order (403 rider_suspended + reason)',
      orderBlocked.status === 403 && orderBlocked.data.error === 'rider_suspended' &&
      orderBlocked.data.reason === 'هرب من الأجرة');

    // ---------- C: delete + phone ban ----------
    const rider3 = await rider('راكب محظور', '01022220003', 'rider-pass-123');
    const login3 = await j('POST', '/api/v1/auth/login',
      { role: 'rider', phone: rider3.phone, password: 'rider-pass-123' });
    check('rider3 password login works before ban', login3.status === 200 && !!login3.data.token);
    const ride3 = await ride(rider3);
    const comp3 = await j('POST', '/api/v1/captain/complaints',
      { type: 'rider_behavior', description: 'اعتداء لفظي متكرر', trip_id: ride3.trip.id }, capA.h);
    const delBan = await j('POST',
      `/api/v1/admin/captain-complaints/${comp3.data.complaint.id}/delete-ban-rider`,
      { reason: 'اعتداء متكرر' }, adminH);
    check('delete-ban-rider -> deleted + banned + phone on ban list',
      delBan.status === 200 && delBan.data.deleted === true &&
      delBan.data.banned === true && delBan.data.phone === rider3.phone &&
      delBan.data.ban.phone === rider3.phone &&
      delBan.data.complaint.status === 'resolved' &&
      delBan.data.complaint.phone_banned === true &&
      delBan.data.complaint.rider.exists === false,
      JSON.stringify(delBan.data).slice(0, 300));
    const meAfter = await j('GET', '/api/v1/riders/me/status', undefined, rider3.h);
    check('deleted+banned rider token is dead', [401, 403].includes(meAfter.status),
      String(meAfter.status));
    const reReg = await j('POST', '/api/v1/auth/register',
      { name: 'راجع تاني', phone: '+20 102 222 0003' });
    check('banned phone re-register (+20 form) -> 403 phone_banned',
      reReg.status === 403 && reReg.data.error === 'phone_banned' &&
      reReg.data.reason === 'اعتداء متكرر', JSON.stringify(reReg.data));
    const reLogin = await j('POST', '/api/v1/auth/login',
      { role: 'rider', phone: rider3.phone, password: 'rider-pass-123' });
    check('banned phone rider login -> 403 phone_banned',
      reLogin.status === 403 && reLogin.data.error === 'phone_banned');
    const reOtp = await j('POST', '/api/v1/auth/otp/request', { phone: rider3.phone });
    check('banned phone OTP request -> 403 phone_banned',
      reOtp.status === 403 && reOtp.data.error === 'phone_banned');
    const bans = await j('GET', '/api/v1/admin/rider-phone-bans', undefined, adminH);
    check('admin ban list carries the phone + complaint link',
      bans.data.bans.some((b) => b.phone === rider3.phone &&
        b.complaint_id === comp3.data.complaint.id));
    check('captain token cannot list bans',
      (await j('GET', '/api/v1/admin/rider-phone-bans', undefined, capA.h)).status === 403);
    // Same phone as CAPTAIN is a different role: not blocked by a rider ban.
    const capSamePhone = await j('POST', '/api/v1/drivers/register',
      { name: 'نفس الرقم كابتن', phone: rider3.phone, vehicle_type: 'motorcycle',
        tier: 'unverified' });
    check('same phone may still register as captain (rider ban is role-scoped)',
      capSamePhone.status === 201, JSON.stringify(capSamePhone.data).slice(0, 200));

    // ---------- D: no-target complaint + dismiss ----------
    const compGeneral = await j('POST', '/api/v1/captain/complaints',
      { type: 'rider_behavior', description: 'في ركاب بتسيء عموماً' }, capB.h);
    check('general rider_behavior complaint (no target) still reaches admin',
      compGeneral.status === 201 && compGeneral.data.complaint.target_rider_id === null);
    const noTarget = await j('POST',
      `/api/v1/admin/captain-complaints/${compGeneral.data.complaint.id}/suspend-rider`,
      {}, adminH);
    check('action on no-target complaint -> 409 complaint_has_no_target_rider',
      noTarget.status === 409 && noTarget.data.error === 'complaint_has_no_target_rider');
    const dismiss = await j('POST',
      `/api/v1/admin/captain-complaints/${compGeneral.data.complaint.id}/dismiss`,
      { reason: 'بلا راكب معين' }, adminH);
    check('dismiss -> dismissed', dismiss.status === 200 &&
      dismiss.data.complaint.status === 'dismissed');
    const dismissAgain = await j('POST',
      `/api/v1/admin/captain-complaints/${compGeneral.data.complaint.id}/dismiss`, {}, adminH);
    check('dismiss again -> 409 complaint_already_closed',
      dismissAgain.status === 409 && dismissAgain.data.error === 'complaint_already_closed');
    check('unknown complaint action -> 404',
      (await j('POST', '/api/v1/admin/captain-complaints/nope/block-pair', {}, adminH)).status === 404);
    const badQueueStatus = await j('GET',
      '/api/v1/admin/captain-complaints?status=pending', undefined, adminH);
    check('queue bad status -> 400', badQueueStatus.status === 400);

    // ---------- audit log ----------
    const audit = await j('GET', '/api/v1/admin/audit?limit=100', undefined, adminH);
    const actions = audit.data.audit.map((a) => a.action);
    check('admin audit has block_pair/suspend/delete_ban/dismiss entries',
      ['captain_complaint.block_pair', 'captain_complaint.suspend_rider',
       'captain_complaint.delete_ban_rider', 'captain_complaint.dismiss']
        .every((a) => actions.includes(a)), actions.join(','));
    const banAudit = audit.data.audit.find((a) => a.action === 'captain_complaint.delete_ban_rider');
    check('audit payload links complaint/captain/rider/phone/reason',
      banAudit.payload.complaint_id === comp3.data.complaint.id &&
      banAudit.payload.captain_id === capA.id &&
      banAudit.payload.target_rider_id === rider3.id &&
      banAudit.payload.phone === rider3.phone &&
      banAudit.payload.reason === 'اعتداء متكرر',
      JSON.stringify(banAudit.payload));

    // ---------- restart: ban + queue + block persist ----------
    await shutdown();
    check('server restarts on same DB', await boot());
    const reReg2 = await j('POST', '/api/v1/auth/register',
      { name: 'راجع بعد ريستارت', phone: rider3.phone });
    check('phone ban survives restart (register still 403 phone_banned)',
      reReg2.status === 403 && reReg2.data.error === 'phone_banned');
    const queueAll = await j('GET', '/api/v1/admin/captain-complaints?status=all',
      undefined, adminH);
    check('queue survives restart with counts',
      queueAll.data.counts.total >= 5 && queueAll.data.counts.resolved >= 4 &&
      queueAll.data.counts.dismissed === 1, JSON.stringify(queueAll.data.counts));
    const q1After = queueAll.data.complaints.find((c) => c.id === c1.id);
    check('pair block survives restart', q1After.pair_blocked === true);

    // ---------- unban ----------
    const unban = await j('POST',
      `/api/v1/admin/rider-phone-bans/${rider3.phone}/unban`,
      { reason: 'اعتذار مقبول' }, adminH);
    check('admin unban -> unbanned', unban.status === 200 && unban.data.unbanned === true);
    const freshReg = await j('POST', '/api/v1/auth/register',
      { name: 'راكب من جديد', phone: rider3.phone });
    check('after unban the phone registers fresh (new account, old one gone)',
      freshReg.status === 201 && freshReg.data.rider.id !== rider3.id,
      JSON.stringify(freshReg.data).slice(0, 200));
    check('unban of a not-banned phone -> 404',
      (await j('POST', '/api/v1/admin/rider-phone-bans/01022220003/unban', {}, adminH)).status === 404);
    const audit2 = await j('GET', '/api/v1/admin/audit?limit=100', undefined, adminH);
    check('unban is audited',
      audit2.data.audit.some((a) => a.action === 'rider_phone.unban' &&
        a.payload.phone === rider3.phone));

    console.log(`\n${pass} passed, ${fail} failed`);
    if (fail) process.exitCode = 1;
  } finally {
    await shutdown();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
