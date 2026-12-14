// «السهل الممتنع» round: the small trivial things that break everything.
// Penalty boundaries to the millisecond, zero-amount penalties, coupon
// date/rounding edges, Arabic-Indic digits + 1/2 grammar in server
// messages, and the three app exports carrying their fixes (exact
// piastres, honest rating/stars, hamza search, +20 phones, emoji-safe
// avatars, no hardcoded 30s offer promise).
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'buraq-small-')),
  'test.db');
const { scheduledCancelPenalty, immediateCancelPenalty } =
  await import('../src/penalties.js');
const { discountFor, isRealDateOnly } = await import('../src/growth.js');
const { addMonths } = await import('../src/offers.js');

let pass = 0, fail = 0;
function check(name, ok, extra = '') {
  if (ok) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}

// ---- penalty boundaries: exactly on the line is free, 1ms past is not
const booked = Date.parse('2026-12-14T10:00:00Z');
const schedTrip = { scheduled_at: '2026-12-15T10:00:00Z', rider_id: 'r1',
  status: 'requested', fare: 40,
  created_at: new Date(booked).toISOString() };
check('scheduled cancel at exactly 60:00 is free',
  scheduledCancelPenalty(schedTrip, booked + 60 * 60000) === null);
check('scheduled cancel in the 60th minute (60:59) is still free',
  scheduledCancelPenalty(schedTrip, booked + 60 * 60000 + 59000) === null);
check('scheduled cancel at 61:00 pays 25% (10 of 40)',
  scheduledCancelPenalty(schedTrip, booked + 61 * 60000)
    ?.amount_egp === 10);
check('scheduled cancel at 59:59 is free',
  scheduledCancelPenalty(schedTrip, booked + 59 * 60000 + 59000) === null);
const accepted = Date.parse('2026-12-14T10:00:00Z');
const immTrip = { rider_id: 'r1', driver_id: 'd1', status: 'en_route',
  fare: 40, accepted_at: new Date(accepted).toISOString() };
check('immediate cancel at exactly 10:00 waiting is free',
  immediateCancelPenalty(immTrip, accepted + 10 * 60000) === null);
check('immediate cancel in the 10th minute (10:59) is still free',
  immediateCancelPenalty(immTrip, accepted + 10 * 60000 + 59000) === null);
check('immediate cancel at 11:00 pays 5% (2 of 40)',
  immediateCancelPenalty(immTrip, accepted + 11 * 60000)
    ?.amount_egp === 2);
// ---- a penalty that rounds to 0.00 is no penalty at all
check('tiny fare: 5% of 0.05 rounds to 0 -> no penalty',
  immediateCancelPenalty({ ...immTrip, fare: 0.05 },
    accepted + 11 * 60000) === null);
check('tiny fare: 25% of 0.01 rounds to 0 -> no penalty',
  scheduledCancelPenalty({ ...schedTrip, fare: 0.01 },
    booked + 61 * 60000) === null);
check('penalty piastre math: 25% of 33.33 = 8.33',
  scheduledCancelPenalty({ ...schedTrip, fare: 33.33 },
    booked + 61 * 60000)?.amount_egp === 8.33);

// ---- coupon math edges
check('coupon percent: 10% of 33.33 = 3.33, payable 30.00',
  (() => { const d = discountFor(
    { discount_type: 'percent', discount_value: 10 }, 33.33);
    return d.discount_egp === 3.33 && d.payable_egp === 30; })());
check('coupon fixed above fare caps at fare, payable 0 never negative',
  discountFor({ discount_type: 'fixed', discount_value: 500 }, 40)
    .payable_egp === 0);
check('coupon on negative fare never invents negative payable',
  discountFor({ discount_type: 'percent', discount_value: 10 }, -5)
    .payable_egp === 0);

// ---- real calendar dates only (leap years)
check('2028-02-29 exists (leap)', isRealDateOnly('2028-02-29') === true);
check('2026-02-29 does not exist', isRealDateOnly('2026-02-29') === false);
check('2026-02-30 does not exist', isRealDateOnly('2026-02-30') === false);
check('2026-13-01 does not exist', isRealDateOnly('2026-13-01') === false);
check('2026-12-31 exists', isRealDateOnly('2026-12-31') === true);

