// Metro fare monitor: parser fixtures + proposal lifecycle (never auto-publish).
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseMetroFareTable } from '../src/ticket-price-source.js';

let pass = 0, fail = 0;
function check(name, ok, extra = '') {
  if (ok) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const table = (rows) => `<html><body><table><tr><th>Distance and Category</th><th>Public</th>
<th>Elderly</th><th>Disabilities</th></tr>${rows}</table>
<table><tr><th>Distance and Category</th><th>Public</th></tr>
<tr><td>One Zone</td><td>390</td></tr></table></body></html>`;
const valid = table(`<tr><td>9 satations</td><td>10</td><td>5</td><td>5</td></tr>
<tr><td>16 sations</td><td>12</td><td>6</td><td>5</td></tr>
<tr><td>23 stations</td><td>15</td><td>8</td><td>5</td></tr>
<tr><td>39 stations</td><td>20</td><td>10</td><td>5</td></tr>`);
const changed = table(`<tr><td>9 stations</td><td>12</td><td>6</td><td>5</td></tr>
<tr><td>16 stations</td><td>15</td><td>8</td><td>5</td></tr>
<tr><td>23 stations</td><td>18</td><td>9</td><td>5</td></tr>
<tr><td>39 stations</td><td>25</td><td>12</td><td>5</td></tr>`);

// Parser unit checks.
check('parser: official table -> 9/16/23/39 @ 10/12/15/20',
  JSON.stringify(parseMetroFareTable(valid)) ===
  JSON.stringify([{ stations_to: 9, price_egp: 10 }, { stations_to: 16, price_egp: 12 },
    { stations_to: 23, price_egp: 15 }, { stations_to: 39, price_egp: 20 }]));
for (const [name, html] of [
  ['no table', '<html><body>hello</body></html>'],
  ['corrupt price', table('<tr><td>9 stations</td><td>abc</td></tr><tr><td>16 stations</td><td>12</td></tr>')],
  ['price too high', table('<tr><td>9 stations</td><td>9999</td></tr><tr><td>16 stations</td><td>12</td></tr>')],
  ['descending prices', table('<tr><td>9 stations</td><td>20</td></tr><tr><td>16 stations</td><td>12</td></tr>')],
  ['one tier only', table('<tr><td>9 stations</td><td>10</td></tr>')],
]) {
  let threw = false; try { parseMetroFareTable(html); } catch { threw = true; }
  check(`parser rejects ${name}`, threw);
}

// Integration: fixture source server whose page we swap.
let fixtureHtml = valid;
const fixture = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(fixtureHtml);
});
await new Promise((r) => fixture.listen(0, '127.0.0.1', r));
const fixtureUrl = `http://127.0.0.1:${fixture.address().port}/metro-tickets/`;

const tmp = mkdtempSync(join(tmpdir(), 'buraq-metro-test-'));
const env = { ...process.env, PORT: '34579', DB_PATH: join(tmp, 'm.db'),
  REQUIRE_AUTH: 'true', ALLOW_DEV_OTP: 'true', REQUIRE_PASSWORD: 'false', ADMIN_TOKEN: 'metro-test-admin',
  METRO_PRICE_SOURCE_URL: fixtureUrl, METRO_PRICE_CHECK: 'off' };
