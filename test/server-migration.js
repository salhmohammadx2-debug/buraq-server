// Admin-announced server migration: admin-only set/clear of
// server_migration.new_address, strict origin validation, public config
// exposure (address only). Rider/captain have no manual field — they only
// receive this announcement and probe before switching.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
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
    REQUIRE_AUTH: 'true', ALLOW_DEV_OTP: 'true', ADMIN_TOKEN: 'test-admin' };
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
  const { child, base } = await boot(join(tmp, 'test.db'));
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
  } finally {
    child.kill();
  }
  console.log(`server-migration: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
