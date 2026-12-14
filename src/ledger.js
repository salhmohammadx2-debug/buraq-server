// Captain monthly earnings ledger (Saleh, 2026-12-14).
//
// Each calendar month (Africa/Cairo — the captain's own month, not UTC)
// closes into an archive card; the current month always counts fresh
// from zero. A month shows: days worked, every completed trip with its
// date/time and the cash fare actually earned, trip count and totals,
// penalty cash collected from riders (separate lines — that money is
// the admin's, credited against the captain's subscription, never fare
// earnings), and the subscription credit balance that offsets next
// month's subscription.
//
// Server truth only: completed trips + collected penalties from the DB.
// The captain app may hide/delete entries from HIS OWN view locally
// («الحذف من عندك بس، الإدارة محتفظة بسجلاتها») — there is deliberately
// NO delete/reset endpoint here, so nothing a captain taps can erase
// the admin/server financial record. Own token only: the driver id
// always comes from the auth token, never from the request (IDOR-safe).
import { row, all } from './db.js';

export const LEDGER_TIME_ZONE = 'Africa/Cairo';
const MAX_ENTRIES = 2000; // newest entries shipped; summaries stay exact
const round2 = (n) => +Number(n || 0).toFixed(2);

const cairoFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: LEDGER_TIME_ZONE, year: 'numeric', month: '2-digit',
  day: '2-digit',
});

// SQLite stamps are UTC ('YYYY-MM-DD HH:MM:SS') or ISO with Z.
export function parseStampMs(raw) {
  const v = String(raw || '');
  if (!v) return null;
  const ms = new Date(/Z$|[+-]\d\d:?\d\d$/.test(v)
    ? v : v.replace(' ', 'T') + 'Z').getTime();
  return Number.isFinite(ms) ? ms : null;
}
// Cairo calendar parts for an instant: { key:'2026-12', date:'2026-12-14' }
export function cairoParts(ms) {
  const parts = {};
  for (const p of cairoFmt.formatToParts(new Date(ms))) {
    if (p.type !== 'literal') parts[p.type] = p.value;
  }
  return { year: +parts.year, month: +parts.month, day: +parts.day,
    key: `${parts.year}-${parts.month}`,
    date: `${parts.year}-${parts.month}-${parts.day}` };
}
export function currentMonthKey(now = Date.now()) {
  return cairoParts(now).key;
}
export function validMonthKey(k) {
  if (typeof k !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(k)) {
    return false;
  }
  const y = +k.slice(0, 4);
  return y >= 2020 && y <= 2100;
}

function tripEntry(t) {
  const ms = parseStampMs(t.updated_at) ?? parseStampMs(t.created_at);
  if (ms == null) return null;
  const c = cairoParts(ms);
  // Cash actually earned: payable (after coupon/free) wins, like
  // driverEarnings; agreed shipping price next, then the fare.
  const fare = round2(t.payable_egp ?? t.fare ?? t.agreed_price ?? 0);
  return { id: `trip:${t.id}`, entry_type: 'trip', trip_id: t.id,
    kind: t.kind, at: new Date(ms).toISOString(),
    month: c.key, date: c.date,
    from_name: t.from_name || '', to_name: t.to_name || '',
    fare_egp: fare,
    gross_fare_egp: t.fare == null ? null : round2(t.fare),
    discount_egp: t.discount_egp == null ? null : round2(t.discount_egp),
    free_trip: !!t.free_trip,
    vehicle_type_key: t.vehicle_type_key || '' };
}
function penaltyEntry(p) {
  const ms = parseStampMs(p.collected_at) ?? parseStampMs(p.updated_at);
  if (ms == null) return null;
  const c = cairoParts(ms);
  const attached = p.attached_trip_id
    ? row('SELECT kind, from_name, to_name FROM trips WHERE id=?',
        p.attached_trip_id) : null;
  return { id: `penalty:${p.id}`, entry_type: 'penalty',
    penalty_id: p.id, trip_id: p.attached_trip_id ?? null,
    kind: p.kind || 'scheduled_cancel',
    transaction_type: attached ? attached.kind : null,
    at: new Date(ms).toISOString(), month: c.key, date: c.date,
    from_name: attached?.from_name || '', to_name: attached?.to_name || '',
    // Collected from the rider in cash; credited to the subscription.
    penalty_egp: round2(p.amount_egp),
    subscription_credit_egp: round2(
      p.subscription_credit_egp ?? p.amount_egp) };
}

function emptyMonth(key, nowKey) {
  return { month: key, year: +key.slice(0, 4), month_number: +key.slice(5, 7),
    is_current: key === nowKey,
    closed: key < nowKey, // past month = closed archive card
    days_worked: 0, work_dates: [], trip_count: 0,
    fare_total_egp: 0, penalty_count: 0, penalties_collected_egp: 0,
    subscription_credit_earned_egp: 0, cash_collected_egp: 0,
    entries: [], entries_truncated: false };
}

