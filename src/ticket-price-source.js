// Auto-update source for metro/train ticket prices — honest stub.
//
// Research (Dec 2026): there is NO stable, machine-readable, official public
// API/feed for Egypt metro fares or ENR train ticket prices.
//  - Cairo Metro (Egyptian Company for Metro Management & Operation)
//    publishes fares/subscriptions as human HTML pages only:
//    https://cairometro.gov.eg/en/bookings/3
//  - Fare changes are announced as press releases, e.g. State Information
//    Service: https://sis.gov.eg/en/media-center/news/railway-metro-ticket-prices-to-change-starting-friday/
//  - ENR prices exist only inside its booking flow (Egyptian nationals,
//    per route/date/class), not as a bulk tariff feed:
//    https://obs.enr.gov.eg/o-city/obs/enr/railway/en/booktickets?from=BENI+SUEF&to=CAIRO&trip=oneway&departure=2026-12-08&back=2026-12-09
//  - Cairo Governorate portal lists some train prices as an HTML table:
//    https://www.cairo.gov.eg/en/governorate-services/transportation-services/railway
// Scraping fragile HTML and auto-applying prices would risk silently
// publishing wrong fares, so — like the FCM scaffold — this is config-gated
// and honest: until a validated official machine-readable source exists and
// is configured, auto-update reports NOT CONNECTED and the update path is
// manual admin edit (PUT/PATCH /api/v1/admin/ticket-prices/...), which
// broadcasts ticket_prices_updated to the apps immediately.
//
// Config (environment only):
//   TICKET_PRICE_SOURCE_URL   future validated official feed URL (unset today)
export const TICKET_PRICE_RESEARCH_SOURCES = [
  'https://cairometro.gov.eg/en/bookings/3',
  'https://sis.gov.eg/en/media-center/news/railway-metro-ticket-prices-to-change-starting-friday/',
  'https://www.cairo.gov.eg/en/governorate-services/transportation-services/railway',
];

export function ticketPriceAutoUpdateStatus(env = process.env) {
  const configured = !!(env.TICKET_PRICE_SOURCE_URL && String(env.TICKET_PRICE_SOURCE_URL).trim());
  return {
    connected: false,
    configured,
    // Even a configured URL is not fetched until a parser for a validated
    // official feed exists — never scrape fragile HTML blindly.
    reason: configured
      ? 'source_not_validated'
      : 'no_stable_official_machine_readable_source',
    manual_admin_edit: true,
    research_sources: TICKET_PRICE_RESEARCH_SOURCES,
  };
}

// Attempting a refresh never fakes success and never changes prices.
export async function refreshTicketPricesFromSource(env = process.env) {
  const status = ticketPriceAutoUpdateStatus(env);
  console.log(`[ticket-prices] auto-update NOT CONNECTED (${status.reason}); ` +
    'prices unchanged — admin manual edit is the update path.');
  return { updated: false, ...status };
}