const child = spawn('node', ['src/server.js'],
  { env, cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'] });
let logs = ''; child.stdout.on('data', (d) => { logs += d; }); child.stderr.on('data', (d) => { logs += d; });
const base = 'http://127.0.0.1:34579';
for (let i = 0; i < 50; i++) { try { if ((await fetch(base + '/health')).ok) break; } catch {} await sleep(200); }
const j = async (method, path, body, headers = {}) => {
  const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
  let data; try { data = JSON.parse(await r.text()); } catch { data = {}; }
  return { status: r.status, data };
};
const adminH = { Authorization: 'Bearer ' + env.ADMIN_TOKEN };
try {
  const noAuth = await j('POST', '/api/v1/admin/ticket-prices/metro-check', {});
  check('check-now without admin rejected', noAuth.status === 401 || noAuth.status === 403);
  const noAuthList = await j('GET', '/api/v1/admin/ticket-prices/metro-proposals');
  check('proposals list without admin rejected', noAuthList.status === 401 || noAuthList.status === 403);

  const c1 = await j('POST', '/api/v1/admin/ticket-prices/metro-check', {}, adminH);
  check('check same prices -> ok_no_change, no proposal',
    c1.data.metro_check.status === 'ok_no_change' && !c1.data.metro_check.proposal, JSON.stringify(c1.data));

  fixtureHtml = changed;
  const c2 = await j('POST', '/api/v1/admin/ticket-prices/metro-check', {}, adminH);
  check('changed prices -> pending proposal old->new',
    c2.data.metro_check.status === 'change_pending_approval' &&
    c2.data.metro_check.proposal.status === 'pending' &&
    c2.data.metro_check.proposal.old_tiers[0].price_egp === 10 &&
    c2.data.metro_check.proposal.new_tiers[0].price_egp === 12 &&
    c2.data.metro_check.proposal.source_url === fixtureUrl, JSON.stringify(c2.data));
  const pub1 = await j('GET', '/api/v1/ticket-prices');
  check('NOT auto-published: public prices still 10/12/15/20',
    pub1.data.metro.map((m) => m.price_egp).join(',') === '10,12,15,20');
  const pid = c2.data.metro_check.proposal.id;

  const c3 = await j('POST', '/api/v1/admin/ticket-prices/metro-check', {}, adminH);
  check('re-check same change -> same proposal, no duplicate',
    c3.data.metro_check.proposal.id === pid);
  const list = await j('GET', '/api/v1/admin/ticket-prices/metro-proposals', undefined, adminH);
  check('list: 1 pending + last_check recorded',
    list.data.proposals.filter((p) => p.status === 'pending').length === 1 &&
    list.data.metro_check.last_check.status === 'change_pending_approval');

  const rejNoAuth = await j('POST', `/api/v1/admin/ticket-prices/metro-proposals/${pid}/reject`, {});
  check('reject without admin rejected', rejNoAuth.status === 401 || rejNoAuth.status === 403);
  const rej = await j('POST', `/api/v1/admin/ticket-prices/metro-proposals/${pid}/reject`, {}, adminH);
  check('reject works', rej.data.proposal.status === 'rejected');
  const pub2 = await j('GET', '/api/v1/ticket-prices');
  check('reject does not publish', pub2.data.metro.map((m) => m.price_egp).join(',') === '10,12,15,20');
  const rej2 = await j('POST', `/api/v1/admin/ticket-prices/metro-proposals/${pid}/approve`, {}, adminH);
  check('decided proposal cannot be approved after', rej2.status === 409);

  // New check recreates proposal; approve publishes.
  const c4 = await j('POST', '/api/v1/admin/ticket-prices/metro-check', {}, adminH);
  const pid2 = c4.data.metro_check.proposal.id;
  check('after reject, next check creates fresh proposal', pid2 && pid2 !== pid);
  const app = await j('POST', `/api/v1/admin/ticket-prices/metro-proposals/${pid2}/approve`, {}, adminH);
  check('approve publishes new tiers in response',
    app.data.proposal.status === 'approved' &&
    app.data.metro.map((m) => m.price_egp).join(',') === '12,15,18,25', JSON.stringify(app.data.metro));
  const pub3 = await j('GET', '/api/v1/ticket-prices');
  check('public prices now 12/15/18/25 with ranges intact',
    pub3.data.metro.map((m) => m.price_egp).join(',') === '12,15,18,25' &&
    pub3.data.metro[1].stations_from === 10 && pub3.data.metro[3].stations_to === 39);
  const audit = await j('GET', '/api/v1/admin/audit', undefined, adminH);
  check('audit has approve+reject entries',
    JSON.stringify(audit.data).includes('metro_price_proposal_approved') &&
    JSON.stringify(audit.data).includes('metro_price_proposal_rejected'));

  fixtureHtml = '<html><body>broken</body></html>';
  const c5 = await j('POST', '/api/v1/admin/ticket-prices/metro-check', {}, adminH);
  check('corrupt source -> honest error, no proposal, prices unchanged',
    c5.data.metro_check.status === 'error' && !!c5.data.metro_check.error);
  const pub4 = await j('GET', '/api/v1/ticket-prices');
  check('prices unchanged after corrupt source',
    pub4.data.metro.map((m) => m.price_egp).join(',') === '12,15,18,25');
} finally {
  child.kill(); fixture.close();
}
console.log(`\nmetro-price-monitor: ${pass} pass, ${fail} fail`);
if (fail) { console.log(logs.slice(-2000)); process.exit(1); }
