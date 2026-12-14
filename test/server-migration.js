// Admin-announced server migration: admin-only set/clear of
// server_migration.new_address, strict origin validation, public config
// exposure (address only). Rider/captain have no manual field — they only
// receive this announcement and probe before switching.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 34591;
let pass = 0, fail = 0;
function check(name, ok, extra = '') {
  if (ok) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const adminH = { Authorization: 'Bearer test-admin' };

async function boot(dbPath) {
  const env = { ...process.env, PORT: String(PORT), DB_PATH: dbPath,
    REQUIRE_AUTH: 'true', ALLOW_DEV_OTP: 'true', REQUIRE_PASSWORD: 'false', ADMIN_TOKEN: 'test-admin' };
  const child = spawn('node', ['src/server.js'],
    { env, cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  const base = `http://127.0.0.1:${PORT}`;
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(base + '/health'); if (r.ok) return { child, base }; } catch { /* up soon */ }
    await sleep(200);
  }
  throw new Error('server did not start: ' + logs);
}

async function main() {
  console.log('Buraq server-migration test');
  const tmp = mkdtempSync(join(tmpdir(), 'buraq-migration-'));
  const dbPath = join(tmp, 'test.db');
  const { child, base } = await boot(dbPath);
  const j = async (method, path, body, headers = {}) => {
    const r = await fetch(base + path, { method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body) });
    let data; try { data = JSON.parse(await r.text()); } catch { data = {}; }
    return { status: r.status, data };
  };
  try {
    const pub0 = await j('GET', '/api/v1/app-config');
    check('default: no migration announced',
      pub0.data.config?.server_migration?.new_address === '');

    const noAuth = await j('PUT', '/api/v1/admin/app-config',
      { server_migration: { new_address: 'https://buraq.example.com' } });
    check('set without admin token rejected', [401, 403].includes(noAuth.status), String(noAuth.status));

    for (const bad of ['not-a-url', 'ftp://x.example.com',
      'https://user:pass@x.example.com', 'https://x.example.com/path',
      'https://x.example.com/?q=1', 'https://nodot', 'javascript:alert(1)', 42]) {
      const r = await j('PUT', '/api/v1/admin/app-config',
        { server_migration: { new_address: bad } }, adminH);
      check(`invalid rejected: ${JSON.stringify(bad)}`,
        r.status === 400 && r.data.error === 'invalid_server_address',
        JSON.stringify(r.data));
    }

    const set = await j('PUT', '/api/v1/admin/app-config',
      { server_migration: { new_address: 'https://buraq.example.com/' } }, adminH);
    check('admin sets new address (trailing slash normalised)',
      set.status === 200 &&
      set.data.config?.server_migration?.new_address === 'https://buraq.example.com',
      JSON.stringify(set.data).slice(0, 200));

    const pub1 = await j('GET', '/api/v1/app-config');
    check('public config exposes announced address only',
      pub1.data.config?.server_migration?.new_address === 'https://buraq.example.com' &&
      Object.keys(pub1.data.config.server_migration).length === 1);

    const ip = await j('PUT', '/api/v1/admin/app-config',
      { server_migration: { new_address: 'http://192.168.1.50:3000' } }, adminH);
    check('LAN IP origin accepted',
      ip.status === 200 &&
      ip.data.config?.server_migration?.new_address === 'http://192.168.1.50:3000');

    const clear = await j('PUT', '/api/v1/admin/app-config',
      { server_migration: { new_address: '' } }, adminH);
    const pub2 = await j('GET', '/api/v1/app-config');
    check('admin clears announcement',
      clear.status === 200 &&
      pub2.data.config?.server_migration?.new_address === '');

    // ---- migration statistics: device registry + counts ----
    const stats0 = await j('GET', '/api/v1/admin/migration-stats');
    check('stats without admin token rejected',
      [401, 403].includes(stats0.status), String(stats0.status));

    const seen = (id, app) => j('POST', '/api/v1/devices/seen',
      { device_id: id, app });
    check('rider seen ok', (await seen('rider-dev-0001', 'rider')).status === 200);
    check('captain seen ok', (await seen('captain-dev-01', 'captain')).status === 200);
    check('same device both apps = two registry rows',
      (await seen('rider-dev-0001', 'captain')).status === 200);
    check('seen upsert, no duplicate',
      (await seen('rider-dev-0001', 'rider')).status === 200);
    check('seen invalid app rejected',
      (await seen('rider-dev-0002', 'admin')).status === 400);
    check('seen missing device rejected',
      (await j('POST', '/api/v1/devices/seen', { app: 'rider' })).status === 400);
    check('seen invalid device rejected',
      (await seen('x', 'rider')).status === 400);

    const migEarly = await j('POST', '/api/v1/devices/migrated',
      { device_id: 'rider-dev-0001', app: 'rider' });
    check('migrated report with no announcement rejected',
      migEarly.status === 409, String(migEarly.status));

    await j('PUT', '/api/v1/admin/app-config',
      { server_migration: { new_address: 'https://new.example.com' } }, adminH);
    const migWrong = await j('POST', '/api/v1/devices/migrated',
      { device_id: 'rider-dev-0001', app: 'rider',
        new_address: 'https://evil.example.com' });
    check('migrated report wrong address rejected', migWrong.status === 400);
    const mig = await j('POST', '/api/v1/devices/migrated',
      { device_id: 'rider-dev-0001', app: 'rider',
        new_address: 'https://new.example.com' });
    check('migrated report ok', mig.status === 200 && mig.data.ok === true);
    await seen('rider-dev-0001', 'rider'); // pinging old again keeps flag

    // Backdate: captain-dev-01 unseen 31d (inactive), the captain row of
    // rider-dev-0001 exactly 30d (boundary: NOT inactive).
    const db = new DatabaseSync(dbPath);
    const iso = (days) => new Date(Date.now() - days * 86400000).toISOString();
    db.prepare(`UPDATE device_registry SET last_seen_at=?
                WHERE app_type='captain' AND migrated=0
                  AND device_hash != (SELECT device_hash FROM device_registry
                                      WHERE app_type='rider')`)
      .run(iso(31));
    db.prepare(`UPDATE device_registry SET last_seen_at=?
                WHERE app_type='captain'
                  AND device_hash = (SELECT device_hash FROM device_registry
                                     WHERE app_type='rider')`)
      .run(new Date(Date.now() - 30 * 86400000 + 60000).toISOString());
    db.close();

    const st = await j('GET', '/api/v1/admin/migration-stats', undefined, adminH);
    const s = st.data.stats || {};
    check('stats totals', st.status === 200 && s.total === 3 &&
      s.migrated === 1 && s.on_old === 2, JSON.stringify(s));
    check('stats inactive >30d only (30d boundary excluded)',
      s.inactive_30d === 1, JSON.stringify(s));
    check('stats per app', s.by_app?.rider?.migrated === 1 &&
      s.by_app?.rider?.total === 1 && s.by_app?.captain?.total === 2 &&
      s.by_app?.captain?.inactive_30d === 1, JSON.stringify(s.by_app));
    check('stats counts only, no device ids/phones',
      !JSON.stringify(st.data).includes('rider-dev') &&
      !JSON.stringify(st.data).includes('device_hash'));

    // New announcement = fresh round, migrated flags reset.
    await j('PUT', '/api/v1/admin/app-config',
      { server_migration: { new_address: 'https://newer.example.com' } }, adminH);
    const st2 = await j('GET', '/api/v1/admin/migration-stats', undefined, adminH);
    check('new round resets migrated count',
      st2.data.stats?.migrated === 0 && st2.data.stats?.on_old === 3,
      JSON.stringify(st2.data.stats));
  } finally {
    child.kill();
  }
  console.log(`server-migration: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
