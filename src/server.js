// Buraq backend server — pilot version.
// Plain Node.js HTTP + WebSocket, SQLite storage. No build step.
// Runs identically on a local PC, a free cloud VM, or a VPS (config only).
//
// Rules enforced here (never trust the client alone):
//  - Sequential dispatch: one driver at a time, nearest first, never broadcast.
//  - Meter floor: fares come from vehicle_types (placeholders until the admin sets them).
//  - Privacy: driver phone numbers are NEVER sent to riders.
//  - Cash only: no wallet, no electronic payment anywhere.
//  - A trip ends only by rider cancel (or completion); closing the app never ends it.
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { config } from './config.js';
import { db, row, all, run, nowIso } from './db.js';
import { seedIfEmpty, qusRegionId } from './seed.js';
import { authenticate, requireRole, ensureAdminToken, issueToken } from './auth.js';
import { requestOtp, verifyOtp } from './otp.js';
import { sendPush, notifyTripEvent } from './notify.js';

seedIfEmpty();
const ADMIN_TOKEN = ensureAdminToken();
const VERSION = '0.1.0-pilot';

// ---------- helpers ----------
function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 2 * 1024 * 1024) req.destroy(); });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch { reject(new Error('bad_json')); }
    });
    req.on('error', reject);
  });
}
function haversineKm(aLat, aLng, bLat, bLng) {
  const R = 6371, dLa = (bLat - aLat) * Math.PI / 180, dLn = (bLng - aLng) * Math.PI / 180;
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(aLat * Math.PI / 180) * Math.cos(bLat * Math.PI / 180) * Math.sin(dLn / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function publicDriver(d) {
  if (!d) return null;
  const { phone, ...rest } = d; // phone NEVER leaves the server toward riders
  return rest;
}
function publicTrip(t) {
  if (!t) return null;
  return { ...t, offered_driver_ids: JSON.parse(t.offered_driver_ids || '[]') };
}
function fareFor(regionId, vehicleKey, distanceKm) {
  const vt = row('SELECT * FROM vehicle_types WHERE region_id=? AND key=? AND active=1', regionId, vehicleKey)
    || row('SELECT * FROM vehicle_types WHERE region_id IS NULL AND key=? AND active=1', vehicleKey);
  if (!vt) return { fare: null, vehicleType: null };
  const fare = distanceKm == null ? null : +(vt.flag_fall + vt.per_km * distanceKm).toFixed(2);
  return { fare, vehicleType: vt };
}

// ---------- WebSocket hub ----------
const tripRooms = new Map(); // tripId -> Set<ws>
const adminSockets = new Set();
function emitToTrip(tripId, event) {
  const room = tripRooms.get(tripId);
  if (!room) return;
  const msg = JSON.stringify(event);
  for (const ws of room) { if (ws.readyState === 1) ws.send(msg); }
}
function emitToAdmins(event) {
  const msg = JSON.stringify(event);
  for (const ws of adminSockets) { if (ws.readyState === 1) ws.send(msg); }
}
function broadcastTrip(trip) {
  const t = publicTrip(getTrip(trip.id));
  emitToTrip(trip.id, { type: 'trip.updated', trip: t });
  emitToAdmins({ type: 'trip.updated', trip: t });
}
function getTrip(id) { return row('SELECT * FROM trips WHERE id=?', id); }

// ---------- sequential dispatch ----------
function offerNextDriver(trip) {
  const offered = JSON.parse(trip.offered_driver_ids || '[]');
  const drivers = all(
    `SELECT * FROM drivers WHERE online=1 AND vehicle_type_key=? AND region_id=? AND lat IS NOT NULL`,
    trip.vehicle_type_key, trip.region_id);
  const ranked = drivers
    .filter((d) => !offered.includes(d.id))
    .map((d) => ({ d, dist: haversineKm(trip.from_lat, trip.from_lng, d.lat, d.lng) }))
    .sort((a, b) => a.dist - b.dist);
  if (!ranked.length) {
    run('UPDATE trips SET status=?, offer_status=?, current_offer_driver_id=NULL, updated_at=? WHERE id=?',
      'requested', 'none_available', nowIso(), trip.id);
    const t = getTrip(trip.id);
    broadcastTrip(t);
    notifyTripEvent(t, 'لا يوجد سواق متاح', 'لا يوجد سواق متاح من هذا النوع الآن. حاول مرة أخرى.');
    return { offered: false, reason: 'none_available' };
  }
  const next = ranked[0].d;
  offered.push(next.id);
  run(`UPDATE trips SET status='offered', offer_status='pending', current_offer_driver_id=?,
      offered_driver_ids=?, driver_id=NULL, updated_at=? WHERE id=?`,
    next.id, JSON.stringify(offered), nowIso(), trip.id);
  const t = getTrip(trip.id);
  broadcastTrip(t);
  emitToTrip(trip.id, { type: 'trip.offered', trip: publicTrip(t), driver: publicDriver(next), distance_km: +ranked[0].dist.toFixed(2) });
  sendPush({ subjectRole: 'driver', subjectId: next.id, tripId: trip.id, title: 'طلب جديد', body: `طلب ${trip.kind} في منطقتك` });
  return { offered: true, driver: publicDriver(next) };
}

// ---------- routes ----------
const routes = [];
function route(method, pattern, handler, opts = {}) { routes.push({ method, pattern: pattern.split('/').filter(Boolean), handler, opts }); }

function matchRoute(method, path) {
  const parts = path.split('/').filter(Boolean);
  for (const r of routes) {
    if (r.method !== method || r.pattern.length !== parts.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < parts.length; i++) {
      if (r.pattern[i].startsWith(':')) params[r.pattern[i].slice(1)] = decodeURIComponent(parts[i]);
      else if (r.pattern[i] !== parts[i]) { ok = false; break; }
    }
    if (ok) return { ...r, params };
  }
  return null;
}

// Health / version
route('GET', '/health', () => ({ ok: true, version: VERSION, service: 'buraq-server',
  regions: row('SELECT COUNT(*) AS c FROM regions').c, db: 'sqlite', realtime: 'websocket' }));
route('GET', '/version', () => ({ version: VERSION, api: 'v1', pilot: true,
  note: 'Pilot backend. SMS/push/real dispatch are stubs until providers exist.' }));

// Regions
route('GET', '/api/v1/regions', (req) => {
  const { kind, parent_id, active } = req.query;
  let sql = 'SELECT * FROM regions WHERE 1=1', p = [];
  if (kind) { sql += ' AND kind=?'; p.push(kind); }
  if (parent_id) { sql += ' AND parent_id=?'; p.push(parent_id); }
  if (active === '1') { sql += ' AND is_active=1'; }
  sql += ' ORDER BY name_ar';
  return { regions: all(sql, ...p) };
});
route('GET', '/api/v1/regions/:id', (req, params) => {
  const r = row('SELECT * FROM regions WHERE id=?', params.id);
  if (!r) return { status: 404, error: 'region_not_found' };
  return { region: r, markazes: all('SELECT * FROM regions WHERE parent_id=? ORDER BY name_ar', r.id) };
});

// Vehicle types / fares (public read; admin write)
route('GET', '/api/v1/vehicle-types', (req) => {
  const regionId = req.query.region_id || qusRegionId();
  const rows = all('SELECT * FROM vehicle_types WHERE (region_id=? OR region_id IS NULL) AND active=1 ORDER BY section, key', regionId);
  // Region-specific rows win over global defaults.
  const byKey = new Map();
  for (const r of rows) { if (!byKey.has(r.key) || r.region_id) byKey.set(r.key, r); } // region row always wins over global
  return { region_id: regionId, vehicle_types: [...byKey.values()] };
});
route('GET', '/api/v1/fares', (req) => {
  const regionId = req.query.region_id || qusRegionId();
  const distanceKm = req.query.distance_km ? Number(req.query.distance_km) : null;
  const rows = all('SELECT * FROM vehicle_types WHERE (region_id=? OR region_id IS NULL) AND active=1', regionId);
  const byKey = new Map();
  for (const r of rows) { if (!byKey.has(r.key) || r.region_id) byKey.set(r.key, r); } // region row always wins over global
  const fares = [...byKey.values()].map((vt) => ({
    ...vt,
    fare: distanceKm == null ? null : +(vt.flag_fall + vt.per_km * distanceKm).toFixed(2),
    note: vt.fare_source === 'placeholder' ? 'PLACEHOLDER fare — set by the admin app later' : undefined,
  }));
  return { region_id: regionId, distance_km: distanceKm, fares };
});

// Drivers (public view never includes phone numbers)
route('GET', '/api/v1/drivers', (req) => {
  const { region_id, vehicle_type_key, online } = req.query;
  let sql = 'SELECT * FROM drivers WHERE 1=1', p = [];
  if (region_id) { sql += ' AND region_id=?'; p.push(region_id); }
  if (vehicle_type_key) { sql += ' AND vehicle_type_key=?'; p.push(vehicle_type_key); }
  if (online === '1') { sql += ' AND online=1'; }
  return { drivers: all(sql, ...p).map(publicDriver) };
});
route('POST', '/api/v1/drivers', (req, params, body, auth) => {
  if (!requireRole(auth, 'admin')) return { status: 403, error: 'admin_only' };
  const id = randomUUID();
  run('INSERT INTO drivers (id, name, phone, verified, rating, trips_count, vehicle_type_key, vehicle_model, plate, region_id, lat, lng, online, is_demo) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    id, body.name, body.phone || null, body.verified ? 1 : 0, body.rating || 5, 0,
    body.vehicle_type_key, body.vehicle_model || '', body.plate || '', body.region_id || null,
    body.lat ?? null, body.lng ?? null, body.online ? 1 : 0, body.is_demo === false ? 0 : 1);
  return { status: 201, driver: publicDriver(row('SELECT * FROM drivers WHERE id=?', id)) };
});
route('PUT', '/api/v1/drivers/:id/location', (req, params, body) => {
  const d = row('SELECT * FROM drivers WHERE id=?', params.id);
  if (!d) return { status: 404, error: 'driver_not_found' };
  run('UPDATE drivers SET lat=?, lng=?, online=? WHERE id=?', body.lat, body.lng, body.online === undefined ? d.online : (body.online ? 1 : 0), d.id);
  const updated = row('SELECT * FROM drivers WHERE id=?', d.id);
  emitToAdmins({ type: 'driver.location', driver: publicDriver(updated) });
  return { driver: publicDriver(updated) };
});

// Auth / registration (OTP stubbed — see src/otp.js)
route('POST', '/api/v1/auth/register', (req, params, body) => {
  if (!body.name || !body.phone) return { status: 400, error: 'name_and_phone_required' };
  let rider = row('SELECT * FROM riders WHERE phone=?', body.phone);
  if (!rider) {
    const id = randomUUID();
    run('INSERT INTO riders (id, name, phone) VALUES (?,?,?)', id, body.name, body.phone);
    rider = row('SELECT * FROM riders WHERE id=?', id);
  }
  const otp = requestOtp(body.phone);
  const token = issueToken('rider', rider.id);
  return { status: 201, rider, token, otp_required: true, otp_stub: otp.stub,
    note: 'Phone verification is STUBBED: no SMS is sent until a real provider is connected.' };
});
route('POST', '/api/v1/auth/otp/request', (req, params, body) => {
  if (!body.phone) return { status: 400, error: 'phone_required' };
  return { ...requestOtp(body.phone), phone: body.phone };
});
route('POST', '/api/v1/auth/otp/verify', (req, params, body) => {
  if (!body.phone || body.code === undefined) return { status: 400, error: 'phone_and_code_required' };
  const v = verifyOtp(body.phone, body.code);
  if (!v.ok) return { status: 400, ...v };
  const rider = row('SELECT * FROM riders WHERE phone=?', body.phone);
  return { verified: true, rider, token: rider ? issueToken('rider', rider.id) : undefined, dev_stub: v.dev_stub };
});

// Trips
route('POST', '/api/v1/trips', (req, params, body, auth) => {
  const regionId = body.region_id || qusRegionId();
  const kind = body.kind || 'ride';
  if (!['ride', 'shipping', 'order', 'shared'].includes(kind)) return { status: 400, error: 'bad_kind' };
  if (body.from_lat === undefined || body.from_lng === undefined) return { status: 400, error: 'from_location_required' };
  const distanceKm = body.distance_km != null ? Number(body.distance_km)
    : (body.to_lat != null ? +haversineKm(body.from_lat, body.from_lng, body.to_lat, body.to_lng).toFixed(2) : null);
  const { fare } = kind === 'shipping' ? { fare: null } : fareFor(regionId, body.vehicle_type_key, distanceKm);
  const id = randomUUID();
  run(`INSERT INTO trips (id, kind, rider_id, region_id, vehicle_type_key, status, from_name, from_lat, from_lng,
      to_name, to_lat, to_lng, distance_km, fare, weight_kg, cargo_description, voice_request)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, kind, body.rider_id || auth.subjectId, regionId, body.vehicle_type_key, 'requested',
    body.from_name || '', body.from_lat, body.from_lng, body.to_name || '', body.to_lat ?? null, body.to_lng ?? null,
    distanceKm, fare, body.weight_kg ?? null, body.cargo_description || '', body.voice_request ? 1 : 0);
  let trip = getTrip(id);
  // Voice requests: nearest driver auto-accepts at once (driver determines the place).
  // Normal requests: sequential offer to the nearest driver, one at a time.
  const offered = offerNextDriver(trip);
  trip = getTrip(id);
  if (body.voice_request && offered.offered) {
    run(`UPDATE trips SET status='accepted', offer_status='accepted', driver_id=?, updated_at=? WHERE id=?`,
      trip.current_offer_driver_id, nowIso(), id);
    trip = getTrip(id);
    notifyTripEvent(trip, 'السواق قبل طلبك الصوتي', 'السواق في الطريق إليك وسيحدد المكان من التسجيل.');
    broadcastTrip(trip);
  }
  return { status: 201, trip: publicTrip(trip), offer: offered };
});
route('GET', '/api/v1/trips/:id', (req, params) => {
  const t = getTrip(params.id);
  if (!t) return { status: 404, error: 'trip_not_found' };
  const driver = t.driver_id ? publicDriver(row('SELECT * FROM drivers WHERE id=?', t.driver_id)) : null;
  const offeredDriver = t.current_offer_driver_id ? publicDriver(row('SELECT * FROM drivers WHERE id=?', t.current_offer_driver_id)) : null;
  return { trip: publicTrip(t), driver, offered_driver: offeredDriver,
    confirmations: all('SELECT * FROM trip_confirmations WHERE trip_id=? ORDER BY created_at', t.id) };
});
route('GET', '/api/v1/trips', (req) => {
  const { rider_id, driver_id, status } = req.query;
  let sql = 'SELECT * FROM trips WHERE 1=1', p = [];
  if (rider_id) { sql += ' AND rider_id=?'; p.push(rider_id); }
  if (driver_id) { sql += ' AND driver_id=?'; p.push(driver_id); }
  if (status) { sql += ' AND status=?'; p.push(status); }
  sql += ' ORDER BY created_at DESC LIMIT 100';
  return { trips: all(sql, ...p).map(publicTrip) };
});
route('POST', '/api/v1/trips/:id/offer/respond', (req, params, body) => {
  const trip = getTrip(params.id);
  if (!trip) return { status: 404, error: 'trip_not_found' };
  if (trip.status !== 'offered' || trip.current_offer_driver_id !== body.driver_id) {
    return { status: 409, error: 'no_pending_offer_for_driver', trip: publicTrip(trip) };
  }
  if (body.decision === 'accept') {
    run(`UPDATE trips SET status='accepted', offer_status='accepted', driver_id=?, updated_at=? WHERE id=?`,
      body.driver_id, nowIso(), trip.id);
    const t = getTrip(trip.id);
    notifyTripEvent(t, 'السواق قبل طلبك', 'السواق في الطريق إليك.');
    broadcastTrip(t);
    return { trip: publicTrip(t) };
  }
  if (body.decision === 'reject') {
    run('UPDATE trips SET offer_status=?, updated_at=? WHERE id=?', 'rejected', nowIso(), trip.id);
    const t = getTrip(trip.id);
    const next = offerNextDriver(t);
    return { trip: publicTrip(getTrip(trip.id)), next_offer: next };
  }
  return { status: 400, error: 'decision_must_be_accept_or_reject' };
});
route('POST', '/api/v1/trips/:id/retry-offer', (req, params) => {
  const trip = getTrip(params.id);
  if (!trip) return { status: 404, error: 'trip_not_found' };
  if (!['requested', 'offered'].includes(trip.status)) return { status: 409, error: 'trip_not_offerable', trip: publicTrip(trip) };
  const next = offerNextDriver(trip);
  return { trip: publicTrip(getTrip(trip.id)), offer: next };
});
const PROGRESS_ORDER = ['accepted', 'en_route', 'arrived', 'boarded', 'completed'];
route('POST', '/api/v1/trips/:id/progress', (req, params, body) => {
  const trip = getTrip(params.id);
  if (!trip) return { status: 404, error: 'trip_not_found' };
  if (!PROGRESS_ORDER.includes(body.status)) return { status: 400, error: 'bad_status' };
  if (trip.status === 'cancelled' || trip.status === 'completed') return { status: 409, error: 'trip_ended', trip: publicTrip(trip) };
  run('UPDATE trips SET status=?, updated_at=? WHERE id=?', body.status, nowIso(), trip.id);
  const t = getTrip(trip.id);
  const titles = { en_route: 'السواق في الطريق إليك', arrived: 'السواق وصل', boarded: 'ركبت — المشوار بدأ', completed: 'تمت الرحلة بنجاح' };
  if (titles[body.status]) notifyTripEvent(t, titles[body.status], `مشوارك: ${titles[body.status]}`);
  broadcastTrip(t);
  return { trip: publicTrip(t) };
});
route('POST', '/api/v1/trips/:id/cancel', (req, params, body) => {
  const trip = getTrip(params.id);
  if (!trip) return { status: 404, error: 'trip_not_found' };
  if (trip.status === 'completed' || trip.status === 'cancelled') return { status: 409, error: 'trip_ended', trip: publicTrip(trip) };
  run(`UPDATE trips SET status='cancelled', cancelled_by=?, updated_at=? WHERE id=?`, 'rider', nowIso(), trip.id);
  const t = getTrip(trip.id);
  notifyTripEvent(t, 'تم إلغاء المشوار', 'ألغيت المشوار بنفسك.');
  broadcastTrip(t);
  return { trip: publicTrip(t) };
});
route('POST', '/api/v1/trips/:id/set-destination', (req, params, body) => {
  const trip = getTrip(params.id);
  if (!trip) return { status: 404, error: 'trip_not_found' };
  run('UPDATE trips SET to_name=?, to_lat=?, to_lng=?, updated_at=? WHERE id=?',
    body.to_name || '', body.to_lat ?? null, body.to_lng ?? null, nowIso(), trip.id);
  const t = getTrip(trip.id);
  broadcastTrip(t);
  return { trip: publicTrip(t) };
});
route('POST', '/api/v1/trips/:id/confirmations', (req, params, body) => {
  const trip = getTrip(params.id);
  if (!trip) return { status: 404, error: 'trip_not_found' };
  if (!['loaded', 'delivered', 'boarded', 'completed'].includes(body.kind)) return { status: 400, error: 'bad_kind' };
  if (!['yes', 'no'].includes(body.answer)) return { status: 400, error: 'answer_must_be_yes_or_no' };
  const id = randomUUID();
  run('INSERT INTO trip_confirmations (id, trip_id, kind, answer) VALUES (?,?,?,?)', id, trip.id, body.kind, body.answer);
  const c = row('SELECT * FROM trip_confirmations WHERE id=?', id);
  emitToTrip(trip.id, { type: 'trip.confirmation', trip_id: trip.id, confirmation: c });
  if (body.answer === 'no') {
    sendPush({ subjectRole: 'admin', subjectId: 'admin', tripId: trip.id, title: 'إجابة «لا» على تأكيد', body: `عملية ${trip.id}: ${body.kind} = لا` });
  }
  return { status: 201, confirmation: c };
});
route('GET', '/api/v1/trips/:id/messages', (req, params) => {
  return { messages: all('SELECT * FROM trip_messages WHERE trip_id=? ORDER BY created_at', params.id) };
});
route('POST', '/api/v1/trips/:id/messages', (req, params, body, auth) => {
  const trip = getTrip(params.id);
  if (!trip) return { status: 404, error: 'trip_not_found' };
  if (!['text', 'voice', 'photo'].includes(body.kind)) return { status: 400, error: 'bad_kind' };
  const id = randomUUID();
  run('INSERT INTO trip_messages (id, trip_id, sender_role, sender_id, kind, body, media_meta) VALUES (?,?,?,?,?,?,?)',
    id, trip.id, body.sender_role || auth.role, body.sender_id || auth.subjectId, body.kind, body.body || '', body.media_meta || '');
  const m = row('SELECT * FROM trip_messages WHERE id=?', id);
  emitToTrip(trip.id, { type: 'chat.message', trip_id: trip.id, message: m });
  return { status: 201, message: m };
});

// Shared trips: demand/count model (vehicle departs when full).
const SEAT_CAPACITY = { microbus: 14, toyota: 11 };
route('GET', '/api/v1/shared/vehicles', (req) => {
  const regionId = req.query.region_id || qusRegionId();
  const vehicles = all('SELECT * FROM drivers WHERE region_id=? AND vehicle_type_key IN (?,?) AND online=1', regionId, 'microbus', 'toyota');
  const out = vehicles.map((v) => {
    const booked = row(`SELECT COUNT(*) AS c FROM trips WHERE kind='shared' AND driver_id=? AND status IN ('requested','offered','accepted')`, v.id).c;
    const cap = SEAT_CAPACITY[v.vehicle_type_key] || 14;
    return { driver: publicDriver(v), capacity: cap, requested: booked, seats_left: Math.max(0, cap - booked), departs_when_full: true };
  });
  return { region_id: regionId, vehicles: out };
});
route('POST', '/api/v1/shared/request', (req, params, body, auth) => {
  const regionId = body.region_id || qusRegionId();
  const id = randomUUID();
  run(`INSERT INTO trips (id, kind, rider_id, region_id, vehicle_type_key, status, from_name, from_lat, from_lng, driver_id)
      VALUES (?,?,?,?,?,?,?,?,?,?)`, id, 'shared', body.rider_id || auth.subjectId, regionId,
    body.vehicle_type_key || 'microbus', 'requested', body.from_name || '', body.from_lat, body.from_lng, body.driver_id || null);
  return { status: 201, trip: publicTrip(getTrip(id)) };
});

// Places + favorites
route('GET', '/api/v1/places', (req) => {
  const { owner_id } = req.query;
  if (!owner_id) return { status: 400, error: 'owner_id_required' };
  return { places: all('SELECT * FROM places WHERE owner_id=? ORDER BY created_at DESC', owner_id) };
});
route('POST', '/api/v1/places', (req, params, body) => {
  if (!body.owner_id || !body.name_ar || body.lat === undefined || body.lng === undefined) {
    return { status: 400, error: 'owner_id_name_and_coords_required' };
  }
  const id = randomUUID();
  run('INSERT INTO places (id, owner_id, name_ar, lat, lng, is_favorite) VALUES (?,?,?,?,?,?)',
    id, body.owner_id, body.name_ar, body.lat, body.lng, body.is_favorite ? 1 : 0);
  return { status: 201, place: row('SELECT * FROM places WHERE id=?', id) };
});
route('DELETE', '/api/v1/places/:id', (req, params) => {
  run('DELETE FROM places WHERE id=?', params.id);
  return { deleted: true };
});
route('POST', '/api/v1/places/:id/favorite', (req, params, body) => {
  run('UPDATE places SET is_favorite=? WHERE id=?', body.is_favorite ? 1 : 0, params.id);
  return { place: row('SELECT * FROM places WHERE id=?', params.id) };
});

// Complaints (private — admin only to list) + feed (likes only, NO comments)
route('POST', '/api/v1/complaints', (req, params, body) => {
  if (!body.type || !body.description || !body.rider_phone) {
    return { status: 400, error: 'type_description_and_phone_required' };
  }
  const confirmation = 'BRQ-' + String(Math.floor(100000 + Math.random() * 900000));
  const id = randomUUID();
  run('INSERT INTO complaints (id, rider_id, rider_phone, type, description, confirmation_number) VALUES (?,?,?,?,?,?)',
    id, body.rider_id || null, body.rider_phone, body.type, body.description, confirmation);
  const c = row('SELECT * FROM complaints WHERE id=?', id);
  sendPush({ subjectRole: 'admin', subjectId: 'admin', title: 'شكوى جديدة', body: `شكوى ${c.type} برقم ${confirmation}` });
  return { status: 201, complaint: c, confirmation_number: confirmation,
    note: 'Complaint is private to the admin. It is NEVER published on the public feed.' };
});
route('GET', '/api/v1/complaints', (req, params, body, auth) => {
  if (!requireRole(auth, 'admin')) return { status: 403, error: 'admin_only' };
  return { complaints: all('SELECT * FROM complaints ORDER BY created_at DESC LIMIT 100') };
});
route('GET', '/api/v1/feed/posts', () => {
  return { posts: all('SELECT * FROM feed_posts ORDER BY created_at DESC') };
});
route('POST', '/api/v1/feed/posts', (req, params, body, auth) => {
  if (!requireRole(auth, 'admin')) return { status: 403, error: 'admin_only' };
  if (!body.title || !body.body) return { status: 400, error: 'title_and_body_required' };
  const id = randomUUID();
  run('INSERT INTO feed_posts (id, kind, title, body, photo_meta) VALUES (?,?,?,?,?)',
    id, body.kind || 'news', body.title, body.body, body.photo_meta || '');
  return { status: 201, post: row('SELECT * FROM feed_posts WHERE id=?', id) };
});
route('POST', '/api/v1/feed/posts/:id/like', (req, params, body) => {
  const post = row('SELECT * FROM feed_posts WHERE id=?', params.id);
  if (!post) return { status: 404, error: 'post_not_found' };
  const liker = body.liker_id || 'anonymous';
  const existing = row('SELECT * FROM feed_likes WHERE post_id=? AND liker_id=?', post.id, liker);
  if (existing) {
    run('DELETE FROM feed_likes WHERE post_id=? AND liker_id=?', post.id, liker);
    run('UPDATE feed_posts SET likes_count = likes_count - 1 WHERE id=?', post.id);
    return { liked: false, likes_count: row('SELECT likes_count FROM feed_posts WHERE id=?', post.id).likes_count };
  }
  run('INSERT INTO feed_likes (post_id, liker_id) VALUES (?,?)', post.id, liker);
  run('UPDATE feed_posts SET likes_count = likes_count + 1 WHERE id=?', post.id);
  return { liked: true, likes_count: row('SELECT likes_count FROM feed_posts WHERE id=?', post.id).likes_count };
});

// Push tokens + notifications log (admin/read)
route('POST', '/api/v1/push/tokens', (req, params, body) => {
  if (!body.subject_id || !body.token) return { status: 400, error: 'subject_id_and_token_required' };
  const id = randomUUID();
  run('INSERT INTO push_tokens (id, subject_role, subject_id, token, platform) VALUES (?,?,?,?,?)',
    id, body.subject_role || 'rider', body.subject_id, body.token, body.platform || '');
  return { status: 201, stored: true, note: 'Token stored. Real push delivery needs FCM credentials (not connected yet).' };
});
route('GET', '/api/v1/notifications', (req) => {
  const { subject_id } = req.query;
  let sql = 'SELECT * FROM notifications_log WHERE 1=1', p = [];
  if (subject_id) { sql += ' AND subject_id=?'; p.push(subject_id); }
  sql += ' ORDER BY created_at DESC LIMIT 50';
  return { notifications: all(sql, ...p) };
});

// Admin: remote config + regions + fares (admin token required)
function adminOnly(auth) { return requireRole(auth, 'admin'); }
route('GET', '/api/v1/admin/settings', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const rows = all('SELECT * FROM admin_settings');
  return { settings: Object.fromEntries(rows.map((r) => [r.key, r.value])) };
});
route('PUT', '/api/v1/admin/settings', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  for (const [k, v] of Object.entries(body)) {
    run(`INSERT INTO admin_settings (key, value, updated_at) VALUES (?,?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`, k, String(v), nowIso());
  }
  emitToAdmins({ type: 'admin.settings_changed', keys: Object.keys(body) });
  return { updated: Object.keys(body) };
});
route('PUT', '/api/v1/admin/regions/:id', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const r = row('SELECT * FROM regions WHERE id=?', params.id);
  if (!r) return { status: 404, error: 'region_not_found' };
  run('UPDATE regions SET is_active=?, is_pilot=?, name_ar=COALESCE(?, name_ar) WHERE id=?',
    body.is_active === undefined ? r.is_active : (body.is_active ? 1 : 0),
    body.is_pilot === undefined ? r.is_pilot : (body.is_pilot ? 1 : 0),
    body.name_ar || null, r.id);
  return { region: row('SELECT * FROM regions WHERE id=?', r.id) };
});
route('POST', '/api/v1/admin/regions', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const id = body.id || randomUUID();
  run('INSERT INTO regions (id, kind, parent_id, name_ar, lat, lng, is_active, is_pilot) VALUES (?,?,?,?,?,?,?,?)',
    id, body.kind, body.parent_id || null, body.name_ar, body.lat ?? null, body.lng ?? null,
    body.is_active ? 1 : 0, body.is_pilot ? 1 : 0);
  return { status: 201, region: row('SELECT * FROM regions WHERE id=?', id) };
});
route('PUT', '/api/v1/admin/vehicle-types/:id', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const vt = row('SELECT * FROM vehicle_types WHERE id=?', params.id);
  if (!vt) return { status: 404, error: 'vehicle_type_not_found' };
  run(`UPDATE vehicle_types SET flag_fall=COALESCE(?, flag_fall), per_km=COALESCE(?, per_km),
      active=COALESCE(?, active), fare_source='admin' WHERE id=?`,
    body.flag_fall ?? null, body.per_km ?? null, body.active === undefined ? null : (body.active ? 1 : 0), vt.id);
  return { vehicle_type: row('SELECT * FROM vehicle_types WHERE id=?', vt.id) };
});
route('POST', '/api/v1/admin/vehicle-types', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const id = randomUUID();
  run('INSERT INTO vehicle_types (id, region_id, key, name_ar, section, flag_fall, per_km, fare_source, active) VALUES (?,?,?,?,?,?,?,?,?)',
    id, body.region_id || null, body.key, body.name_ar, body.section, body.flag_fall || 0, body.per_km || 0, 'admin', body.active === false ? 0 : 1);
  return { status: 201, vehicle_type: row('SELECT * FROM vehicle_types WHERE id=?', id) };
});

// ---------- HTTP server ----------
const server = createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, content-type', 'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS' });
      return res.end();
    }
    const url = new URL(req.url, 'http://x');
    const found = matchRoute(req.method, url.pathname);
    if (!found) return send(res, 404, { error: 'not_found', path: url.pathname });
    const auth = authenticate(req);
    if (auth === null) return send(res, 401, { error: 'unauthorized' });
    if (auth.via === 'permissive-pilot' && req.method !== 'GET') {
      console.log(`[auth] permissive pilot request: ${req.method} ${url.pathname} (no token)`);
    }
    const body = ['POST', 'PUT', 'DELETE'].includes(req.method) ? await readBody(req) : {};
    const result = await found.handler({ ...req, query: Object.fromEntries(url.searchParams) }, found.params, body, auth);
    if (result && typeof result.status === 'number' && result.error) return send(res, result.status, result);
    if (result && result.status && (result.status === 201 || result.status === 404 || result.status === 400 || result.status === 403 || result.status === 409)) {
      const { status, ...rest } = result;
      return send(res, status, rest);
    }
    return send(res, 200, result ?? {});
  } catch (e) {
    if (e.message === 'bad_json') return send(res, 400, { error: 'invalid_json' });
    console.error('[server] error', e);
    return send(res, 500, { error: 'internal_error' });
  }
});

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://x');
  const role = url.searchParams.get('role') || 'rider';
  const subjectId = url.searchParams.get('subject_id') || 'anon';
  ws._role = role; ws._subject = subjectId; ws._trips = new Set();
  if (role === 'admin') adminSockets.add(ws);
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.type === 'subscribe' && msg.trip_id) {
      if (!tripRooms.has(msg.trip_id)) tripRooms.set(msg.trip_id, new Set());
      tripRooms.get(msg.trip_id).add(ws);
      ws._trips.add(msg.trip_id);
      const t = getTrip(msg.trip_id);
      if (t) ws.send(JSON.stringify({ type: 'trip.updated', trip: publicTrip(t) }));
    }
    if (msg.type === 'location' && msg.trip_id) {
      // Driver live location: stored on the driver row, broadcast to the trip room.
      if (msg.driver_id) run('UPDATE drivers SET lat=?, lng=? WHERE id=?', msg.lat, msg.lng, msg.driver_id);
      emitToTrip(msg.trip_id, { type: 'trip.location', trip_id: msg.trip_id, lat: msg.lat, lng: msg.lng, driver_id: msg.driver_id || null });
    }
    if (msg.type === 'chat' && msg.trip_id && msg.kind) {
      const id = randomUUID();
      run('INSERT INTO trip_messages (id, trip_id, sender_role, sender_id, kind, body, media_meta) VALUES (?,?,?,?,?,?,?)',
        id, msg.trip_id, role, subjectId, msg.kind, msg.body || '', msg.media_meta || '');
      const m = row('SELECT * FROM trip_messages WHERE id=?', id);
      emitToTrip(msg.trip_id, { type: 'chat.message', trip_id: msg.trip_id, message: m });
    }
  });
  ws.on('close', () => {
    for (const tid of ws._trips) tripRooms.get(tid)?.delete(ws);
    adminSockets.delete(ws);
  });
  ws.send(JSON.stringify({ type: 'connected', role, version: VERSION }));
});

server.listen(config.port, config.host, () => {
  console.log(`[buraq] server ${VERSION} listening on http://${config.host}:${config.port}`);
  console.log(`[buraq] public base URL: ${config.publicBaseUrl}`);
  console.log(`[buraq] database: ${config.dbPath}`);
  console.log(`[buraq] auth required: ${config.requireAuth} | dev OTP: ${config.allowDevOtp}`);
  console.log('[buraq] PILOT: demo drivers, placeholder fares, SMS/push stubbed. See README.md.');
});
