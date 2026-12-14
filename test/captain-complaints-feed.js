// Captain complaints + lost&found feed (Saleh): a captain sends a private
// complaint to the admin (source_role='captain', identity from his token),
// publishes lost&found posts (found_item = passenger forgot it, lost_item)
// next to admin posts, and likes feed posts under exactly the rider rules
// (toggle, liker = authenticated account, body liker_id spoof ignored).
// Admin list shows both sources and filters by source_role. Boots on a
// LEGACY DB (old complaints/feed_posts schema + rows) to prove the phone
// migration: legacy rider complaint kept + backfilled, CHECK rebuilt.
// Run: node test/captain-complaints-feed.js (also part of npm test)
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const PORT = 34791;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-captain-complaints-test-'));
const DB_PATH = join(tmp, 'test.db');
const env = { ...process.env, PORT: String(PORT), DB_PATH,
  REQUIRE_AUTH: 'true', ALLOW_DEV_OTP: 'true', REQUIRE_PASSWORD: 'false', ADMIN_TOKEN: 'test-admin-token' };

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
const bearer = (t) => ({ Authorization: `Bearer ${t}` });
const adminH = bearer('test-admin-token');

// Legacy DB: pre-captain-complaints schema (no source_*/author_*, old type
// and kind CHECKs) with one real rider complaint + one admin feed post.
{
  const db = new DatabaseSync(DB_PATH);
  db.exec(`
    CREATE TABLE complaints (
      id TEXT PRIMARY KEY, rider_id TEXT, rider_phone TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('lost_item','driver_behavior','app_problem','other')),
      description TEXT NOT NULL, confirmation_number TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'received',
      created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE feed_posts (
      id TEXT PRIMARY KEY, author_role TEXT NOT NULL DEFAULT 'admin',
      kind TEXT NOT NULL CHECK (kind IN ('found_item','news')),
      title TEXT NOT NULL, body TEXT NOT NULL, photo_meta TEXT DEFAULT '',
      likes_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE feed_likes (
      post_id TEXT NOT NULL REFERENCES feed_posts(id), liker_id TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (post_id, liker_id));
    INSERT INTO complaints (id, rider_id, rider_phone, type, description, confirmation_number)
      VALUES ('legacy-complaint', NULL, '01055554444', 'other', 'شكوى قديمة من راكب', 'BRQ-111111');
    INSERT INTO feed_posts (id, kind, title, body) VALUES ('legacy-post', 'news', 'خبر قديم', 'نص قديم');
  `);
  db.close();
}

