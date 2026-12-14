// Real photo upload/display (Saleh's order): authenticated rider/captain
// uploads actual image bytes (jpeg/png/webp, magic-byte sniffed, <=5MB),
// stored under a random id; served ONLY to admin (owner/helper) or the
// uploader. Unauthenticated/stranger/traversal/spoofed-type all refused.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const PORT = 34993;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-photos-test-'));
const env = { ...process.env, PORT: String(PORT), DB_PATH: join(tmp, 'test.db'),
  REQUIRE_AUTH: 'true', ALLOW_DEV_OTP: 'false', REQUIRE_PASSWORD: 'false',
  ADMIN_TOKEN: 'test-admin-token' };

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
const sha = (b) => createHash('sha256').update(b).digest('hex');

// A real 1x1 PNG and a minimal real JPEG header+body / WebP container.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64');
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.from('buraq-jpeg-payload'), Buffer.from([0xff, 0xd9])]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([16, 0, 0, 0]),
  Buffer.from('WEBPVP8 '), Buffer.from('payload!')]);

async function main() {
  console.log('Buraq real photos test');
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

    // Captain + rider + stranger accounts.
    const cap = await j('POST', '/api/v1/drivers/register', {
      name: 'كابتن صور', phone: '01022223333', vehicle_type: 'tuk-tuk',
      tier: 'unverified', documents: {} });
    const capId = cap.data.driver.id, capH = bearer(cap.data.token);
    const rider = await j('POST', '/api/v1/auth/register', {
      name: 'راكب صور', phone: '01033334444', password: 'rider-pass-123' });
    const riderH = bearer(rider.data.token);
    const stranger = await j('POST', '/api/v1/auth/register', {
      name: 'غريب', phone: '01044445555', password: 'stranger-pass-1' });
    const strangerH = bearer(stranger.data.token);
    check('accounts created', !!capId && !!rider.data.token && !!stranger.data.token,
      JSON.stringify({ cap: cap.status, rider: rider.status, stranger: stranger.status }));

    // Unauthenticated upload refused.
    const noAuth = await j('POST', '/api/v1/photos', {
      kind: 'vehicle', name: 'x.png', type: 'image/png',
      data_base64: PNG.toString('base64') });
    check('unauthenticated upload refused 401', noAuth.status === 401, String(noAuth.status));

    // Captain uploads a real PNG (traversal-y name is display-only).
    const up1 = await j('POST', '/api/v1/photos', {
      kind: 'vehicle', category: 'صور المركبة', name: '../../etc/evil.png',
      type: 'image/png', data_base64: PNG.toString('base64') }, capH);
    check('captain PNG upload 201 with random id + sniffed mime',
      up1.status === 201 && /^[0-9a-f-]{36}$/.test(up1.data.photo.photo_id) &&
      up1.data.photo.mime === 'image/png' && up1.data.photo.size === PNG.length &&
      up1.data.photo.name === 'evil.png', JSON.stringify(up1.data).slice(0, 250));
    const photoId = up1.data.photo.photo_id;

    // Admin fetches IDENTICAL bytes.
    const adminGet = await fetch(`${BASE}/api/v1/photos/${photoId}`, { headers: adminH });
    const adminBytes = Buffer.from(await adminGet.arrayBuffer());
    check('admin fetches identical PNG bytes',
      adminGet.status === 200 && sha(adminBytes) === sha(PNG) &&
      (adminGet.headers.get('content-type') || '').includes('image/png') &&
      adminGet.headers.get('x-content-type-options') === 'nosniff');
    // Uploader fetches his own.
    const ownGet = await fetch(`${BASE}/api/v1/photos/${photoId}`, { headers: capH });
    check('uploader fetches own photo identical',
      ownGet.status === 200 && sha(Buffer.from(await ownGet.arrayBuffer())) === sha(PNG));
    // Stranger + unauthenticated denied, bytes never leak.
    const strangerGet = await fetch(`${BASE}/api/v1/photos/${photoId}`, { headers: strangerH });
    const strangerBody = Buffer.from(await strangerGet.arrayBuffer());
    check('stranger rider denied 403, no bytes',
      strangerGet.status === 403 && sha(strangerBody) !== sha(PNG));
    const anonGet = await fetch(`${BASE}/api/v1/photos/${photoId}`);
    check('unauthenticated fetch denied 401', anonGet.status === 401);
    // Traversal / malformed ids are just not-found, never a file.
    for (const bad of ['..%2F..%2Fetc%2Fpasswd', '....//....//etc/passwd',
        `${photoId}%2F..%2Fsecret`, 'not-a-uuid']) {
      const r = await fetch(`${BASE}/api/v1/photos/${bad}`, { headers: adminH });
      check(`traversal id refused (${bad.slice(0, 24)})`, r.status === 404, String(r.status));
    }

    // Sniffing: spoofed / mismatched / non-image payloads refused.
    const spoof = await j('POST', '/api/v1/photos', {
      kind: 'document', name: 'license.png', type: 'image/png',
      data_base64: Buffer.from('<script>alert(1)</script>').toString('base64') }, capH);
    check('HTML disguised as PNG refused 415', spoof.status === 415 &&
      spoof.data.error === 'photo_type_not_allowed', JSON.stringify(spoof.data));
    const mismatch = await j('POST', '/api/v1/photos', {
      kind: 'document', name: 'x.jpg', type: 'image/jpeg',
      data_base64: PNG.toString('base64') }, capH);
    check('PNG claiming jpeg refused 415 mismatch', mismatch.status === 415 &&
      mismatch.data.error === 'photo_type_mismatch');
    const pdf = await j('POST', '/api/v1/photos', {
      kind: 'document', name: 'x.pdf', type: 'application/pdf',
      data_base64: Buffer.from('%PDF-1.4 fake').toString('base64') }, capH);
    check('PDF refused (images only)', pdf.status === 415);
    const badB64 = await j('POST', '/api/v1/photos', {
      kind: 'document', data_base64: '!!!not-base64!!!' }, capH);
    check('invalid base64 refused 400', badB64.status === 400);
    const noData = await j('POST', '/api/v1/photos', { kind: 'document' }, capH);
    check('missing image data refused 400', noData.status === 400);
    const badKind = await j('POST', '/api/v1/photos', {
      kind: 'passport', data_base64: PNG.toString('base64') }, capH);
    check('unknown kind refused 400', badKind.status === 400);

    // Oversize: >5MB decoded refused 413 (valid PNG magic, huge body).
    const big = Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024, 7)]);
    const tooBig = await j('POST', '/api/v1/photos', {
      kind: 'vehicle', type: 'image/png', data_base64: big.toString('base64') }, capH);
    check('over-5MB image refused 413', tooBig.status === 413 &&
      tooBig.data.error === 'photo_too_large', `${tooBig.status} ${JSON.stringify(tooBig.data)}`);

    // JPEG + WebP accepted by magic bytes.
    const upJ = await j('POST', '/api/v1/photos', {
      kind: 'personal', category: 'صورك الشخصية', name: 'me.jpg',
      type: 'image/jpeg', data_base64: JPEG.toString('base64') }, capH);
    check('captain JPEG personal upload 201', upJ.status === 201 &&
      upJ.data.photo.mime === 'image/jpeg');
    const upW = await j('POST', '/api/v1/photos', {
      kind: 'document', name: 'doc.webp', type: 'image/webp',
      data_base64: WEBP.toString('base64') }, capH);
    check('captain WebP upload 201', upW.status === 201 &&
      upW.data.photo.mime === 'image/webp');

    // Attached where admin looks: applications queue + admin driver list
    // carry photo metadata (ids), never bytes.
    const queue = await j('GET', '/api/v1/admin/applications', undefined, adminH);
    const app = (queue.data.applications || []).find((a) => a.id === capId);
    check('admin applications queue carries uploaded photo ids',
      !!app && Array.isArray(app.photos) &&
      app.photos.some((p) => p.photo_id === photoId) &&
      JSON.stringify(app.documents).includes(photoId) &&
      !JSON.stringify(app).includes(PNG.toString('base64').slice(0, 40)),
      JSON.stringify(app && app.photos).slice(0, 250));
    const queueStranger = await j('GET', '/api/v1/admin/applications', undefined, strangerH);
    check('applications queue still admin-only', queueStranger.status === 403);

    // Rider personal photo via data_url; admin sees it in riders list.
    const upR = await j('POST', '/api/v1/photos', {
      kind: 'personal', category: 'صورة شخصية', name: 'rider.png',
      data_url: `data:image/png;base64,${PNG.toString('base64')}` }, riderH);
    check('rider personal upload 201', upR.status === 201, JSON.stringify(upR.data));
    const riderPhotoId = upR.data.photo.photo_id;
    const riders = await j('GET', '/api/v1/admin/riders', undefined, adminH);
    const rRow = (riders.data.riders || []).find((r) => r.id === rider.data.rider.id);
    check('admin riders list carries rider photo id',
      !!rRow && (rRow.photos || []).some((p) => p.photo_id === riderPhotoId));
    const capSteal = await fetch(`${BASE}/api/v1/photos/${riderPhotoId}`, { headers: capH });
    check('captain cannot fetch rider photo 403', capSteal.status === 403);
    const riderBadKind = await j('POST', '/api/v1/photos', {
      kind: 'vehicle', data_base64: PNG.toString('base64') }, riderH);
    check('rider vehicle-kind upload refused', riderBadKind.status === 400);

    // Vehicle-change: real photo attaches by id after approval; a
    // stranger's photo id is refused; legacy metadata still readable.
    await j('POST', `/api/v1/admin/drivers/${capId}/approve`, {}, adminH);
    const upVc = await j('POST', '/api/v1/photos', {
      kind: 'vehicle_change', category: 'صور المركبة الجديدة', name: 'new.png',
      type: 'image/png', data_base64: PNG.toString('base64') }, capH);
    check('vehicle-change photo upload 201', upVc.status === 201);
    const vcBad = await j('POST', '/api/v1/drivers/me/vehicle-change', {
      vehicle_type: 'motorcycle', tier: 'unverified',
      photos: [{ photo_id: riderPhotoId }] }, capH);
    check('attaching another person\'s photo refused 400',
      vcBad.status === 400 && vcBad.data.error === 'photo_not_owned',
      JSON.stringify(vcBad.data));
    const vc = await j('POST', '/api/v1/drivers/me/vehicle-change', {
      vehicle_type: 'motorcycle', tier: 'unverified',
      photos: [{ photo_id: upVc.data.photo.photo_id },
        { name: 'old-front.jpg', type: 'image/jpeg', size: 2222 }] }, capH);
    check('vehicle change with real + legacy photo entries 201',
      vc.status === 201 &&
      vc.data.vehicle_change.documents.photos[0].photo_id === upVc.data.photo.photo_id &&
      vc.data.vehicle_change.documents.photos[1].name === 'old-front.jpg' &&
      !vc.data.vehicle_change.documents.photos[1].photo_id,
      JSON.stringify(vc.data).slice(0, 300));
    const queue2 = await j('GET', '/api/v1/admin/applications', undefined, adminH);
    const vcRow = (queue2.data.vehicle_changes || [])[0];
    check('admin queue vehicle-change carries real photo id',
      !!vcRow && vcRow.documents.photos[0].photo_id === upVc.data.photo.photo_id);
    const vcBytes = await fetch(
      `${BASE}/api/v1/photos/${upVc.data.photo.photo_id}`, { headers: adminH });
    check('admin fetches vehicle-change photo identical',
      vcBytes.status === 200 &&
      sha(Buffer.from(await vcBytes.arrayBuffer())) === sha(PNG));

    // Own list endpoint: metadata only.
    const mine = await j('GET', '/api/v1/photos', undefined, capH);
    check('captain own photo list (metadata only)',
      mine.status === 200 && mine.data.photos.length >= 4 &&
      !JSON.stringify(mine.data).includes(PNG.toString('base64').slice(0, 40)));
    const mineAnon = await j('GET', '/api/v1/photos');
    check('anonymous photo list refused', mineAnon.status === 401);

    // Deleting the account deletes his photos.
    const del = await j('POST', `/api/v1/admin/drivers/${capId}/delete`, {}, adminH);
    const afterDel = await fetch(`${BASE}/api/v1/photos/${photoId}`, { headers: adminH });
    check('account delete removes photos', del.status === 200 && afterDel.status === 404,
      `${del.status} ${afterDel.status}`);
  } finally {
    child.kill();
  }
  console.log(`\nphotos: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
