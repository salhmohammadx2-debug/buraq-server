// Captain application approval + vehicle-change requests (Saleh's order):
// register = pending application, app locked until admin approves; reject
// locks with reason + reapply; vehicle change keeps current vehicle until
// admin decides. Runs under REQUIRE_AUTH=true (Saleh's phone config).
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 34570;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-apps-test-'));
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
const adminH = bearer('test-admin-token');

async function main() {
  console.log('Buraq captain applications test');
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
    check('server starts', up, logs.slice(-300));

    // --- pending -> approve -> online ---
    const cap = await j('POST', '/api/v1/drivers/register', {
      name: 'كابتن طلب', phone: '01011112222', vehicle_type: 'tuk-tuk', tier: 'unverified',
      documents: { vehicle_photos: [{ name: 'front.jpg', type: 'image/jpeg', size: 12345 }] },
    });
    check('register returns pending application', cap.status === 201 &&
      cap.data.driver.status === 'pending' && !!cap.data.token, JSON.stringify(cap.data).slice(0, 200));
    const capId = cap.data.driver.id, capH = bearer(cap.data.token);
    const st1 = await j('GET', '/api/v1/drivers/me/status', undefined, capH);
    check('me/status shows pending', st1.status === 200 && st1.data.status === 'pending');
    const stNoTok = await j('GET', '/api/v1/drivers/me/status');
    check('me/status without token is 401', stNoTok.status === 401);
    const onPending = await j('POST', `/api/v1/drivers/${capId}/online`,
      { online: true, lat: 25.916, lng: 32.7635 }, capH);
    check('pending cannot go online', onPending.status === 403 && onPending.data.error === 'account_pending');
    const locPending = await j('PUT', `/api/v1/drivers/${capId}/location`,
      { lat: 25.916, lng: 32.7635, online: false }, capH);
    check('pending cannot publish location', locPending.status === 403 && locPending.data.error === 'account_pending');
    const availPending = await j('GET', '/api/v1/availability?lat=25.916&lng=32.7635');
    check('pending not counted in availability',
      availPending.data.availability.find((a) => a.type === 'tuk-tuk').online_count === 0);
    const vcPending = await j('POST', '/api/v1/drivers/me/vehicle-change',
      { vehicle_type: 'motorcycle', tier: 'unverified' }, capH);
    check('pending cannot request vehicle change', vcPending.status === 403 && vcPending.data.error === 'account_pending');

    const queue1 = await j('GET', '/api/v1/admin/applications', undefined, adminH);
    check('admin queue lists pending application with documents metadata',
      queue1.status === 200 && queue1.data.counts.applications === 1 &&
      queue1.data.applications[0].id === capId &&
      queue1.data.applications[0].documents.vehicle_photos[0].name === 'front.jpg',
      JSON.stringify(queue1.data).slice(0, 250));
    const queueNoAdmin = await j('GET', '/api/v1/admin/applications', undefined, capH);
    check('applications queue is admin-only', queueNoAdmin.status === 403);
    const approve = await j('POST', `/api/v1/admin/drivers/${capId}/approve`, {}, adminH);
    check('admin approves -> approved, badge still separate (0)',
      approve.status === 200 && approve.data.driver.status === 'approved' && approve.data.driver.verified === 0);
    const approveAgain = await j('POST', `/api/v1/admin/drivers/${capId}/approve`, {}, adminH);
    check('double approve is 409 not_pending', approveAgain.status === 409 && approveAgain.data.error === 'not_pending');
    const st2 = await j('GET', '/api/v1/drivers/me/status', undefined, capH);
    check('me/status shows approved (app opens)', st2.data.status === 'approved');
    const onApproved = await j('POST', `/api/v1/drivers/${capId}/online`,
      { online: true, lat: 25.916, lng: 32.7635 }, capH);
    check('approved captain goes online', onApproved.status === 200 && onApproved.data.driver.online === 1);

    // --- vehicle change: submit -> keep current -> approve switches ---
    const vc = await j('POST', '/api/v1/drivers/me/vehicle-change', {
      vehicle_type: 'motorcycle', tier: 'verified', vehicle_model: 'هوجن', plate: 'ق ن ب 2222',
      documents: { license: { name: 'license.jpg', type: 'image/jpeg', size: 999 } },
      photos: [{ name: 'moto-front.jpg', type: 'image/jpeg', size: 2222 }],
    }, capH);
    check('vehicle change submitted pending', vc.status === 201 &&
      vc.data.vehicle_change.status === 'pending' &&
      vc.data.vehicle_change.from_vehicle_type_key === 'tuk-tuk' &&
      vc.data.vehicle_change.to_vehicle_type_key === 'motorcycle' &&
      vc.data.driver.vehicle_type_key === 'tuk-tuk', JSON.stringify(vc.data).slice(0, 250));
    const vcId = vc.data.vehicle_change.id;
    const vcDup = await j('POST', '/api/v1/drivers/me/vehicle-change',
      { vehicle_type: 'private-car', tier: 'unverified' }, capH);
    check('second pending vehicle change refused', vcDup.status === 409 && vcDup.data.error === 'vehicle_change_pending');
    const vcSame = await j('POST', '/api/v1/drivers/me/vehicle-change',
      { vehicle_type: 'tuk-tuk', tier: 'unverified' }, capH);
    check('same-type change refused (pending check order ok either way)',
      vcSame.status === 409 || vcSame.data.error === 'same_vehicle_type');
    const availBefore = await j('GET', '/api/v1/availability?lat=25.916&lng=32.7635');
    check('still counted as tuk-tuk while change pending',
      availBefore.data.availability.find((a) => a.type === 'tuk-tuk').online_count === 1 &&
      availBefore.data.availability.find((a) => a.type === 'motorcycle').online_count === 0);
    const queue2 = await j('GET', '/admin/applications', undefined, adminH);
    check('admin queue lists vehicle change with photos metadata',
      queue2.data.counts.vehicle_changes === 1 &&
      queue2.data.vehicle_changes[0].documents.photos[0].name === 'moto-front.jpg' &&
      queue2.data.vehicle_changes[0].driver_name === 'كابتن طلب');
    const vcApprove = await j('POST', `/api/v1/admin/vehicle-changes/${vcId}/approve`,
      { verified: true }, adminH);
    check('admin approves vehicle change -> type switched + badge granted',
      vcApprove.status === 200 && vcApprove.data.driver.vehicle_type_key === 'motorcycle' &&
      vcApprove.data.driver.tier === 'verified' && vcApprove.data.driver.verified === 1 &&
      vcApprove.data.vehicle_change.status === 'approved', JSON.stringify(vcApprove.data).slice(0, 250));
    const st3 = await j('GET', '/drivers/me/status', undefined, capH);
    check('me/status shows new vehicle type', st3.data.driver.vehicle_type_key === 'motorcycle');

    // --- vehicle change reject keeps current type ---
    const vc2 = await j('POST', '/api/v1/drivers/me/vehicle-change',
      { vehicle_type: 'private-car', tier: 'unverified', photos: [] }, capH);
    check('second vehicle change after decision allowed', vc2.status === 201);
    const vc2Reject = await j('POST', `/api/v1/admin/vehicle-changes/${vc2.data.vehicle_change.id}/reject`,
      { reason: 'الصور مش واضحة' }, adminH);
    check('admin rejects vehicle change with reason, type unchanged',
      vc2Reject.status === 200 && vc2Reject.data.vehicle_change.status === 'rejected' &&
      vc2Reject.data.vehicle_change.reject_reason === 'الصور مش واضحة' &&
      vc2Reject.data.driver.vehicle_type_key === 'motorcycle');
    const st4 = await j('GET', '/api/v1/drivers/me/status', undefined, capH);
    check('captain sees rejected vehicle change + reason',
      st4.data.vehicle_change.status === 'rejected' && st4.data.vehicle_change.reject_reason === 'الصور مش واضحة');

    // --- reject application -> locked -> reapply -> approve ---
    const capB = await j('POST', '/api/v1/drivers/register',
      { name: 'كابتن مرفوض', phone: '01133334444', vehicle_type: 'tricycle', tier: 'unverified' });
    const capBId = capB.data.driver.id, capBH = bearer(capB.data.token);
    const reject = await j('POST', `/api/v1/admin/drivers/${capBId}/reject`,
      { reason: 'صورة البطاقة ناقصة' }, adminH);
    check('admin rejects application with reason',
      reject.status === 200 && reject.data.driver.status === 'rejected' &&
      reject.data.driver.reject_reason === 'صورة البطاقة ناقصة');
    const stB = await j('GET', '/api/v1/drivers/me/status', undefined, capBH);
    check('rejected captain sees status + reason',
      stB.data.status === 'rejected' && stB.data.reject_reason === 'صورة البطاقة ناقصة');
    const onRejected = await j('POST', `/api/v1/drivers/${capBId}/online`,
      { online: true, lat: 25.916, lng: 32.7635 }, capBH);
    check('rejected cannot go online', onRejected.status === 403 && onRejected.data.error === 'account_rejected');
    const reapply = await j('POST', '/api/v1/drivers/register', {
      name: 'كابتن مرفوض', phone: '01133334444', vehicle_type: 'tricycle', tier: 'unverified',
      documents: { id_card: { name: 'id.jpg', type: 'image/jpeg', size: 555 } },
    });
    check('reapply returns same driver back to pending, reason cleared',
      reapply.status === 200 && reapply.data.driver.id === capBId &&
      reapply.data.driver.status === 'pending' && reapply.data.driver.reject_reason === '' &&
      reapply.data.reapplied === true, JSON.stringify(reapply.data).slice(0, 250));
    const approveB = await j('POST', `/api/v1/admin/drivers/${capBId}/approve`, {}, adminH);
    check('reapplied captain approved', approveB.status === 200 && approveB.data.driver.status === 'approved');
    const onB = await j('POST', `/api/v1/drivers/${capBId}/online`,
      { online: true, lat: 25.916, lng: 32.7635 }, bearer(reapply.data.token));
    check('reapplied+approved captain online', onB.status === 200 && onB.data.driver.online === 1);

    // Suspend/activate still work on approved captains
    const susp = await j('POST', `/api/v1/admin/drivers/${capBId}/suspend`, {}, adminH);
    check('suspend approved captain', susp.data.driver.status === 'suspended' && susp.data.driver.online === 0);
    const act = await j('POST', `/api/v1/admin/drivers/${capBId}/activate`, {}, adminH);
    check('activate returns to approved', act.data.driver.status === 'approved');
  } finally {
    child.kill('SIGTERM');
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