export function driverLedger(driver, subscription, now = Date.now()) {
  const nowKey = currentMonthKey(now);
  const trips = all(`SELECT * FROM trips
    WHERE driver_id=? AND status='completed' ORDER BY updated_at DESC`,
    driver.id);
  const penalties = all(`SELECT * FROM rider_penalties
    WHERE collected_by_driver_id=? AND status='collected'
    ORDER BY collected_at DESC`, driver.id);
  const entries = [...trips.map(tripEntry), ...penalties.map(penaltyEntry)]
    .filter(Boolean)
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));

  const months = new Map();
  const get = (key) => {
    if (!months.has(key)) months.set(key, emptyMonth(key, nowKey));
    return months.get(key);
  };
  get(nowKey); // current month always present, even empty/fresh
  const workDates = new Map();
  for (const e of entries) {
    const m = get(e.month);
    if (e.entry_type === 'trip') {
      m.trip_count++;
      m.fare_total_egp = round2(m.fare_total_egp + e.fare_egp);
      if (!workDates.has(e.month)) workDates.set(e.month, new Set());
      workDates.get(e.month).add(e.date);
    } else {
      m.penalty_count++;
      m.penalties_collected_egp = round2(
        m.penalties_collected_egp + e.penalty_egp);
      m.subscription_credit_earned_egp = round2(
        m.subscription_credit_earned_egp + e.subscription_credit_egp);
    }
  }
  let shipped = 0;
  for (const e of entries) {
    const m = months.get(e.month);
    if (shipped < MAX_ENTRIES) { m.entries.push(e); shipped++; }
    else m.entries_truncated = true;
  }
  const monthList = [...months.values()]
    .sort((a, b) => (a.month < b.month ? 1 : -1));
  for (const m of monthList) {
    m.work_dates = [...(workDates.get(m.month) || [])].sort();
    m.days_worked = m.work_dates.length;
    // Cash that entered his hand that month: his fares + penalty cash
    // he collected for the admin (labelled apart in the app).
    m.cash_collected_egp = round2(
      m.fare_total_egp + m.penalties_collected_egp);
  }

  // Subscription offset for NEXT month: penalty credit balance first,
  // the rest is due; leftover credit keeps carrying forward. When the
  // admin has not set a monthly price yet, no price is invented — the
  // balance simply carries.
  const sub = subscription || {};
  const creditBalance = round2(
    sub.subscription_credit_balance_egp ?? driver.subscription_credit_egp);
  const monthly = sub.monthly_amount_egp ?? null;
  const offsetNext = monthly === null ? null
    : round2(Math.min(creditBalance, monthly));
  const subscriptionBlock = {
    status: sub.status || 'none', plan: sub.plan || 'none',
    expires_at: sub.expires_at || null,
    monthly_amount_egp: monthly, price_set: monthly !== null,
    credit_balance_egp: creditBalance,
    subscription_credit_balance_egp: creditBalance,
    offset_next_month_egp: offsetNext,
    due_next_month_egp: monthly === null ? null
      : round2(Math.max(monthly - creditBalance, 0)),
    credit_after_next_month_egp: monthly === null ? creditBalance
      : round2(Math.max(creditBalance - monthly, 0)),
    carries_to_next_month_egp: creditBalance,
  };

  const totals = monthList.reduce((t, m) => ({
    trip_count: t.trip_count + m.trip_count,
    fare_total_egp: round2(t.fare_total_egp + m.fare_total_egp),
    penalty_count: t.penalty_count + m.penalty_count,
    penalties_collected_egp: round2(
      t.penalties_collected_egp + m.penalties_collected_egp),
    subscription_credit_earned_egp: round2(
      t.subscription_credit_earned_egp
        + m.subscription_credit_earned_egp),
  }), { trip_count: 0, fare_total_egp: 0, penalty_count: 0,
    penalties_collected_egp: 0, subscription_credit_earned_egp: 0 });

  return { time_zone: LEDGER_TIME_ZONE, current_month: nowKey,
    months: monthList, totals, subscription: subscriptionBlock,
    currency: 'EGP', payment: 'cash',
    local_delete_note_ar:
      'الحذف من عندك بس، الإدارة محتفظة بسجلاتها' };
}

export function driverLedgerMonth(driver, subscription, key,
    now = Date.now()) {
  const ledger = driverLedger(driver, subscription, now);
  const found = ledger.months.find((m) => m.month === key);
  return { time_zone: ledger.time_zone, current_month: ledger.current_month,
    month: found || emptyMonth(key, ledger.current_month),
    subscription: ledger.subscription, currency: 'EGP', payment: 'cash',
    local_delete_note_ar: ledger.local_delete_note_ar };
}

export function registerLedgerRoutes(route, ctx) {
  const { driverFromAuth, subscriptionView } = ctx;
  const own = (auth) => {
    const d = driverFromAuth(auth);
    return d || null;
  };
  // Own ledger only — any driver_id in the request is ignored, the
  // token decides whose ledger this is.
  const ledgerRoute = (req, params, body, auth) => {
    const d = own(auth);
    if (!d) return { status: 403, error: 'driver_token_required' };
    return { ledger: driverLedger(d, subscriptionView(d)) };
  };
  route('GET', '/api/v1/drivers/me/ledger', ledgerRoute);
  route('GET', '/api/v1/drivers/me/earnings/ledger', ledgerRoute);
  route('GET', '/api/v1/drivers/me/ledger/:month',
    (req, params, body, auth) => {
      const d = own(auth);
      if (!d) return { status: 403, error: 'driver_token_required' };
      if (!validMonthKey(params.month)) {
        return { status: 400, error: 'month_invalid',
          note: 'Use YYYY-MM, e.g. 2026-12.' };
      }
      return driverLedgerMonth(d, subscriptionView(d), params.month);
    });
}
