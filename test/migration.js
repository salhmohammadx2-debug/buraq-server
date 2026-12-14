// Migration test: an OLD database (pre-real-driver schema, with the seeded
// demo drivers/feed posts an old version inserted, plus real records) must
// boot into the new server with ONLY the seeded demo rows removed — real
// drivers/riders/trips/feed untouched — and stay idempotent on re-boot.
// Run via: npm test
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LEGACY_DEMO_DRIVERS, LEGACY_FEED_POSTS } from '../src/seed-data.js';

const PORT = 34568;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-migration-test-'));
const DB_PATH = join(tmp, 'old.db');
const env = { ...process.env, PORT: String(PORT), DB_PATH, REQUIRE_AUTH: 'false', ALLOW_DEV_OTP: 'true', REQUIRE_PASSWORD: 'false',
  ADMIN_TOKEN: 'migration-test-admin' };

let pass = 0, fail = 0;
function check(name, ok, extra = '') {
  if (ok) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function j(method, path, body, headers = {}) {
  const r = await fetch(BASE + path, {
    method, headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data; try { data = JSON.parse(await r.text()); } catch { data = {}; }
  return { status: r.status, data };
}

// ---- build an old-schema DB exactly as the previous version left it ----
function buildOldDb() {
  const db = new DatabaseSync(DB_PATH);
  db.exec(`
    CREATE TABLE regions (id TEXT PRIMARY KEY, kind TEXT NOT NULL, parent_id TEXT REFERENCES regions(id),
      name_ar TEXT NOT NULL, lat REAL, lng REAL, is_active INTEGER NOT NULL DEFAULT 0,
      is_pilot INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE drivers (id TEXT PRIMARY KEY, name TEXT NOT NULL, phone TEXT,
      verified INTEGER NOT NULL DEFAULT 0, rating REAL NOT NULL DEFAULT 5.0,
      trips_count INTEGER NOT NULL DEFAULT 0, vehicle_type_key TEXT NOT NULL,
      vehicle_model TEXT DEFAULT '', plate TEXT DEFAULT '', region_id TEXT REFERENCES regions(id),
      lat REAL, lng REAL, online INTEGER NOT NULL DEFAULT 0, is_demo INTEGER NOT NULL DEFAULT 1,
      tier TEXT NOT NULL DEFAULT 'unverified',
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
      documents_meta TEXT NOT NULL DEFAULT '{}', location_updated_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE riders (id TEXT PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL UNIQUE,
      phone_verified INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE auth_tokens (token TEXT PRIMARY KEY, role TEXT NOT NULL, subject_id TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE trips (id TEXT PRIMARY KEY, kind TEXT NOT NULL, rider_id TEXT REFERENCES riders(id),
      region_id TEXT REFERENCES regions(id), vehicle_type_key TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'requested'
        CHECK (status IN ('requested','offered','accepted','en_route','arrived','boarded','completed','cancelled')),
      from_name TEXT DEFAULT '', from_lat REAL, from_lng REAL, to_name TEXT DEFAULT '', to_lat REAL, to_lng REAL,
      distance_km REAL, fare REAL, weight_kg REAL, cargo_description TEXT DEFAULT '',
      driver_id TEXT REFERENCES drivers(id), offered_driver_ids TEXT NOT NULL DEFAULT '[]',
      current_offer_driver_id TEXT REFERENCES drivers(id), offer_status TEXT DEFAULT '',
      voice_request INTEGER NOT NULL DEFAULT 0, cancelled_by TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE trip_confirmations (id TEXT PRIMARY KEY, trip_id TEXT NOT NULL REFERENCES trips(id),
      kind TEXT NOT NULL, answer TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE trip_messages (id TEXT PRIMARY KEY, trip_id TEXT NOT NULL REFERENCES trips(id),
      sender_role TEXT NOT NULL, sender_id TEXT NOT NULL, kind TEXT NOT NULL,
      body TEXT DEFAULT '', media_meta TEXT DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE feed_posts (id TEXT PRIMARY KEY, author_role TEXT NOT NULL DEFAULT 'admin',
      kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, photo_meta TEXT DEFAULT '',
      likes_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE feed_likes (post_id TEXT NOT NULL REFERENCES feed_posts(id), liker_id TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (post_id, liker_id));
    CREATE TABLE admin_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE push_tokens (id TEXT PRIMARY KEY, subject_role TEXT NOT NULL, subject_id TEXT NOT NULL,
      token TEXT NOT NULL, platform TEXT DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now')));
  `);
  db.prepare("INSERT INTO regions (id,kind,parent_id,name_ar,lat,lng,is_active,is_pilot) VALUES ('gov:qena','governorate',NULL,'قنا',NULL,NULL,1,0)").run();
  db.prepare("INSERT INTO regions (id,kind,parent_id,name_ar,lat,lng,is_active,is_pilot) VALUES ('markaz:qena:1','markaz','gov:qena','قوص',25.915666,32.762969,1,1)").run();
  // The 5 seeded demo drivers (first one's location moved by the old app).
  const insDriver = db.prepare(`INSERT INTO drivers (id,name,phone,verified,rating,trips_count,vehicle_type_key,
    vehicle_model,plate,region_id,lat,lng,online,is_demo) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  LEGACY_DEMO_DRIVERS.forEach((d, i) => {
    insDriver.run(`demo-${i}`, d.name, null, d.verified, d.rating, d.trips_count, d.vehicle_type_key,
      d.vehicle_model, d.plate, 'markaz:qena:1', i === 0 ? 25.9999 : d.lat, i === 0 ? 32.9999 : d.lng, 1, 1);
  });
  // A REAL driver who happens to share a demo name+plate+type: phone set,
  // is_demo=0 => must NEVER be removed.
  insDriver.run('real-1', LEGACY_DEMO_DRIVERS[0].name, '01077776666', 0, 5, 3,
    LEGACY_DEMO_DRIVERS[0].vehicle_type_key, 'توك توك', LEGACY_DEMO_DRIVERS[0].plate,
    'markaz:qena:1', 25.916, 32.763, 0, 0);
  // An admin-created row with the legacy default is_demo=1 but NOT a seed
  // tuple (different plate): conservative matching must keep it.
  insDriver.run('admin-made-1', 'سواق أضافته الإدارة', null, 0, 5, 0, 'tuk-tuk', 'توك توك',
    'ق ن أ 9999', 'markaz:qena:1', null, null, 0, 1);
  db.prepare("UPDATE drivers SET status='suspended' WHERE id='admin-made-1'").run();
  db.prepare("INSERT INTO riders (id,name,phone) VALUES ('rider-1','راكب حقيقي','01000000002')").run();
  db.prepare("INSERT INTO auth_tokens (token,role,subject_id) VALUES ('demo-token','driver','demo-0')").run();
  db.prepare("INSERT INTO auth_tokens (token,role,subject_id) VALUES ('real-token','driver','real-1')").run();
  // Completed trip with a demo driver + messages/confirmations (history).
  db.prepare(`INSERT INTO trips (id,kind,rider_id,region_id,vehicle_type_key,status,from_lat,from_lng,
    driver_id,offered_driver_ids,current_offer_driver_id,offer_status)
    VALUES ('trip-done','ride','rider-1','markaz:qena:1','tuk-tuk','completed',25.9157,32.763,'demo-0','["demo-0"]',NULL,'accepted')`).run();
  db.prepare("INSERT INTO trip_messages (id,trip_id,sender_role,sender_id,kind,body) VALUES ('m1','trip-done','rider','rider-1','text','شكرا')").run();
  db.prepare("INSERT INTO trip_confirmations (id,trip_id,kind,answer) VALUES ('c1','trip-done','completed','yes')").run();
  // Mid-offer trip to a demo driver.
  db.prepare(`INSERT INTO trips (id,kind,rider_id,region_id,vehicle_type_key,status,from_lat,from_lng,
    driver_id,offered_driver_ids,current_offer_driver_id,offer_status)
    VALUES ('trip-offered','ride','rider-1','markaz:qena:1','tuk-tuk','offered',25.9157,32.763,NULL,'["demo-1"]','demo-1','pending')`).run();
  // Seeded feed posts + a real admin post, with likes on both.
  const insPost = db.prepare('INSERT INTO feed_posts (id,kind,title,body,likes_count) VALUES (?,?,?,?,?)');
  LEGACY_FEED_POSTS.forEach((p, i) => insPost.run(`seed-post-${i}`, p.kind, p.title, p.body, 1));
  insPost.run('real-post', 'news', 'خبر الإدارة الحقيقي', 'نص حقيقي', 1);
  db.prepare("INSERT INTO feed_likes (post_id,liker_id) VALUES ('seed-post-0','rider-1')").run();
  db.prepare("INSERT INTO feed_likes (post_id,liker_id) VALUES ('real-post','rider-1')").run();
  db.close();
}

async function boot() {
  const child = spawn('node', ['src/server.js'], { env, cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(BASE + '/health'); if (r.ok) return { child, logs: () => logs }; } catch { /* not up */ }
    await sleep(200);
  }
  throw new Error('server did not start: ' + logs);
}
function readDb(sql, ...params) {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  const rows = db.prepare(sql).all(...params);
  db.close();
  return rows;
}

async function main() {
  console.log('Buraq migration test (old DB with seeded demo + real records)');
  buildOldDb();
  let { child, logs } = await boot();
  try {
    check('boot log reports demo cleanup counts',
      /demo cleanup: removed 5 seeded demo driver\(s\), 2 seeded feed post\(s\)/.test(logs()), logs());
    const drivers = readDb('SELECT id, is_demo, phone, tier, status FROM drivers ORDER BY id');
    check('only real + non-seed drivers remain', drivers.length === 2 &&
      drivers.some((d) => d.id === 'real-1') && drivers.some((d) => d.id === 'admin-made-1'),
      JSON.stringify(drivers));
    check('legacy active captain grandfathered to approved, suspended kept',
      drivers.find((d) => d.id === 'real-1').tier === 'unverified' &&
      drivers.find((d) => d.id === 'real-1').status === 'approved' &&
      drivers.find((d) => d.id === 'admin-made-1').status === 'suspended',
      JSON.stringify(drivers));
    const posts = readDb('SELECT id FROM feed_posts');
    check('only the real feed post remains', posts.length === 1 && posts[0].id === 'real-post');
    const likes = readDb('SELECT post_id FROM feed_likes');
    check('seeded likes removed, real like kept', likes.length === 1 && likes[0].post_id === 'real-post');
    const done = readDb("SELECT status, driver_id, offered_driver_ids FROM trips WHERE id='trip-done'")[0];
    check('completed trip preserved, demo driver detached', done.status === 'completed' &&
      done.driver_id === null && done.offered_driver_ids === '[]', JSON.stringify(done));
    const offered = readDb("SELECT status, current_offer_driver_id FROM trips WHERE id='trip-offered'")[0];
    check('mid-offer demo trip becomes no_driver', offered.status === 'no_driver' &&
      offered.current_offer_driver_id === null, JSON.stringify(offered));
    check('trip messages/confirmations preserved',
      readDb('SELECT id FROM trip_messages').length === 1 &&
      readDb('SELECT id FROM trip_confirmations').length === 1);
    const tokens = readDb('SELECT token, hashed, expires_at FROM auth_tokens ORDER BY token');
    const { createHash } = await import('node:crypto');
    check('demo driver token removed, real kept HASHED (no plaintext secret in DB)',
      tokens.length === 1 && tokens[0].token === createHash('sha256').update('real-token').digest('hex')
      && tokens[0].hashed === 1 && !!tokens[0].expires_at, JSON.stringify(tokens));
    const legacyTok = await j('GET', '/api/v1/drivers/me/status', undefined,
      { Authorization: 'Bearer real-token' });
    check('legacy plaintext token still authenticates after hashing migration',
      legacyTok.status === 200, `got ${legacyTok.status}`);
    check('rider preserved', readDb('SELECT id FROM riders').length === 1);
    const apiDrivers = await j('GET', '/api/v1/drivers');
    check('public list shows only the real driver, no phone',
      apiDrivers.data.drivers.length === 1 && apiDrivers.data.drivers[0].id === 'real-1' &&
      !('phone' in apiDrivers.data.drivers[0]));
    // Admin re-publishes a post with the old seed text AFTER cleanup: the
    // one-time guard must protect it on the next boot.
    const adminH = { Authorization: 'Bearer migration-test-admin' };
    const repost = await j('POST', '/api/v1/feed/posts',
      { kind: LEGACY_FEED_POSTS[1].kind, title: LEGACY_FEED_POSTS[1].title, body: LEGACY_FEED_POSTS[1].body }, adminH);
    check('admin can publish after migration', repost.status === 201);
  } finally {
    child.kill();
    await sleep(300);
  }

  // Second boot: idempotent, nothing else removed.
  ({ child, logs } = await boot());
  try {
    check('second boot: cleanup already applied', /demo cleanup already applied/.test(logs()), logs());
    check('second boot: drivers unchanged', readDb('SELECT id FROM drivers').length === 2);
    check('second boot: reposted admin post survives', readDb('SELECT id FROM feed_posts').length === 2);
    const health = await j('GET', '/health');
    check('second boot healthy', health.data.ok === true);
  } finally {
    child.kill();
  }
  console.log(`\nResult: ${pass} passed, ${fail} failed.`);
  process.exitCode = fail ? 1 : 0;
}

main().catch((e) => { console.error('MIGRATION TEST CRASH', e); process.exit(1); });