async function main() {
  console.log('Buraq captain complaints + lost&found feed test');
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
    check('server boots on legacy DB', up, logs.slice(-400));

    // Legacy rows survive + backfilled as rider/admin source.
    const legacyList = await j('GET', '/api/v1/complaints', undefined, adminH);
    const legacy = legacyList.data.complaints.find((c) => c.id === 'legacy-complaint');
    check('legacy complaint kept, source_role=rider backfilled',
      !!legacy && legacy.source_role === 'rider' && legacy.source_phone === '01055554444' &&
      legacy.phone === '01055554444' && legacy.captain_id === null,
      JSON.stringify(legacy));
    const legacyFeed = await j('GET', '/api/v1/feed/posts');
    check('legacy feed post kept, author_role=admin',
      legacyFeed.data.posts.some((p) => p.id === 'legacy-post' && p.author_role === 'admin'));

    // Accounts: captain (pending), second captain, rider.
    const cap = await j('POST', '/api/v1/drivers/register',
      { name: 'كابتن الشكاوى', phone: '01011112222', vehicle_type: 'tuk-tuk', tier: 'unverified' });
    const capId = cap.data.driver.id, capH = bearer(cap.data.token);
    const cap2 = await j('POST', '/api/v1/drivers/register',
      { name: 'كابتن تاني', phone: '01033334444', vehicle_type: 'tuk-tuk', tier: 'unverified' });
    const cap2Id = cap2.data.driver.id, cap2H = bearer(cap2.data.token);
    const rider = await j('POST', '/api/v1/auth/register', { name: 'راكب', phone: '01099998888' });
    const riderH = bearer(rider.data.token);
    check('captain starts pending', cap.data.driver.status === 'pending');

    // --- captain complaint: pending captain CAN reach the admin ---
    const comp = await j('POST', '/api/v1/captain/complaints',
      { type: 'rider_behavior', description: 'راكب رفض يدفع الأجرة',
        // spoof attempts: identity must come from the token, never the body.
        // (rider_id/target_rider_id is NOT a spoof field any more: it names
        // the reported rider and is validated against shared trips — see
        // test/captain-rider-complaint.js. Here no target is named.)
        source_role: 'rider', driver_id: cap2Id,
        rider_phone: '01000000000', source_phone: '01000000000', source_name: 'مزيف' }, capH);
    check('pending captain complaint -> 201 + confirmation',
      comp.status === 201 && /^BRQ-\d{6}$/.test(comp.data.confirmation_number),
      JSON.stringify(comp.data).slice(0, 250));
    check('complaint source is the captain account (spoof ignored)',
      comp.data.complaint.source_role === 'captain' &&
      comp.data.complaint.driver_id === capId && comp.data.complaint.captain_id === capId &&
      comp.data.complaint.source_id === capId &&
      comp.data.complaint.source_name === 'كابتن الشكاوى' &&
      comp.data.complaint.source_phone === '01011112222' &&
      comp.data.complaint.rider_id === null,
      JSON.stringify(comp.data.complaint));

    // Validation + auth walls.
    check('captain complaint driver_behavior -> 400 bad_type',
      (await j('POST', '/api/v1/captain/complaints',
        { type: 'driver_behavior', description: 'س' }, capH)).status === 400);
    check('captain complaint empty description -> 400',
      (await j('POST', '/api/v1/captain/complaints',
        { type: 'other', description: '' }, capH)).status === 400);
    check('captain complaint huge description -> 400',
      (await j('POST', '/api/v1/captain/complaints',
        { type: 'other', description: 'x'.repeat(2001) }, capH)).status === 400);
    check('captain complaint unknown trip_id -> 404',
      (await j('POST', '/api/v1/captain/complaints',
        { type: 'other', description: 'س', trip_id: 'no-such-trip' }, capH)).status === 404);
    check('rider token on captain complaints -> 403 driver_token_required',
      (await j('POST', '/api/v1/captain/complaints',
        { type: 'other', description: 'س' }, riderH)).data.error === 'driver_token_required');
    check('admin token on captain complaints -> 403 driver_token_required',
      (await j('POST', '/api/v1/captain/complaints',
        { type: 'other', description: 'س' }, adminH)).status === 403);
    check('no token on captain complaints -> 401',
      (await j('POST', '/api/v1/captain/complaints',
        { type: 'other', description: 'س' })).status === 401);

    // --- feed publish gate: pending captain cannot publish publicly ---
    const pendingPost = await j('POST', '/api/v1/captain/feed/posts',
      { kind: 'found_item', title: 'محفظة', body: 'لقيت محفظة في التوك توك' }, capH);
    check('pending captain publish -> 403 account_pending',
      pendingPost.status === 403 && pendingPost.data.error === 'account_pending',
      JSON.stringify(pendingPost.data).slice(0, 200));

    await j('POST', `/api/v1/admin/drivers/${capId}/approve`, {}, adminH);
    await j('POST', `/api/v1/admin/drivers/${cap2Id}/approve`, {}, adminH);

    // --- captain lost&found publish ---
    const found = await j('POST', '/api/v1/captain/feed/posts',
      { kind: 'found_item', title: 'محفظة سودا', body: 'راكب نسي محفظة سودا في التوك توك، التواصل مع الإدارة',
        photo_meta: 'wallet.jpg', author_role: 'admin', author_id: 'spoof' }, capH);
    check('approved captain publishes found_item -> 201 author captain',
      found.status === 201 && found.data.post.author_role === 'captain' &&
      found.data.post.author_name === 'كابتن الشكاوى' &&
      found.data.post.author_id === capId && found.data.post.kind === 'found_item',
      JSON.stringify(found.data).slice(0, 250));
    const lost = await j('POST', '/api/v1/feed/posts',
      { kind: 'lost_item', title: 'مفاتيح ضاعت', body: 'ضاعت مني مفاتيح عند السوق' }, capH);
    check('captain token on shared feed endpoint publishes lost_item',
      lost.status === 201 && lost.data.post.author_role === 'captain');
    check('captain news post -> 400 bad_kind (admin only)',
      (await j('POST', '/api/v1/captain/feed/posts',
        { kind: 'news', title: 'خبر', body: 'نص' }, capH)).data.error === 'bad_kind');
    check('captain announcement post -> 400 bad_kind',
      (await j('POST', '/api/v1/feed/posts',
        { kind: 'announcement', title: 'إعلان', body: 'نص' }, capH)).status === 400);
    check('captain duplicate post -> 409',
      (await j('POST', '/api/v1/captain/feed/posts',
        { kind: 'found_item', title: 'محفظة سودا', body: 'راكب نسي محفظة سودا في التوك توك، التواصل مع الإدارة' }, capH)).status === 409);
    check('captain post missing body -> 400',
      (await j('POST', '/api/v1/captain/feed/posts', { kind: 'found_item', title: 'س' }, capH)).status === 400);
    check('rider publish feed -> 403 admin_only',
      (await j('POST', '/api/v1/feed/posts', { kind: 'found_item', title: 'س', body: 'س' }, riderH)).data.error === 'admin_only');
    check('rider token on captain feed -> 403 driver_token_required',
      (await j('POST', '/api/v1/captain/feed/posts', { kind: 'found_item', title: 'س', body: 'س' }, riderH)).status === 403);

    // Suspended captain: no public post, complaint channel stays open.
    await j('POST', `/api/v1/admin/drivers/${cap2Id}/suspend`, { reason: 'تجربة' }, adminH);
    const suspPost = await j('POST', '/api/v1/captain/feed/posts',
      { kind: 'found_item', title: 'شنطة', body: 'شنطة منسية' }, cap2H);
    check('suspended captain publish -> 403 driver_suspended',
      suspPost.status === 403 && suspPost.data.error === 'driver_suspended');
    check('suspended captain complaint still reaches admin',
      (await j('POST', '/api/v1/captain/complaints',
        { type: 'app_problem', description: 'اتوقفت وعايز أعرف السبب' }, cap2H)).status === 201);

    // --- public feed privacy ---
    const pub = await j('GET', '/api/v1/feed/posts');
    const pubFound = pub.data.posts.find((p) => p.id === found.data.post.id);
    check('public feed shows captain lost&found with author name/role',
      !!pubFound && pubFound.author_role === 'captain' && pubFound.author_name === 'كابتن الشكاوى');
    check('public feed hides author_id and captain phone',
      !!pubFound && !('author_id' in pubFound) &&
      !JSON.stringify(pub.data).includes('01011112222'));
    const admFeed = await j('GET', '/api/v1/feed/posts', undefined, adminH);
    const admFound = admFeed.data.posts.find((p) => p.id === found.data.post.id);
    check('admin feed view carries author_id/captain_id',
      admFound.author_id === capId && admFound.captain_id === capId);

    // --- likes: same rules rider + captain ---
    const postId = found.data.post.id;
    const capLike = await j('POST', `/api/v1/feed/posts/${postId}/like`, { liker_id: 'spoofed' }, capH);
    check('captain like -> liked, count 1, liker_role captain',
      capLike.data.liked === true && capLike.data.likes_count === 1 &&
      capLike.data.liker_role === 'captain', JSON.stringify(capLike.data));
    const capFeed = await j('GET', '/api/v1/feed/posts', undefined, capH);
    check('captain feed liked_by_me true',
      capFeed.data.posts.find((p) => p.id === postId).liked_by_me === true);
    const riderFeed = await j('GET', '/api/v1/feed/posts', undefined, riderH);
    check('rider feed liked_by_me false before his like',
      riderFeed.data.posts.find((p) => p.id === postId).liked_by_me === false);
    const riderLike = await j('POST', `/api/v1/feed/posts/${postId}/like`, { liker_id: capId }, riderH);
    check('rider like (spoof ignored) -> count 2, liker_role rider',
      riderLike.data.liked === true && riderLike.data.likes_count === 2 &&
      riderLike.data.liker_role === 'rider');
    const capUnlike = await j('POST', `/api/v1/feed/posts/${postId}/like`, {}, capH);
    check('captain second tap unlikes -> count 1',
      capUnlike.data.liked === false && capUnlike.data.likes_count === 1);
    check('like unknown post -> 404',
      (await j('POST', '/api/v1/feed/posts/nope/like', {}, capH)).status === 404);
    check('like without token -> 401 under REQUIRE_AUTH',
      (await j('POST', `/api/v1/feed/posts/${postId}/like`, { liker_id: 'x' })).status === 401);

    // --- rider complaint unchanged, admin sees both sources ---
    const riderComp = await j('POST', '/api/v1/complaints',
      { type: 'driver_behavior', description: 'السواق كان مستعجل', rider_phone: '01099998888' }, riderH);
    check('rider complaint -> source_role rider',
      riderComp.status === 201 && riderComp.data.complaint.source_role === 'rider' &&
      riderComp.data.complaint.rider_id === rider.data.rider.id);
    const sharedCapComp = await j('POST', '/api/v1/complaints',
      { type: 'app_problem', description: 'التطبيق بيعلق' }, capH);
    check('captain token on shared complaints -> captain source',
      sharedCapComp.status === 201 && sharedCapComp.data.complaint.source_role === 'captain' &&
      sharedCapComp.data.complaint.captain_id === capId);

    const allComp = await j('GET', '/api/v1/complaints', undefined, adminH);
    check('admin list has rider + captain complaints with source_role',
      allComp.data.complaints.some((c) => c.source_role === 'captain' && c.captain_id === capId) &&
      allComp.data.complaints.some((c) => c.source_role === 'rider'));
    const capOnly = await j('GET', '/api/v1/complaints?source_role=captain', undefined, adminH);
    check('admin filter source_role=captain only captains',
      capOnly.data.complaints.length >= 3 &&
      capOnly.data.complaints.every((c) => c.source_role === 'captain'));
    check('admin filter bad source_role -> 400',
      (await j('GET', '/api/v1/complaints?source_role=driver', undefined, adminH)).status === 400);
    check('captain cannot list all complaints (admin_only)',
      (await j('GET', '/api/v1/complaints', undefined, capH)).data.error === 'admin_only');
    check('rider cannot list all complaints (admin_only)',
      (await j('GET', '/api/v1/complaints', undefined, riderH)).status === 403);

    // --- captain own lists are his alone ---
    const own = await j('GET', '/api/v1/captain/complaints', undefined, capH);
    check('captain own complaints list = only his',
      own.data.complaints.length === 2 &&
      own.data.complaints.every((c) => c.captain_id === capId),
      JSON.stringify(own.data.complaints.map((c) => c.captain_id)));
    const own2 = await j('GET', '/api/v1/captain/complaints', undefined, cap2H);
    check('second captain sees only his own complaint',
      own2.data.complaints.length === 1 && own2.data.complaints[0].captain_id === cap2Id);
    const ownPosts = await j('GET', '/api/v1/captain/feed/posts', undefined, capH);
    check('captain own feed posts = his lost&found only',
      ownPosts.data.posts.length === 2 &&
      ownPosts.data.posts.every((p) => p.author_role === 'captain' && p.author_id === capId));

    // --- trip_id reference: only a trip HE drove ---
    await j('POST', `/api/v1/drivers/${capId}/online`,
      { online: true, lat: 25.9160, lng: 32.7635 }, capH);
    const regions = await j('GET', '/api/v1/regions?kind=governorate');
    const qena = regions.data.regions.find((r) => r.name_ar === 'قنا');
    const detail = await j('GET', `/api/v1/regions/${qena.id}`);
    const qus = detail.data.markazes.find((m) => m.name_ar === 'قوص');
    const trip = await j('POST', '/api/v1/trips', {
      rider_id: rider.data.rider.id, region_id: qus.id, kind: 'ride', vehicle_type_key: 'tuk-tuk',
      from_name: 'السوق', from_lat: 25.9157, from_lng: 32.7630,
      to_name: 'المستشفى', to_lat: 25.92, to_lng: 32.77 }, riderH);
    const tripId = trip.data.trip.id;
    const notMine = await j('POST', '/api/v1/captain/complaints',
      { type: 'rider_behavior', description: 'قبل ما أقبل المشوار', trip_id: tripId }, capH);
    check('complaint trip_id not yet his -> 403 not_your_trip',
      notMine.status === 403 && notMine.data.error === 'not_your_trip',
      JSON.stringify(notMine.data));
    const accept = await j('POST', `/api/v1/trips/${tripId}/offer/respond`,
      { driver_id: capId, decision: 'accept' }, capH);
    check('captain accepts trip', accept.data.trip?.driver_id === capId,
      JSON.stringify(accept.data).slice(0, 200));
    const withTrip = await j('POST', '/api/v1/captain/complaints',
      { type: 'rider_behavior', description: 'الراكب لغى بعد ما وصلت', trip_id: tripId }, capH);
    check('complaint with own trip_id -> 201 trip + target rider linked, phone hidden',
      withTrip.status === 201 && withTrip.data.complaint.trip_id === tripId &&
      withTrip.data.complaint.target_rider_id === rider.data.rider.id &&
      !('target_rider_phone' in withTrip.data.complaint));

    console.log(`\n${pass} passed, ${fail} failed`);
    if (fail) process.exitCode = 1;
  } finally {
    child.kill('SIGKILL');
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
