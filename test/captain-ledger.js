// Captain monthly earnings ledger (Saleh): each Cairo calendar month
// closes into an archive card, the current month counts fresh; a month
// shows days worked, per-trip date/time + fare, trip count, totals,
// penalty cash collected from riders as separate lines, and the
// subscription credit offset/balance for next month. Own token only
// (IDOR: another captain / rider / admin / no token never see it), and
// there is NO server delete/reset — hiding entries is local to the
// captain's view («الحذف من عندك بس، الإدارة محتفظة بسجلاتها»).
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

const PORT = 34581;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-ledger-test-'));
const dbPath = join(tmp, 'test.db');
const env = { ...process.env, PORT: String(PORT), DB_PATH: dbPath,
  REQUIRE_AUTH: 'true', ALLOW_DEV_OTP: 'false', REQUIRE_PASSWORD: 'false',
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

// Cairo calendar helpers (the ledger month is the captain's month).
const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo',
  year: 'numeric', month: '2-digit', day: '2-digit' });
function cairoKey(ms) {
  const p = {};
  for (const x of fmt.formatToParts(new Date(ms))) p[x.type] = x.value;
  return `${p.year}-${p.month}`;
}
function cairoOffsetMs(ms) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Africa/Cairo', hourCycle: 'h23', year: 'numeric',
    month: '2-digit', day: '2-digit', hour: '2-digit',
    minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms));
  const p = {}; for (const x of parts) p[x.type] = +x.value;
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
    - Math.floor(ms / 1000) * 1000;
}
// Instant of a Cairo wall-clock time, as ISO (UTC) for DB stamps.
function cairoIso(y, m, d, h = 12, min = 0) {
  const guess = Date.UTC(y, m - 1, d, h, min);
  return new Date(guess - cairoOffsetMs(guess)).toISOString();
}

async function makeCaptain(name, phone) {
  const reg = await j('POST', '/api/v1/drivers/register',
    { name, phone, vehicle_type: 'tuk-tuk', tier: 'unverified',
      documents: {} });
  const id = reg.data.driver.id;
  await j('POST', `/api/v1/admin/drivers/${id}/approve`, {}, adminH);
  return { id, token: reg.data.token, h: bearer(reg.data.token) };
}

