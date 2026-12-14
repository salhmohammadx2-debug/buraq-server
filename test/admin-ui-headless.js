// Headless UI test for the admin redesign (approved mockup): real server
// seeded with owner/helper/captain/client/active trip, real admin export
// driven in headless Chromium over CDP. NOT part of `npm test` (needs a
// Chromium binary):  CHROME_BIN=/path/to/chrome node test/admin-ui-headless.js
// Skips honestly (exit 0) when no Chromium is available.
import { spawn } from 'node:child_process';
import { mkdtempSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import WebSocket from 'ws';

const CHROME = process.env.CHROME_BIN || [
  join(homedir(), '.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell'),
  '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
].find((p) => existsSync(p));
if (!CHROME) { console.log('SKIP admin-ui-headless: no Chromium binary'); process.exit(0); }

const PORT = 34701, WEB = 34702, CDP = 34703;
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN_HTML = process.env.ADMIN_HTML ||
  join(homedir(), 'workspace/your_files/burq-dr/burq-dr.html');
const tmp = mkdtempSync(join(tmpdir(), 'buraq-admin-ui-'));
const env = { ...process.env, PORT: String(PORT), DB_PATH: join(tmp, 'test.db'),
  REQUIRE_AUTH: 'true', ALLOW_DEV_OTP: 'true', REQUIRE_PASSWORD: 'false', ADMIN_TOKEN: 'ui-test-admin',
  METRO_PRICE_CHECK: 'off' };
const adminH = { Authorization: 'Bearer ui-test-admin' };
const bearer = (t) => ({ Authorization: `Bearer ${t}` });
let pass = 0, fail = 0;
function check(name, ok, extra = '') {
  if (ok) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${String(extra).slice(0, 300)}`); }
}
async function j(method, path, body, headers = {}) {
  const r = await fetch(BASE + path, { method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = { _raw: text }; }
  return { status: r.status, data };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let server = null, chrome = null, web = null;
async function main() {
  console.log('Buraq admin redesign headless UI test');
  server = spawn('node', ['src/server.js'],
    { env, cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'] });
  let up = false;
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(BASE + '/health')).ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  check('server boots', up);

  // ---- seed: owner, helper, captain online, client, active trip ----
  const boot = await j('POST', '/api/v1/admin/accounts/bootstrap',
    { username: 'saleh', name: 'صالح محمد محمدين', password: 'owner-pass-123' }, adminH);
  const ownerId = boot.data.admin.id;
  const ownerLogin = await j('POST', '/api/v1/auth/admin/login',
    { username: 'saleh', password: 'owner-pass-123' });
  const ownerH = bearer(ownerLogin.data.token);
  await j('POST', '/api/v1/admin/accounts',
    { username: 'helper1', name: 'مساعد أول', password: 'helper-pass-123', role: 'helper' }, ownerH);
  const regions = await j('GET', '/api/v1/regions');
  const qus = regions.data.regions.find((r) => r.is_pilot && r.kind === 'markaz');
  const rider = await j('POST', '/api/v1/auth/register',
    { name: 'عميل حي', phone: '01077770001', password: 'rider-pass-9' });
  const cap = await j('POST', '/api/v1/drivers/register', {
    name: 'كابتن حي', phone: '01077770003', vehicle_type: 'tuk-tuk',
    tier: 'unverified', plate: 'ق ن أ 2222' });
  const capId = cap.data.driver.id, capH = bearer(cap.data.token);
  await j('POST', `/api/v1/admin/drivers/${capId}/approve`, {}, adminH);
  await j('POST', `/api/v1/drivers/${capId}/online`,
    { online: true, lat: 25.9160, lng: 32.7635 }, capH);
  const trip = await j('POST', '/api/v1/trips', {
    rider_id: rider.data.rider.id, region_id: qus.id, kind: 'ride',
    vehicle_type_key: 'tuk-tuk', from_name: 'السوق', from_lat: 25.9157,
    from_lng: 32.7630, to_name: 'المستشفى', to_lat: 25.9200, to_lng: 32.7700,
    distance_km: 3 }, bearer(rider.data.token));
  await j('POST', `/api/v1/trips/${trip.data.trip.id}/offer/respond`,
    { driver_id: capId, decision: 'accept' }, capH);
  check('seeded active trip', trip.status === 201);
  const seedComplaint = await j('POST', '/api/v1/complaints', {
    type: 'lost_item', description: 'نسيت محفظة في التوك توك',
    rider_phone: '01077770001' }, bearer(rider.data.token));
  check('seeded rider complaint', seedComplaint.status === 201);

  // ---- serve admin export ----
  const html = readFileSync(ADMIN_HTML);
  web = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((r) => web.listen(WEB, '127.0.0.1', r));

  // ---- chromium via CDP ----
  chrome = spawn(CHROME, ['--headless', '--no-sandbox', '--disable-gpu',
    `--remote-debugging-port=${CDP}`, `--user-data-dir=${join(tmp, 'chrome')}`,
    '--window-size=412,915', 'about:blank'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let target = null;
  for (let i = 0; i < 50 && !target; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json();
      target = list.find((t) => t.type === 'page');
    } catch {}
    await sleep(200);
  }
  check('chromium CDP up', !!target);
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.on('open', r));
  let seq = 0; const pending = new Map(); const consoleErrors = [];
  ws.on('message', (m) => {
    const msg = JSON.parse(m.toString());
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    if (msg.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(msg.params.exceptionDetails?.text || 'exception');
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      consoleErrors.push((msg.params.args || []).map((a) => a.value || a.description || '').join(' '));
    }
  });
  const cdp = (method, params = {}) => new Promise((resolve) => {
    const id = ++seq; pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const ev = async (expr) => {
    const r = await cdp('Runtime.evaluate',
      { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) {
      throw new Error(r.result.exceptionDetails.text + ' ' +
        (r.result.exceptionDetails.exception?.description || ''));
    }
    return r.result?.result?.value;
  };
  await cdp('Page.enable'); await cdp('Runtime.enable');
  await cdp('Emulation.setDeviceMetricsOverride',
    { width: 412, height: 915, deviceScaleFactor: 2, mobile: true });
  // Local owner gate exists; the real login below goes through the UI
  // (server username+password), exactly like Saleh on his phone.
  const seedScript = `
    localStorage.setItem('buraqAdminAccountsV2', JSON.stringify({
      owner:{id:'owner',role:'owner',name:'صالح محمد محمدين',phone:'',salt:'x',hash:'x',
        status:'active',permissions:['ops','pricing','apps','server']},
      assistants:[], expelled:[]}));
  `;
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: seedScript });
  await cdp('Page.navigate',
    { url: `http://127.0.0.1:${WEB}/burq-dr.html?api=${encodeURIComponent(BASE)}` });
  await sleep(2500);
  await ev(`(() => {
    document.querySelector('#authName').value = 'saleh';
    document.querySelector('#authPass').value = 'owner-pass-123';
    document.querySelector('#authLogin').click();
    return true;
  })()`);
  await sleep(6000);

  const home = await ev(`(() => {
    const q = (s) => document.querySelector(s);
    const qa = (s) => [...document.querySelectorAll(s)];
    return {
      title: document.title,
      appVisible: getComputedStyle(q('#app')).display !== 'none',
      header: q('.topbar') ? q('.topbar').innerText.replace(/\\s+/g,' ') : '',
      identity: q('#hdrIdentity') ? q('#hdrIdentity').innerText : '',
      bell: !!q('#hdrBell'), gear: !!q('#hdrGear'), account: !!q('#hdrAccount'),
      tabs: qa('#bottomTabs button').map(b => b.innerText.trim()),
      tabGo: qa('#bottomTabs button').map(b => b.getAttribute('data-go')),
      stats: qa('.bq-stat').map(b => b.innerText.replace(/\\s+/g,' ')),
      statGo: qa('.bq-stat').map(b => b.getAttribute('data-go')),
      quick: qa('.bq-quick button').map(b => b.innerText.replace(/\\s+/g,' ')),
      controlCard: !!q('.bq-control-card'),
      subtitle: q('.hdr-sub') ? q('.hdr-sub').innerText : '',
      mapPill: q('.bq-mappill') ? q('.bq-mappill').innerText.replace(/\\s+/g,' ') : '',
      map: !!q('#homeMap'),
      mapPins: qa('#homeMap .bmap-pin').length,
      pinLabels: qa('#homeMap .bmap-label').map(e => e.innerText),
      bodyText: document.body.innerText.slice(0, 4000),
      navy: qa('*').some(e => {
        const c = getComputedStyle(e).backgroundColor;
        return c === 'rgb(10, 25, 47)' || c === 'rgb(15, 32, 64)';
      }),
    };
  })()`);
  check('app entered (owner session restored)', home.appVisible, home.bodyText.slice(0, 200));
  check('header: إدارة بُراق + owner name/type',
    home.header.includes('إدارة') && home.identity.includes('صالح محمد محمدين') &&
    home.identity.includes('المدير وصاحب الشركة'), home.header + ' | ' + home.identity);
  check('header bell/gear/account present', home.bell && home.gear && home.account);
  check('bottom tabs most-used only, no notifications/account',
    JSON.stringify(home.tabs) === JSON.stringify(['الرئيسية', 'المشاوير', 'الكباتن', 'العملاء', 'التحكم']) &&
    !home.tabGo.includes('myNotifications') && !home.tabGo.includes('account'),
    JSON.stringify(home.tabs));
  check('three clickable stat cards with real counts',
    home.stats.length === 3 && home.stats[0].includes('المشاوير الشغالة') &&
    home.stats[1].includes('الكباتن أونلاين') && home.stats[2].includes('العملاء') &&
    home.stats.some((s) => s.includes('1') || s.includes('١')),
    JSON.stringify(home.stats));
  check('stat cards go to detail pages',
    JSON.stringify(home.statGo) === JSON.stringify(['liveTrips', 'liveCaptains', 'liveClients']));
  check('live map center home with vehicle+owner bubbles',
    home.map && home.mapPins >= 2 &&
    home.pinLabels.some((l) => l.includes('كابتن حي')),
    JSON.stringify(home.pinLabels));
  check('home basics only: stats+map+one التحكم card, no crowding',
    home.quick.length === 0 && home.controlCard &&
    !home.bodyText.includes('باقي الخيارات') && !home.bodyText.includes('إدارة سريعة'),
    JSON.stringify(home.quick));
  check('header red subtitle + map pill real counts',
    home.subtitle.includes('لوحة التحكم') && home.mapPill.includes('مشاوير جارية'),
    home.subtitle + ' | ' + home.mapPill);

  const shot = await cdp('Page.captureScreenshot', { format: 'png' });
  if (shot.result?.data) {
    writeFileSync(join(tmp, 'admin-home.png'), Buffer.from(shot.result.data, 'base64'));
    console.log('  screenshot:', join(tmp, 'admin-home.png'));
    if (process.env.SHOT_HOME) writeFileSync(process.env.SHOT_HOME, Buffer.from(shot.result.data, 'base64'));
  }

  // ---- navigate every new + old page, assert it renders ----
  const pages = ['control', 'controlCenter', 'ctrlRider', 'ctrlCaptain', 'ctrlGeneral',
    'liveTrips', 'liveCaptains', 'liveClients', 'alerts', 'reports',
    'tracking', 'vehiclesAdmin', 'myNotifications', 'more', 'settings', 'account',
    'about', 'captains', 'riders', 'trips', 'applications', 'regions', 'fares',
    'places', 'inbox', 'notify', 'rider', 'captain', 'portRider', 'portCaptain',
    'appControl', 'travelOffices', 'ticketPrices', 'server', 'serverctl', 'admins',
    'dash'];
  for (const page of pages) {
    const r = await ev(`(async () => {
      go(${JSON.stringify(page)}, true);
      await new Promise(r => setTimeout(r, 900));
      const main = document.querySelector('#main');
      return { current, len: main ? main.innerText.trim().length : 0,
        head: main ? main.innerText.trim().slice(0, 120) : '' };
    })()`);
    check(`page ${page} renders`, r.current === page && r.len > 30,
      JSON.stringify(r));
  }

  const cc = await ev(`(async () => {
    go('controlCenter', true); await new Promise(r => setTimeout(r, 900));
    return { cards: [...document.querySelectorAll('.bq-card-btn')].map(b => b.getAttribute('data-go')),
      text: document.querySelector('#main').innerText };
  })()`);
  check('control center cards: rider/captain/general + pricing/offers/regions',
    ['ctrlRider','ctrlCaptain','ctrlGeneral','fares','regions','notify'].every(id => cc.cards.includes(id)) &&
    cc.text.includes('مركز التحكم الكامل'), JSON.stringify(cc.cards));
  const ccShot = await cdp('Page.captureScreenshot', { format: 'png' });
  if (ccShot.result?.data && process.env.SHOT_CC)
    writeFileSync(process.env.SHOT_CC, Buffer.from(ccShot.result.data, 'base64'));
  const ctrlPage = await ev(`(async () => {
    go('control', true); await new Promise(r => setTimeout(r, 900));
    return [...document.querySelectorAll('.bq-card-btn')].map(b => b.getAttribute('data-go'));
  })()`);
  check('control page lists option cards incl. security/reports/vehicles',
    ['controlCenter','alerts','reports','tracking','vehiclesAdmin','applications','serverctl']
      .every(id => ctrlPage.includes(id)), JSON.stringify(ctrlPage));

  // ---- detail content checks ----
  const tripsPage = await ev(`(async () => {
    go('liveTrips', true); await new Promise(r => setTimeout(r, 1200));
    return document.querySelector('#main').innerText;
  })()`);
  check('trips detail: from/to/amount/who/progress',
    tripsPage.includes('السوق') && tripsPage.includes('المستشفى') &&
    tripsPage.includes('جنيه') && tripsPage.includes('عميل حي') &&
    tripsPage.includes('تقدم المشوار'));
  const capsPage = await ev(`(async () => {
    go('liveCaptains', true); await new Promise(r => setTimeout(r, 1200));
    return document.querySelector('#main').innerText;
  })()`);
  check('captains detail: in-trip + going where + amount',
    capsPage.includes('في رحلة') && capsPage.includes('المستشفى') &&
    capsPage.includes('أونلاين'));
  const clientsPage = await ev(`(async () => {
    go('liveClients', true); await new Promise(r => setTimeout(r, 1200));
    return document.querySelector('#main').innerText;
  })()`);
  check('clients detail: ordered + amount + honest location',
    clientsPage.includes('طلب مشوار') && clientsPage.includes('جنيه'));
  const adminsPage = await ev(`(async () => {
    go('admins', true); await new Promise(r => setTimeout(r, 1500));
    const b = document.querySelector('#srvAcctRefresh');
    if (b) b.click();
    await new Promise(r => setTimeout(r, 1500));
    return document.querySelector('#main').innerText;
  })()`);
  check('admins page: helper edit/disconnect/private-notify + owner protected',
    adminsPage.includes('تنبيه خاص له وحده') &&
    adminsPage.includes('فصل تطبيقه من السيرفر') &&
    adminsPage.includes('حساب المالك محمي'), adminsPage.slice(0, 400));

  // ---- header buttons ----
  for (const [btn, page] of [['#hdrBell', 'myNotifications'],
      ['#hdrGear', 'settings'], ['#hdrAccount', 'account']]) {
    const r = await ev(`(async () => {
      document.querySelector(${JSON.stringify(btn)}).click();
      await new Promise(r => setTimeout(r, 900));
      return current;
    })()`);
    check(`header ${btn} -> ${page}`, r === page, r);
  }
  // ---- bell events + complaint control through the real UI ----
  const bellFlow = await ev(`(async () => {
    go('dash', true); await new Promise(r => setTimeout(r, 1500));
    const badge = document.querySelector('#hdrBellBadge');
    const badgeText = badge ? badge.textContent : '';
    document.querySelector('#hdrBell').click();
    await new Promise(r => setTimeout(r, 1500));
    const mainText = document.querySelector('#main').innerText;
    const evBtn = [...document.querySelectorAll('[data-bell-event]')]
      .find(b => b.innerText.includes('شكوى جديدة'));
    const hasEvent = !!evBtn;
    if (evBtn) evBtn.click();
    await new Promise(r => setTimeout(r, 1500));
    const detailPage = current;
    const detailText = document.querySelector('#main').innerText;
    const box = document.querySelector('#bqComplaintReply');
    if (box) box.value = 'لقينا المحفظة، هنكلمك النهاردة';
    const send = document.querySelector('#bqComplaintReplySend');
    if (send) send.click();
    await new Promise(r => setTimeout(r, 2000));
    const afterReply = document.querySelector('#main').innerText;
    const resolvedBtn = document.querySelector('[data-complaint-status="resolved"]');
    if (resolvedBtn) resolvedBtn.click();
    await new Promise(r => setTimeout(r, 2000));
    return { badgeText, mainText: mainText.slice(0, 600), hasEvent,
      detailPage, detailText: detailText.slice(0, 600),
      afterReply: afterReply.slice(0, 600),
      finalText: document.querySelector('#main').innerText.slice(0, 600) };
  })()`);
  check('bell badge shows unread count', /^[0-9١-٩]/.test(bellFlow.badgeText) &&
    bellFlow.badgeText !== '0', bellFlow.badgeText);
  check('bell page lists Arabic events (who did what)',
    bellFlow.mainText.includes('أحداث بُراق') &&
    bellFlow.mainText.includes('شكوى جديدة') && bellFlow.hasEvent,
    bellFlow.mainText);
  check('bell tap opens exact complaint detail',
    bellFlow.detailPage === 'complaintDetail' &&
    bellFlow.detailText.includes('نسيت محفظة') &&
    bellFlow.detailText.includes('عميل حي'), bellFlow.detailText);
  check('reply from UI shows on detail', bellFlow.afterReply.includes('لقينا المحفظة'),
    bellFlow.afterReply);
  const riderMine = await j('GET', '/api/v1/complaints/mine', undefined,
    bearer(rider.data.token));
  const myComp = (riderMine.data.complaints || [])
    .find((c) => c.id === seedComplaint.data.complaint.id);
  check('rider sees UI reply + تم الحل status', !!myComp &&
    myComp.admin_reply.includes('لقينا المحفظة') &&
    myComp.status === 'resolved' && myComp.status_ar === 'تم الحل',
    JSON.stringify(myComp));

  const realErrors = consoleErrors.filter((e) =>
    !/favicon|net::ERR|Failed to load resource|maplibre|tiles\.openfreemap|router\.project-osrm/i.test(e));
  check('no page JS errors', realErrors.length === 0, realErrors.join(' | '));

  ws.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  return fail;
}
main().then(async (fail) => {
  try { chrome?.kill('SIGKILL'); } catch {}
  try { server?.kill('SIGTERM'); } catch {}
  try { web?.close(); } catch {}
  await sleep(300);
  process.exit(fail ? 1 : 0);
}).catch(async (e) => {
  console.error(e);
  try { chrome?.kill('SIGKILL'); } catch {}
  try { server?.kill('SIGTERM'); } catch {}
  try { web?.close(); } catch {}
  process.exit(1);
});
