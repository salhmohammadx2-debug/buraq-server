// Fake-GPS mitigation: impossible speed/teleport/mock/accuracy become
// admin security alerts (dedupe 10min), never rejection or auto-ban.
// Run: node test/gps-guard.js (also part of npm test)
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'buraq-gps-')), 'unit.db');
const { gpsAnomalies } = await import('../src/gps-guard.js');

let pass = 0, fail = 0;
function check(name, ok, extra = '') {
  if (ok) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}
const now = Date.parse('2026-12-14T12:00:00Z');
const qus = { lat: 25.916, lng: 32.7635 };
check('normal move: no anomaly',
  gpsAnomalies({ ...qus, atMs: now - 60000 },
    { lat: 25.92, lng: 32.765, accuracy: 12 }, now).length === 0);
check('jitter <500m ignored even in 1s',
  gpsAnomalies({ ...qus, atMs: now - 1000 },
    { lat: 25.918, lng: 32.765, accuracy: 30 }, now).length === 0);
check('Qus->Cairo in 20s = impossible speed',
  gpsAnomalies({ ...qus, atMs: now - 20000 },
    { lat: 30.0444, lng: 31.2357, accuracy: 10 }, now)
    .some((a) => a.kind === 'impossible_speed'));
check('mock flag alerts',
  gpsAnomalies(null, { ...qus, mock: true }, now)
    .some((a) => a.kind === 'mock_location'));
check('accuracy 5km alerts',
  gpsAnomalies(null, { ...qus, accuracy: 5000 }, now)
    .some((a) => a.kind === 'accuracy_anomaly'));
check('first fix no prev: plausible',
  gpsAnomalies(null, { ...qus, accuracy: 15 }, now).length === 0);
check('long gap long distance plausible (5h to Cairo)',
  gpsAnomalies({ ...qus, atMs: now - 5 * 3600000 },
    { lat: 30.0444, lng: 31.2357, accuracy: 10 }, now).length === 0);

// ---- integration: presence jump -> alert listed for admin only
const PORT = 34631, BASE = `http://127.0.0.1:${PORT}`;
const DB_PATH = join(mkdtempSync(join(tmpdir(), 'buraq-gps-it-')), 'test.db');
const adminH = { Authorization: 'Bearer gps-test-admin' };
const bearer = (t) => ({ Authorization: `Bearer ${t}` });
async function j(method, path, body, headers = {}) {
  const r = await fetch(BASE + path, { method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = { _raw: text }; }
  return { status: r.status, data };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const child = spawn('node', ['src/server.js'], {
  env: { ...process.env, PORT: String(PORT), DB_PATH,
    REQUIRE_AUTH: 'true', ADMIN_TOKEN: 'gps-test-admin' },
  cwd: new URL('..', import.meta.url).pathname,
  stdio: ['ignore', 'pipe', 'pipe'] });
let logs = '';
child.stdout.on('data', (d) => { logs += d; });
child.stderr.on('data', (d) => { logs += d; });
try {
  let up = false;
  for (let i = 0; i < 50 && !up; i++) {
    try { up = (await fetch(BASE + '/health')).ok; } catch {}
    if (!up) await sleep(200);
  }
  check('server starts', up, logs.slice(-300));
  const cap = await j('POST', '/api/v1/drivers/register', {
    name: 'كابتن GPS', phone: '01099998888', vehicle_type: 'tuk-tuk',
    tier: 'unverified', password: 'captain-pass-123' });
  const capId = cap.data.driver.id, capH = bearer(cap.data.token);
  await j('POST', `/api/v1/admin/drivers/${capId}/approve`, {}, adminH);
  const on = await j('POST', `/api/v1/drivers/${capId}/online`,
    { online: true, lat: qus.lat, lng: qus.lng, accuracy: 10 }, capH);
  check('captain online in Qus', on.status === 200);
  const jump = await j('PUT', `/api/v1/drivers/${capId}/location`,
    { online: true, lat: 30.0444, lng: 31.2357, accuracy: 10, mock: true }, capH);
  check('teleport update still accepted (no reject/ban)', jump.status === 200);
  const jump2 = await j('PUT', `/api/v1/drivers/${capId}/location`,
    { online: true, lat: qus.lat, lng: qus.lng, accuracy: 10, mock: true }, capH);
  check('second jump accepted too', jump2.status === 200);
  const alerts = await j('GET', '/api/v1/admin/security-alerts', undefined, adminH);
  const kinds = (alerts.data.security_alerts || []).map((a) => a.kind);
  check('admin sees impossible_speed + mock alerts',
    alerts.status === 200 && kinds.includes('impossible_speed') &&
    kinds.includes('mock_location'), JSON.stringify(kinds));
  check('dedupe: mock alert once despite two sends',
    kinds.filter((k) => k === 'mock_location').length === 1);
  const noAdmin = await j('GET', '/api/v1/admin/security-alerts', undefined, capH);
  check('alerts admin-only', noAdmin.status === 403);
  const still = await j('GET', '/api/v1/drivers/me/status', undefined, capH);
  check('captain not banned by alerts', still.data.status === 'approved');
} finally {
  child.kill();
}
console.log(`\ngps-guard: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
