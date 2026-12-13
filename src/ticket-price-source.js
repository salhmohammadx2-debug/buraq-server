// Metro fare monitoring — official source, admin approval before publish.
//
// Saleh approved (2026-12-13): daily check of the official Cairo
// Governorate metro ticket page, and NOTHING is published automatically.
// A detected change becomes a pending proposal (old -> new, source,
// fetched_at) that the admin approves or rejects in the admin app.
//
// Source (verified live 2026-12-13): HTML fare table at
//   https://www.cairo.gov.eg/en/governorate-services/transportation-services/metro/metro-tickets/
// First table: Distance | Public | Elderly/Military | Disabilities,
// rows "9 satations | 10 | 5 | 5" ... "39 stations | 20 | 10 | 5".
// We read ONLY the Public column. Subscriptions are not stored in Buraq,
// so they are not monitored. Train prices have no public official table
// (ENR booking flow only) and stay manual admin entry — never scraped.
//
// Politeness: one scheduled fetch per day + manual admin trigger,
// identifying User-Agent, hard timeout, response size cap.
export const METRO_FARE_SOURCE_URL =
  'https://www.cairo.gov.eg/en/governorate-services/transportation-services/metro/metro-tickets/';
export const METRO_FARE_SOURCE_NAME = 'محافظة القاهرة — أسعار تذاكر المترو';
const MAX_HTML_BYTES = 2 * 1024 * 1024;

export function ticketPriceAutoUpdateStatus(env = process.env) {
  return {
    connected: true,
    mode: 'daily_check_admin_approval',
    auto_publish: false,
    manual_admin_edit: true,
    metro_source_url: env.METRO_PRICE_SOURCE_URL || METRO_FARE_SOURCE_URL,
    metro_source_name: METRO_FARE_SOURCE_NAME,
    trains: 'manual_admin_only_no_public_official_table',
  };
}

function normalizeDigits(s) {
  return String(s)
    .replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d))
    .replace(/[۰-۹]/g, (d) => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d));
}
function cellText(html) {
  return normalizeDigits(html.replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&'))
    .replace(/\s+/g, ' ').trim();
}
function firstNumber(text) {
  const m = String(text).replace(/,/g, '').match(/\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : NaN;
}

// Parse the official fare table. Returns [{stations_to, price_egp}] or
// throws with a stable reason — corrupt/changed structure must fail loud,
// never guess. Validation: 2..8 tiers, stations strictly ascending
// 1..100, prices ascending 1..200 EGP.
export function parseMetroFareTable(html) {
  if (typeof html !== 'string' || !html) throw new Error('empty_html');
  const tables = html.match(/<table[\s\S]*?<\/table>/gi) || [];
  for (const table of tables) {
    const rows = (table.match(/<tr[\s\S]*?<\/tr>/gi) || []).map((r) =>
      (r.match(/<t[dh][\s\S]*?<\/t[dh]>/gi) || []).map(cellText));
    if (rows.length < 3) continue;
    const header = rows[0].join(' ').toLowerCase();
    if (!/public/.test(header) || !/(distance|station|محطة|مسافة)/.test(header)) continue;
    const publicCol = rows[0].findIndex((c) => /public|الجمهور|عامة/i.test(c));
    if (publicCol < 1) continue;
    const tiers = [];
    for (const cells of rows.slice(1)) {
      if (cells.length <= publicCol) continue;
      if (!/(station|satation|sation|محط)/i.test(cells[0])) continue;
      const stations = firstNumber(cells[0]);
      const price = firstNumber(cells[publicCol]);
      tiers.push({ stations_to: stations, price_egp: price });
    }
    if (tiers.length < 2 || tiers.length > 8) throw new Error('metro_tiers_count_invalid');
    for (let i = 0; i < tiers.length; i++) {
      const t = tiers[i];
      if (!Number.isInteger(t.stations_to) || t.stations_to < 1 || t.stations_to > 100) {
        throw new Error('metro_stations_invalid');
      }
      if (!Number.isFinite(t.price_egp) || t.price_egp < 1 || t.price_egp > 200) {
        throw new Error('metro_price_invalid');
      }
      if (i > 0) {
        if (t.stations_to <= tiers[i - 1].stations_to) throw new Error('metro_stations_not_ascending');
        if (t.price_egp < tiers[i - 1].price_egp) throw new Error('metro_prices_not_ascending');
      }
    }
    return tiers;
  }
  throw new Error('metro_fare_table_not_found');
}

export async function fetchMetroFares({ url, fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  const sourceUrl = url || process.env.METRO_PRICE_SOURCE_URL || METRO_FARE_SOURCE_URL;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(sourceUrl, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'Buraq/1.0 (metro fare daily check; admin-approved publishing)' },
      redirect: 'follow',
    });
    if (!res.ok) throw new Error(`source_http_${res.status}`);
    const html = await res.text();
    if (html.length > MAX_HTML_BYTES) throw new Error('source_too_large');
    return { tiers: parseMetroFareTable(html), source_url: sourceUrl,
      fetched_at: new Date().toISOString() };
  } finally {
    clearTimeout(timer);
  }
}
