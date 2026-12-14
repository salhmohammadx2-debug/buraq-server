// Real photo upload/display (Saleh's order): rider/captain photos are no
// longer metadata-only. The actual image bytes are stored as a DB BLOB
// under a random id (no filesystem path is ever derived from user input,
// so path traversal has nothing to traverse) and are served ONLY to an
// admin (owner or helper) or to the uploader himself — never publicly,
// never to another rider/captain. Type is decided by magic bytes, never
// by the claimed name/type: jpeg/png/webp only, <= 5 MB decoded.
import { randomUUID, createHash } from 'node:crypto';
import { row, all, run, nowIso } from './db.js';
import { createRateLimiter, envLimit } from './rate-limit.js';

export const PHOTO_MAX_BYTES = 5 * 1024 * 1024;
// Base64 inflates by 4/3; the upload route gets this JSON body cap and
// every other route keeps the small default cap.
export const PHOTO_BODY_MAX_BYTES = Math.ceil(PHOTO_MAX_BYTES * 4 / 3) + 64 * 1024;
const PHOTO_KINDS = ['personal', 'vehicle', 'document', 'vehicle_change'];
const MAX_PHOTOS_PER_OWNER = 100;
const MAX_PHOTO_BYTES_PER_OWNER = 50 * 1024 * 1024;
const uploadLimiter = createRateLimiter({
  max: envLimit('PHOTO_UPLOAD_MAX_PER_HOUR', 120), windowMs: 3600000 });

// Magic-byte sniffing. Returns the real mime or null. A renamed
// executable / HTML / SVG / PDF never passes, whatever it claims to be.
export function sniffImageMime(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
      buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return 'image/png';
  }
  if (buf.toString('ascii', 0, 4) === 'RIFF' &&
      buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function photoMeta(p) {
  return { photo_id: p.id, id: p.id, kind: p.kind, category: p.category || '',
    name: p.original_name || '', type: p.mime, mime: p.mime, size: p.size,
    owner_role: p.owner_role, created_at: p.created_at };
}

// Metadata only (never bytes) for admin/self views.
export function photoMetaList(ownerRole, ownerId) {
  return all(`SELECT id, owner_role, owner_id, kind, category, mime, size,
                     original_name, created_at
                FROM photos WHERE owner_role=? AND owner_id=?
               ORDER BY created_at, rowid`, ownerRole, ownerId).map(photoMeta);
}

export function deletePhotosFor(ownerRole, ownerId) {
  return run('DELETE FROM photos WHERE owner_role=? AND owner_id=?',
    ownerRole, ownerId).changes;
}

// Vehicle-change photos: an entry carrying a photo_id must be a real
// photo owned by THIS captain (nobody attaches somebody else's photo);
// the entry is rewritten from the stored truth. Legacy metadata-only
// entries (name/type/size, no photo_id) pass through unchanged so old
// requests stay readable — the admin app labels them unavailable.
export function normalizeOwnedPhotoEntries(ownerRole, ownerId, photos) {
  const out = [];
  for (const x of photos) {
    const pid = x && typeof x === 'object'
      ? (x.photo_id || x.id || null) : null;
    if (!pid) { out.push(x); continue; }
    if (typeof pid !== 'string' || !/^[0-9a-f-]{36}$/i.test(pid)) return null;
    const p = row('SELECT * FROM photos WHERE id=?', pid);
    if (!p || p.owner_role !== ownerRole || p.owner_id !== ownerId) return null;
    out.push(photoMeta(p));
  }
  return out;
}

function decodeImageBody(body) {
  let b64 = null, declared = '';
  if (typeof body.data_base64 === 'string') {
    b64 = body.data_base64.trim();
    declared = typeof body.type === 'string' ? body.type.trim().toLowerCase() : '';
  } else if (typeof body.data_url === 'string') {
    const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/
      .exec(body.data_url.trim());
    if (!m) return { error: 'photo_invalid' };
    declared = m[1]; b64 = m[2];
  } else {
    return { error: 'photo_data_required' };
  }
  if (b64 && b64.length > Math.ceil(PHOTO_MAX_BYTES * 4 / 3) + 8) {
    return { error: 'photo_too_large', status: 413 };
  }
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) {
    return { error: 'photo_invalid' };
  }
  const buf = Buffer.from(b64, 'base64');
  // Round-trip check: non-canonical base64 (ignored junk) is refused.
  if (buf.toString('base64') !== b64) return { error: 'photo_invalid' };
  if (buf.length === 0) return { error: 'photo_invalid' };
  if (buf.length > PHOTO_MAX_BYTES) return { error: 'photo_too_large', status: 413 };
  const mime = sniffImageMime(buf);
  if (!mime) return { error: 'photo_type_not_allowed', status: 415 };
  const declaredNorm = declared === 'image/jpg' ? 'image/jpeg' : declared;
  if (declaredNorm && declaredNorm !== mime) {
    return { error: 'photo_type_mismatch', status: 415 };
  }
  return { buf, mime };
}