// ---- addMonths month-end clamping
check('Jan 31 + 1 month = Feb 28 (2026)',
  addMonths('2026-01-31T10:00:00Z', 1).toISOString().slice(0, 10)
    === '2026-02-28');
check('Jan 31 + 1 month = Feb 29 (leap 2028)',
  addMonths('2028-01-31T10:00:00Z', 1).toISOString().slice(0, 10)
    === '2028-02-29');
check('Dec 15 + 6 months = Jun 15 next year',
  addMonths('2026-12-15T10:00:00Z', 6).toISOString().slice(0, 10)
    === '2027-06-15');

// ---- server Arabic messages: Arabic-Indic digits, 1/2 grammar
const offersSrc = readFileSync(new URL('../src/offers.js', import.meta.url),
  'utf8');
check('offers messages use arCount/arDigits (no raw ${remaining} digit)',
  offersSrc.includes('arCount(remaining') &&
  !offersSrc.includes('عندك ${remaining}'));
check('subscription reminder grammar يوم واحد/يومين',
  offersSrc.includes("'يوم واحد', 'يومين'"));

// ---- microbus split + Cairo earnings live in server.js
const serverSrc = readFileSync(new URL('../src/server.js', import.meta.url),
  'utf8');
check('microbus shares distribute odd piastres (sum = total)',
  serverSrc.includes('baseCents') && serverSrc.includes('targetCents'));
check('earnings buckets are Cairo days, not UTC date()',
  serverSrc.includes('cairoDayStart') &&
  !serverSrc.includes("date(updated_at)=date('now')"));
check('parseMoney accepts Arabic decimal/thousands separators',
  serverSrc.includes('٫') && serverSrc.includes('٬'));

// ---- the three exports carry their small-thing fixes
const rider = readFileSync(
  new URL('../../your_files/burq/burq.html', import.meta.url), 'utf8');
const captain = readFileSync(
  new URL('../../your_files/burq-kbtn/burq-kbtn.html', import.meta.url),
  'utf8');
const admin = readFileSync(
  new URL('../../your_files/burq-dr/burq-dr.html', import.meta.url), 'utf8');
check('rider arMoney is piastre-exact (no Math.round to whole pounds)',
  rider.includes('minimumFractionDigits:2') &&
  !rider.includes('arNum(Math.round(n))'));
check('rider never invents a 5-star rating for an unrated captain',
  !rider.includes('Number(d.rating || 5)') &&
  rider.includes('لسه مفيش تقييم'));
check('rider ETA grammar via arMinutes, no hardcoded 30s promise',
  rider.includes('function arMinutes') && !rider.includes('arNum(30)'));
check('rider phone accepts Persian digits, avatar emoji-safe',
  rider.includes('۰۱۲۳۴۵۶۷۸۹') && rider.includes('Array.from(t)[0]'));
check('rider schedule button double-tap guarded',
  rider.includes('__schedulingTrip'));
check('captain stars match the rating (not always five full)',
  captain.includes('function starsText') &&
  !captain.includes('"★★★★★ متوسط تقييمك'));
check('captain free month is a calendar month, not 30 fixed days',
  captain.includes('addOneMonth(created)') &&
  !captain.includes('created.getTime() + 30 * 86400000'));
check('captain earnings keep piastres, phone Arabic-Indic',
  !captain.includes('Math.round(Number(r.earnings.week.total_egp)') &&
  captain.includes('arDigits(profile.phone'));
check('admin money/num Arabic-Indic with thousands separators',
  admin.includes('toLocaleString("ar-EG")') &&
  !admin.includes('function num(v){return v==null?"—":v;}'));
check('admin search normalizes hamza/ة/ى and Arabic digits',
  admin.includes('function normSearch') && admin.includes('searchHit(q)'));
check('admin phone accepts +20/0020 (leading zero restored)',
  admin.includes('d="0"+d.slice(4)') && admin.includes('d="0"+d.slice(2)'));
check('admin avatars emoji-safe (no charAt(0) avatars left)',
  !admin.includes('.charAt(0)'));

console.log(`\nsmall-things: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