async function main() {
  console.log('Buraq captain ledger test');
  const child = spawn('node', ['src/server.js'],
    { env, cwd: new URL('..', import.meta.url).pathname,
      stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { up = (await fetch(BASE + '/health')).ok; } catch { /* retry */ }
      if (!up) await sleep(200);
    }
    check('server starts', up, logs.slice(-300));

    const cap1 = await makeCaptain('كابتن دفتر', '01033330001');
    const cap2 = await makeCaptain('كابتن تاني', '01033330002');
    const riderReg = await j('POST', '/api/v1/auth/register',
      { name: 'راكب', phone: '01133330001' });
    const rider = { id: riderReg.data.rider.id,
      h: bearer(riderReg.data.token) };

    const nowKey = cairoKey(Date.now());
    const [cy, cm] = nowKey.split('-').map(Number);
    const past = cm === 1 ? { y: cy - 1, m: 12 } : { y: cy, m: cm - 1 };
    const pastKey = `${past.y}-${String(past.m).padStart(2, '0')}`;

    // Seed history directly (completed trips + collected penalties) in
    // two Cairo months, incl. a boundary trip at 00:30 Cairo on day 1
    // of the current month (still the past month in UTC).
    const db = new DatabaseSync(dbPath);
    const insTrip = db.prepare(`INSERT INTO trips
      (id, kind, rider_id, vehicle_type_key, status, from_name, to_name,
       fare, payable_egp, driver_id, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
    const trip = (driver, status, fare, payable, iso) => {
      const id = randomUUID();
      insTrip.run(id, 'ride', rider.id, 'tuk-tuk', status, 'السوق',
        'المحطة', fare, payable, driver, iso, iso);
      return id;
    };
    const a = trip(cap1.id, 'completed', 50, 50, cairoIso(past.y, past.m, 15, 10));
    trip(cap1.id, 'completed', 80, 70, cairoIso(past.y, past.m, 15, 18)); // coupon: payable wins
    trip(cap1.id, 'completed', 30, 30, cairoIso(past.y, past.m, 16, 9));
    trip(cap1.id, 'cancelled', 999, 999, cairoIso(past.y, past.m, 16, 20));
    const boundary = trip(cap1.id, 'completed', 40, 40, cairoIso(cy, cm, 1, 0, 30));
    const todayTrip = trip(cap1.id, 'completed', 60, 60, new Date().toISOString());
    const otherTrip = trip(cap2.id, 'completed', 999, 999, new Date().toISOString());
    const insPen = db.prepare(`INSERT INTO rider_penalties
      (id, rider_id, source_trip_id, attached_trip_id, fare_egp,
       amount_egp, status, kind, collected_by_driver_id, collected_at,
       subscription_credit_egp, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const penPast = randomUUID(), penNow = randomUUID();
    insPen.run(penPast, rider.id, randomUUID(), a, 100, 25, 'collected',
      'scheduled_cancel', cap1.id, cairoIso(past.y, past.m, 15, 10, 5),
      25, cairoIso(past.y, past.m, 15, 10, 5), cairoIso(past.y, past.m, 15, 10, 5));
    insPen.run(penNow, rider.id, randomUUID(), todayTrip, 40, 10,
      'collected', 'immediate_cancel', cap1.id,
      new Date().toISOString(), 10, new Date().toISOString(),
      new Date().toISOString());
    db.prepare('UPDATE drivers SET subscription_credit_egp=35 WHERE id=?')
      .run(cap1.id);
    db.close();

    await j('PUT', '/api/v1/admin/app-config',
      { captain: { subscription_amount_egp: 100 } }, adminH);

    // --- ledger shape: archive month + fresh current month ---
    const r = await j('GET', '/api/v1/drivers/me/ledger', undefined, cap1.h);
    check('ledger 200 for own captain token', r.status === 200,
      JSON.stringify(r.data).slice(0, 200));
    const L = r.data.ledger || {};
    check('time zone is Africa/Cairo', L.time_zone === 'Africa/Cairo');
    check('current month key', L.current_month === nowKey, L.current_month);
    const cur = (L.months || []).find((m) => m.month === nowKey);
    const arc = (L.months || []).find((m) => m.month === pastKey);
    check('past month is a closed archive card', !!arc && arc.closed === true
      && arc.is_current === false, JSON.stringify(arc).slice(0, 200));
    check('current month is open/fresh', !!cur && cur.is_current === true
      && cur.closed === false);
    check('months sorted newest first',
      L.months[0].month === nowKey && L.months[1].month === pastKey);
    check('archive: 3 trips (cancelled excluded), fare 150 (payable wins)',
      arc.trip_count === 3 && arc.fare_total_egp === 150,
      JSON.stringify(arc).slice(0, 250));
    check('archive: days worked = 2 with dates',
      arc.days_worked === 2 && arc.work_dates.length === 2
      && arc.work_dates[0].endsWith('-15') && arc.work_dates[1].endsWith('-16'),
      JSON.stringify(arc.work_dates));
    check('archive: penalty line 25 collected, credit earned 25',
      arc.penalty_count === 1 && arc.penalties_collected_egp === 25
      && arc.subscription_credit_earned_egp === 25);
    check('archive: cash collected = fares + penalty = 175',
      arc.cash_collected_egp === 175);
    const arcTrips = arc.entries.filter((e) => e.entry_type === 'trip');
    const arcPens = arc.entries.filter((e) => e.entry_type === 'penalty');
    check('archive entries: per-trip date/time + fare present',
      arcTrips.length === 3 && arcTrips.every((e) => e.at && e.date
        && e.fare_egp > 0 && e.from_name && e.to_name));
    check('archive penalty entry is a separate labelled line',
      arcPens.length === 1 && arcPens[0].penalty_egp === 25
      && arcPens[0].subscription_credit_egp === 25
      && arcPens[0].trip_id === a);
    check('boundary trip (00:30 Cairo day 1) counts in CURRENT month',
      cur.entries.some((e) => e.trip_id === boundary)
      && !arc.entries.some((e) => e.trip_id === boundary));
    check('current month counts fresh: 2 trips, fare 100 (not archive)',
      cur.trip_count === 2 && cur.fare_total_egp === 100,
      JSON.stringify(cur).slice(0, 250));
    check('current penalty 10 + credit 10, cash 110',
      cur.penalties_collected_egp === 10
      && cur.subscription_credit_earned_egp === 10
      && cur.cash_collected_egp === 110);
    check('totals across months', L.totals.trip_count === 5
      && L.totals.fare_total_egp === 250
      && L.totals.penalties_collected_egp === 35);
    check('local-delete honest note shipped',
      L.local_delete_note_ar === 'الحذف من عندك بس، الإدارة محتفظة بسجلاتها');

    // --- subscription offset / balance for next month ---
    const S = L.subscription || {};
    check('subscription: balance 35, monthly 100, offset 35, due 65',
      S.credit_balance_egp === 35 && S.monthly_amount_egp === 100
      && S.offset_next_month_egp === 35 && S.due_next_month_egp === 65
      && S.credit_after_next_month_egp === 0
      && S.carries_to_next_month_egp === 35, JSON.stringify(S));
    await j('PUT', '/api/v1/admin/app-config',
      { captain: { subscription_amount_egp: 30 } }, adminH);
    const r30 = await j('GET', '/api/v1/drivers/me/ledger', undefined, cap1.h);
    const S30 = r30.data.ledger.subscription;
    check('credit bigger than price: offset 30, due 0, leftover 5 carries',
      S30.offset_next_month_egp === 30 && S30.due_next_month_egp === 0
      && S30.credit_after_next_month_egp === 5, JSON.stringify(S30));
    await j('PUT', '/api/v1/admin/app-config',
      { captain: { subscription_amount_egp: null } }, adminH);
    const rNull = await j('GET', '/api/v1/drivers/me/ledger', undefined, cap1.h);
    const SN = rNull.data.ledger.subscription;
    check('price unset: no invented price, balance 35 carries',
      SN.monthly_amount_egp === null && SN.offset_next_month_egp === null
      && SN.due_next_month_egp === null
      && SN.carries_to_next_month_egp === 35, JSON.stringify(SN));
    await j('PUT', '/api/v1/admin/app-config',
      { captain: { subscription_amount_egp: 100 } }, adminH);

    // --- month detail + empty month + invalid month ---
    const det = await j('GET', `/api/v1/drivers/me/ledger/${pastKey}`,
      undefined, cap1.h);
    check('month detail returns the archive month',
      det.status === 200 && det.data.month.trip_count === 3
      && det.data.month.days_worked === 2);
    const empty = await j('GET', '/api/v1/drivers/me/ledger/2020-01',
      undefined, cap1.h);
    check('empty month: honest zeros, no entries',
      empty.status === 200 && empty.data.month.trip_count === 0
      && empty.data.month.fare_total_egp === 0
      && empty.data.month.days_worked === 0
      && empty.data.month.entries.length === 0);
    const bad1 = await j('GET', '/api/v1/drivers/me/ledger/2026-13',
      undefined, cap1.h);
    const bad2 = await j('GET', '/api/v1/drivers/me/ledger/abc',
      undefined, cap1.h);
    check('invalid month rejected 400', bad1.status === 400
      && bad2.status === 400);
    const cap2Ledger = await j('GET', '/api/v1/drivers/me/ledger',
      undefined, cap2.h);
    const cap2Cur = cap2Ledger.data.ledger.months
      .find((m) => m.month === nowKey);
    check('captain with no past work still gets fresh current month',
      cap2Cur && cap2Cur.trip_count === 1
      && cap2Ledger.data.ledger.months.length === 1);

    // --- IDOR: own token only, request can never name another captain ---
    const idor = await j('GET',
      `/api/v1/drivers/me/ledger?driver_id=${cap1.id}`, undefined, cap2.h);
    const idorText = JSON.stringify(idor.data);
    check('IDOR: other captain + driver_id param still gets ONLY his own',
      idor.status === 200 && idor.data.ledger.totals.trip_count === 1
      && idorText.includes(otherTrip) && !idorText.includes(boundary)
      && !idorText.includes(penPast));
    const byId = await j('GET', `/api/v1/drivers/${cap1.id}/ledger`,
      undefined, cap2.h);
    check('IDOR: /drivers/:id/ledger does not leak (not 200, no data)',
      byId.status !== 200 && !JSON.stringify(byId.data).includes(boundary));
    const riderTry = await j('GET', '/api/v1/drivers/me/ledger',
      undefined, rider.h);
    const adminTry = await j('GET', '/api/v1/drivers/me/ledger',
      undefined, adminH);
    const noTok = await j('GET', '/api/v1/drivers/me/ledger');
    check('rider/admin/no-token refused',
      riderTry.status === 403 && adminTry.status === 403
      && [401, 403].includes(noTok.status),
      `${riderTry.status}/${adminTry.status}/${noTok.status}`);

    // --- no server delete/reset: local hiding cannot erase truth ---
    const delEntry = await j('DELETE',
      `/api/v1/drivers/me/ledger/${pastKey}`, {}, cap1.h);
    const delAll = await j('DELETE', '/api/v1/drivers/me/ledger', {}, cap1.h);
    const resetTry = await j('POST', '/api/v1/drivers/me/ledger/reset',
      {}, cap1.h);
    check('no delete/reset endpoint exists (404s)',
      delEntry.status === 404 && delAll.status === 404
      && resetTry.status === 404,
      `${delEntry.status}/${delAll.status}/${resetTry.status}`);
    const after = await j('GET', '/api/v1/drivers/me/ledger',
      undefined, cap1.h);
    check('server ledger unchanged after delete/reset attempts',
      after.data.ledger.totals.trip_count === 5
      && after.data.ledger.totals.fare_total_egp === 250
      && after.data.ledger.subscription.credit_balance_egp === 35);
    const adminPens = await j('GET', '/api/v1/admin/penalties',
      undefined, adminH);
    check('admin still holds both collected penalty records',
      (adminPens.data.penalties || [])
        .filter((p) => [penPast, penNow].includes(p.id)).length === 2);

    // --- renewal consumes the credit exactly as the ledger promised ---
    const renew = await j('POST',
      `/api/v1/admin/drivers/${cap1.id}/subscription`,
      { months: 1 }, adminH);
    check('renewal: credit applied 35, due 65',
      renew.data.subscription_credit_applied_egp === 35
      && renew.data.amount_due_egp === 65,
      JSON.stringify(renew.data).slice(0, 250));
    const afterRenew = await j('GET', '/api/v1/drivers/me/ledger',
      undefined, cap1.h);
    check('ledger balance is 0 after renewal, history intact',
      afterRenew.data.ledger.subscription.credit_balance_egp === 0
      && afterRenew.data.ledger.totals.penalties_collected_egp === 35);
  } finally {
    child.kill();
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
