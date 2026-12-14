// Region activation cascade test (Saleh's report: «تفعيل القاهرة كلها»
// forced him to tap every markaz one by one, and rider/captain still said
// «المنطقة غير متاحة»). Activating a governorate must activate ALL its
// markazes in one call; deactivating must deactivate them; individual
// markaz toggles still work; governorates carry capital coordinates so
// apps can match GPS to an activated governorate.
// Run: node test/regions-cascade.js (also part of npm test)
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 34571;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-regions-test-'));
const env = { ...process.env, PORT: String(PORT), DB_PATH: join(tmp, 'test.db'),
  REQUIRE_AUTH: 'true', ALLOW_DEV_OTP: 'false', REQUIRE_PASSWORD: 'false', ADMIN_TOKEN: 'test-admin-token' };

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
const adminH = { Authorization: 'Bearer test-admin-token' };

async function main() {
  console.log('Buraq region cascade test');
  const child = spawn('node', ['src/server.js'],
    { env, cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { up = (await fetch(BASE + '/health')).ok; } catch { /* not up yet */ }
      if (!up) await sleep(200);
    }
    check('server starts', up, logs.slice(-300));

    const all = await j('GET', '/api/v1/regions');
    const cairo = all.data.regions.find((r) => r.id === 'gov:cairo');
    const cairoMarks = all.data.regions.filter((r) => r.parent_id === 'gov:cairo');
    check('Cairo governorate seeded inactive', cairo && cairo.is_active === 0);
    check('Cairo markazes seeded inactive', cairoMarks.length >= 15 &&
      cairoMarks.every((m) => m.is_active === 0), `n=${cairoMarks.length}`);
    check('governorate capital coordinates present (Cairo)',
      Math.abs(cairo.lat - 30.04) < 0.01 && Math.abs(cairo.lng - 31.24) < 0.01,
      JSON.stringify({ lat: cairo.lat, lng: cairo.lng }));
    const govs = all.data.regions.filter((r) => r.kind === 'governorate');
    check('all 27 governorates have coordinates',
      govs.length === 27 && govs.every((g) => g.lat != null && g.lng != null));

    // One tap: activate whole Cairo
    const act = await j('PUT', '/api/v1/admin/regions/gov:cairo', { is_active: true }, adminH);
    check('activate Cairo returns 200', act.status === 200, JSON.stringify(act.data).slice(0, 200));
    check('cascade count = all Cairo markazes', act.data.cascaded === cairoMarks.length,
      `cascaded=${act.data.cascaded} marks=${cairoMarks.length}`);
    check('response regions include gov + markazes all active',
      Array.isArray(act.data.regions) && act.data.regions.length === cairoMarks.length + 1 &&
      act.data.regions.every((r) => r.is_active === 1));

    const active = await j('GET', '/api/v1/regions?active=1');
    const activeCairoMarks = active.data.regions.filter((r) => r.parent_id === 'gov:cairo');
    check('active list now contains every Cairo markaz',
      activeCairoMarks.length === cairoMarks.length,
      `active=${activeCairoMarks.length}/${cairoMarks.length}`);
    check('active list contains Cairo governorate with coords',
      active.data.regions.some((r) => r.id === 'gov:cairo' && r.lat != null));

    // Individual markaz toggle still works after cascade
    const one = cairoMarks[0];
    const off1 = await j('PUT', `/api/v1/admin/regions/${one.id}`, { is_active: false }, adminH);
    check('individual markaz deactivate works, no cascade field harm',
      off1.status === 200 && off1.data.region.is_active === 0 && off1.data.cascaded === 0);
    const stillActive = await j('GET', '/api/v1/regions?active=1');
    check('other Cairo markazes stay active',
      stillActive.data.regions.filter((r) => r.parent_id === 'gov:cairo').length ===
        cairoMarks.length - 1);

    // Re-activating governorate re-cascades the one turned off
    const act2 = await j('PUT', '/api/v1/admin/regions/gov:cairo', { is_active: true }, adminH);
    check('re-activate governorate cascades only the changed markaz',
      act2.data.cascaded === 1, `cascaded=${act2.data.cascaded}`);

    // Rename must NOT cascade
    const ren = await j('PUT', '/api/v1/admin/regions/gov:cairo', { name_ar: 'القاهرة' }, adminH);
    check('rename does not cascade', ren.status === 200 && ren.data.cascaded === 0 &&
      ren.data.region.is_active === 1);

    // Deactivate whole Cairo in one tap
    const deact = await j('PUT', '/api/v1/admin/regions/gov:cairo', { is_active: false }, adminH);
    check('deactivate Cairo cascades to all markazes',
      deact.data.cascaded === cairoMarks.length &&
      deact.data.regions.every((r) => r.is_active === 0),
      `cascaded=${deact.data.cascaded}`);
    const activeAfter = await j('GET', '/api/v1/regions?active=1');
    check('no Cairo rows active after deactivation',
      !activeAfter.data.regions.some((r) => r.id === 'gov:cairo' || r.parent_id === 'gov:cairo'));
    check('Qena pilot untouched by Cairo toggles',
      activeAfter.data.regions.some((r) => r.id === 'gov:qena'));

    // Admin-only enforcement
    const noTok = await j('PUT', '/api/v1/admin/regions/gov:cairo', { is_active: true });
    check('region toggle without admin token rejected', noTok.status === 401 || noTok.status === 403,
      `got ${noTok.status}`);
  } finally {
    child.kill('SIGTERM');
  }
  console.log(`regions-cascade: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
}
main();