export function registerPhotoRoutes(route, { cleanText }) {
  function uploadPhoto(req, params, body, auth) {
    // Authenticated rider/captain uploading HIS OWN photo. The owner is
    // the token subject, never a body field. Admins do not upload here.
    if (!auth || !['rider', 'driver'].includes(auth.role)) {
      return { status: 403, error: 'login_required' };
    }
    const ownerRole = auth.role, ownerId = auth.subjectId;
    const acct = ownerRole === 'driver'
      ? row('SELECT id, documents_meta FROM drivers WHERE id=? AND is_demo=0', ownerId)
      : row('SELECT id FROM riders WHERE id=?', ownerId);
    if (!acct) return { status: 403, error: 'login_required' };
    const rl = uploadLimiter.hit(`${ownerRole}:${ownerId}`);
    if (!rl.allowed) {
      return { status: 429, error: 'too_many_requests',
        retry_after_seconds: rl.retry_after_seconds };
    }
    const kind = body.kind === undefined ? 'document' : body.kind;
    if (!PHOTO_KINDS.includes(kind)) return { status: 400, error: 'photo_kind_invalid' };
    if (ownerRole === 'rider' && kind !== 'personal') {
      return { status: 400, error: 'photo_kind_invalid' };
    }
    const category = body.category === undefined ? '' : cleanText(body.category, 80);
    if (category === null) return { status: 400, error: 'photo_category_invalid' };
    // Original name is display metadata only: basename, bounded, and
    // never used as a path (storage is a BLOB under a random id).
    let name = '';
    if (body.name !== undefined) {
      if (typeof body.name !== 'string') return { status: 400, error: 'photo_name_invalid' };
      name = body.name.split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120);
    }
    const decoded = decodeImageBody(body);
    if (decoded.error) {
      return { status: decoded.status || 400, error: decoded.error,
        max_bytes: PHOTO_MAX_BYTES };
    }
    const usage = row(`SELECT COUNT(*) AS c, COALESCE(SUM(size),0) AS bytes
                         FROM photos WHERE owner_role=? AND owner_id=?`,
      ownerRole, ownerId);
    if (usage.c >= MAX_PHOTOS_PER_OWNER ||
        usage.bytes + decoded.buf.length > MAX_PHOTO_BYTES_PER_OWNER) {
      return { status: 409, error: 'photo_quota_exceeded' };
    }
    const id = randomUUID();
    run(`INSERT INTO photos
           (id, owner_role, owner_id, kind, category, mime, size, sha256,
            original_name, data)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      id, ownerRole, ownerId, kind, category, decoded.mime, decoded.buf.length,
      createHash('sha256').update(decoded.buf).digest('hex'), name, decoded.buf);
    const meta = photoMeta(row('SELECT * FROM photos WHERE id=?', id));
    // Attach where the admin already looks: a captain's registration /
    // document / vehicle / personal photos join his documents_meta (the
    // applications + person pages render them). Vehicle-change photos
    // are attached by id when he submits the request (validated there),
    // so they are not duplicated into his current documents.
    if (ownerRole === 'driver' && kind !== 'vehicle_change') {
      let docs = {};
      try { docs = JSON.parse(acct.documents_meta || '{}'); } catch { docs = {}; }
      if (!Array.isArray(docs.uploaded_photos)) docs.uploaded_photos = [];
      docs.uploaded_photos = [...docs.uploaded_photos.slice(-59), meta];
      run('UPDATE drivers SET documents_meta=?, updated_at=? WHERE id=?',
        JSON.stringify(docs), nowIso(), ownerId);
    }
    // Rider personal photo: keep the small captain-card data URL in sync
    // (only when small — the client already resizes to a tiny jpeg).
    if (ownerRole === 'rider' && kind === 'personal' &&
        decoded.buf.length <= 300 * 1024) {
      run('UPDATE riders SET photo=?, updated_at=? WHERE id=?',
        `data:${decoded.mime};base64,${decoded.buf.toString('base64')}`,
        nowIso(), ownerId);
    }
    return { status: 201, photo: meta };
  }
  route('POST', '/api/v1/photos', uploadPhoto, { maxBodyBytes: PHOTO_BODY_MAX_BYTES });
  route('POST', '/photos', uploadPhoto, { maxBodyBytes: PHOTO_BODY_MAX_BYTES });

  function getPhoto(req, params, body, auth) {
    // Admin (owner/helper) or the uploader only. Anonymous and other
    // riders/captains get nothing — there is no public photo URL.
    if (!auth || !['rider', 'driver', 'admin'].includes(auth.role)) {
      return { status: 401, error: 'unauthorized' };
    }
    const id = params.id || '';
    // Random-UUID ids only: anything path-like is simply not a photo.
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      return { status: 404, error: 'photo_not_found' };
    }
    const p = row('SELECT * FROM photos WHERE id=?', id);
    if (!p) return { status: 404, error: 'photo_not_found' };
    const isAdmin = auth.role === 'admin';
    const isOwner = auth.role === p.owner_role && auth.subjectId === p.owner_id;
    if (!isAdmin && !isOwner) return { status: 403, error: 'photo_forbidden' };
    return { __binary: Buffer.from(p.data), contentType: p.mime, status: 200 };
  }
  route('GET', '/api/v1/photos/:id', getPhoto);
  route('GET', '/photos/:id', getPhoto);

  function listMyPhotos(req, params, body, auth) {
    if (!auth || !['rider', 'driver'].includes(auth.role)) {
      return { status: 403, error: 'login_required' };
    }
    return { photos: photoMetaList(auth.role, auth.subjectId) };
  }
  route('GET', '/api/v1/photos', listMyPhotos);
  route('GET', '/photos', listMyPhotos);
}
