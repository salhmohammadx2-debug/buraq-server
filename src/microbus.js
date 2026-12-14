// Microbus lines (Saleh's redesign, 2026-12-14).
//
// A microbus is NOT a free-form shared ride any more: it is a vehicle
// with a DEFINED LINE. The captain (or the admin for him) defines the
// route from -> to with named stops along the road, the seat capacity
// (e.g. 14) and the departure rule: when full, at a set time, or
// whichever comes first. Riders browse the lines passing near their
// pickup, see the route + stops, the distance, the fare PER PERSON
// from the admin's distance fare table (e.g. 5-6 km = 10 EGP/person),
// how many seats are left («فاضل كام كرسي»), and book a seat at a
// pickup stop toward a dropoff stop. When the run fills (or its time
// comes, or the captain taps depart) it departs: every booked rider
// gets «الميكروباص اتحرك» over WebSocket, then live location +
// progress along the route until arrival.
//
// Money is cash on boarding, like everything in Buraq. No rider phone
// ever reaches the captain and no captain phone ever reaches a rider.
// Seat booking is atomic: the seat check and the insert happen inside
// one BEGIN IMMEDIATE transaction on the synchronous SQLite handle, so
// concurrent requests can never overbook a run.
import { randomUUID } from 'node:crypto';
import { db, row, all, run, nowIso } from './db.js';

const AVG_SPEED_KMH = 30; // city microbus average, for expected times
const MAX_STOPS = 40;
const round2 = (n) => +Number(n || 0).toFixed(2);

db.exec(`
CREATE TABLE IF NOT EXISTS microbus_fare_bands (
  id TEXT PRIMARY KEY,
  min_km REAL NOT NULL,
  max_km REAL,
  fare_egp REAL NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS microbus_lines (
  id TEXT PRIMARY KEY,
  captain_id TEXT NOT NULL REFERENCES drivers(id),
  name TEXT NOT NULL DEFAULT '',
  from_name TEXT NOT NULL,
  to_name TEXT NOT NULL,
  stops_json TEXT NOT NULL,
  route_km REAL NOT NULL DEFAULT 0,
  capacity INTEGER NOT NULL DEFAULT 14,
  departure_rule TEXT NOT NULL DEFAULT 'when_full'
    CHECK (departure_rule IN ('when_full','time','either')),
  departure_time TEXT,
  next_departure_at TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL DEFAULT 'captain',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS microbus_runs (
  id TEXT PRIMARY KEY,
  line_id TEXT NOT NULL REFERENCES microbus_lines(id),
  status TEXT NOT NULL DEFAULT 'boarding'
    CHECK (status IN ('boarding','departed','arrived','cancelled')),
  departed_at TEXT,
  arrived_at TEXT,
  live_lat REAL,
  live_lng REAL,
  live_at TEXT,
  progress_km REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_mb_runs_line ON microbus_runs(line_id, created_at);
CREATE TABLE IF NOT EXISTS microbus_bookings (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES microbus_runs(id),
  line_id TEXT NOT NULL REFERENCES microbus_lines(id),
  rider_id TEXT NOT NULL REFERENCES riders(id),
  seats INTEGER NOT NULL DEFAULT 1,
  pickup_stop_index INTEGER NOT NULL,
  dropoff_stop_index INTEGER NOT NULL,
  pickup_name TEXT NOT NULL DEFAULT '',
  dropoff_name TEXT NOT NULL DEFAULT '',
  distance_km REAL NOT NULL DEFAULT 0,
  fare_per_person_egp REAL NOT NULL DEFAULT 0,
  total_fare_egp REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'booked'
    CHECK (status IN ('booked','cancelled','completed')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_mb_bookings_run ON microbus_bookings(run_id, status);
CREATE INDEX IF NOT EXISTS idx_mb_bookings_rider ON microbus_bookings(rider_id, status);
`);

// Default fare table (admin-editable; Saleh's example band 5-6km=10 is
// inside the 4-6km band). Seeded once, only when the table is empty —
// an admin edit is never overwritten.
if (!row('SELECT id FROM microbus_fare_bands LIMIT 1')) {
  const seed = [[0, 2, 5], [2, 4, 7], [4, 6, 10], [6, 10, 15],
    [10, 15, 20], [15, null, 25]];
  seed.forEach(([min, max, fare], i) => run(
    'INSERT INTO microbus_fare_bands (id,min_km,max_km,fare_egp,sort) VALUES (?,?,?,?,?)',
    randomUUID(), min, max, fare, i));
}

export function fareBands() {
  return all('SELECT * FROM microbus_fare_bands ORDER BY sort, min_km')
    .map((b) => ({ id: b.id, min_km: b.min_km, max_km: b.max_km,
      fare_egp: b.fare_egp }));
}
// Fare per person for a travelled distance: the band whose
// [min_km, max_km) contains it; the open-ended last band catches the
// rest. A distance below the first band pays the first band.
export function fareForDistanceKm(km) {
  const bands = fareBands();
  if (!bands.length) return null;
  const d = Math.max(0, Number(km) || 0);
  for (const b of bands) {
    if (d >= b.min_km && (b.max_km == null || d < b.max_km)) return b.fare_egp;
  }
  return d < bands[0].min_km ? bands[0].fare_egp
    : bands[bands.length - 1].fare_egp;
}

function haversineKm(aLat, aLng, bLat, bLng) {
  const R = 6371, dLa = (bLat - aLat) * Math.PI / 180,
    dLn = (bLng - aLng) * Math.PI / 180;
  const h = Math.sin(dLa / 2) ** 2 +
    Math.cos(aLat * Math.PI / 180) * Math.cos(bLat * Math.PI / 180) *
    Math.sin(dLn / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
// Stops with cumulative route distance: [{name,lat,lng,km_from_start}]
export function stopsWithKm(stops) {
  let acc = 0;
  return stops.map((s, i) => {
    if (i > 0) acc += haversineKm(stops[i - 1].lat, stops[i - 1].lng,
      s.lat, s.lng);
    return { ...s, index: i, km_from_start: round2(acc) };
  });
}
// Distance from a point to the route polyline (nearest segment), plus
// where along the route that nearest point sits (for progress).
export function projectOnRoute(stops, lat, lng) {
  const pts = stopsWithKm(stops);
  let best = { distance_km: Infinity, route_km: 0, nearest_stop_index: 0 };
  const kx = 111.32 * Math.cos(lat * Math.PI / 180), ky = 110.57;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    const ax = (a.lng - lng) * kx, ay = (a.lat - lat) * ky;
    const bx = (b.lng - lng) * kx, by = (b.lat - lat) * ky;
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
    const px = ax + t * dx, py = ay + t * dy;
    const dist = Math.hypot(px, py);
    if (dist < best.distance_km) {
      best = { distance_km: round2(dist),
        route_km: round2(a.km_from_start +
          t * (b.km_from_start - a.km_from_start)),
        nearest_stop_index: t < 0.5 ? i : i + 1 };
    }
  }
  return best;
}

function parseStops(line) {
  try { return JSON.parse(line.stops_json || '[]'); } catch { return []; }
}
function currentRun(lineId) {
  return row(`SELECT * FROM microbus_runs WHERE line_id=?
    ORDER BY created_at DESC, rowid DESC LIMIT 1`, lineId);
}
function bookedSeats(runId) {
  if (!runId) return 0;
  return row(`SELECT COALESCE(SUM(seats),0) AS s FROM microbus_bookings
    WHERE run_id=? AND status='booked'`, runId).s;
}
function expectedPickupAt(line, runRow, stopKm) {
  // Honest expectation only: a timed departure gives a clock time; a
  // when-full line has none until it actually moves.
  if (runRow?.status === 'departed' && runRow.departed_at) {
    const remainKm = Math.max(0, stopKm - (runRow.progress_km || 0));
    return new Date(Date.now() + remainKm / AVG_SPEED_KMH * 3600000)
      .toISOString();
  }
  if (line.next_departure_at &&
      ['time', 'either'].includes(line.departure_rule)) {
    return new Date(new Date(line.next_departure_at).getTime() +
      stopKm / AVG_SPEED_KMH * 3600000).toISOString();
  }
  return null;
}
export function lineView(line, { near = null, withBookings = false } = {}) {
  const stops = stopsWithKm(parseStops(line));
  const runRow = currentRun(line.id);
  const booked = runRow ? bookedSeats(runRow.id) : 0;
  const captain = row('SELECT name, vehicle_model, plate FROM drivers WHERE id=?',
    line.captain_id);
  const view = {
    id: line.id, captain_id: line.captain_id,
    captain_name: captain?.name || '',
    vehicle_model: captain?.vehicle_model || '',
    plate: captain?.plate || '',
    name: line.name || `${line.from_name} ← ${line.to_name}`,
    from_name: line.from_name, to_name: line.to_name,
    stops, route_km: line.route_km, capacity: line.capacity,
    departure_rule: line.departure_rule,
    departure_time: line.departure_time,
    next_departure_at: line.next_departure_at,
    departure_text_ar: line.departure_rule === 'when_full'
      ? 'بيتحرك لما يكمل العدد'
      : line.departure_rule === 'time'
        ? `بيتحرك في معاده ${line.departure_time || ''}`.trim()
        : `بيتحرك لما يكمل العدد أو في معاده ${line.departure_time || ''}`.trim(),
    active: !!line.active,
    run: runRow ? {
      id: runRow.id, status: runRow.status,
      departed_at: runRow.departed_at, arrived_at: runRow.arrived_at,
      live_lat: runRow.live_lat, live_lng: runRow.live_lng,
      live_at: runRow.live_at, progress_km: runRow.progress_km,
      progress_pct: line.route_km > 0
        ? Math.min(100, Math.round(runRow.progress_km / line.route_km * 100))
        : 0,
      next_stop: stops.find((s) => s.km_from_start > (runRow.progress_km || 0) + 0.05)
        || stops[stops.length - 1] || null,
    } : null,
    booked_seats: booked,
    seats_left: Math.max(0, line.capacity - booked),
    seats_left_text_ar: runRow?.status === 'boarding'
      ? (line.capacity - booked > 0
        ? `فاضل ${line.capacity - booked} كرسي` : 'اكتمل العدد')
      : runRow?.status === 'departed' ? 'اتحرك خلاص' : '',
    fare_bands: fareBands(),
    created_by: line.created_by,
  };
  if (near) {
    const proj = projectOnRoute(parseStops(line), near.lat, near.lng);
    view.distance_to_route_km = proj.distance_km;
    view.nearest_stop = stops[proj.nearest_stop_index] || null;
    view.expected_pickup_at = view.nearest_stop
      ? expectedPickupAt(line, runRow, view.nearest_stop.km_from_start)
      : null;
  }
  if (withBookings && runRow) {
    view.bookings = all(`SELECT b.*, r.name AS rider_name
      FROM microbus_bookings b JOIN riders r ON r.id=b.rider_id
      WHERE b.run_id=? AND b.status='booked' ORDER BY b.created_at`, runRow.id)
      .map((b) => bookingView(b, { riderName: b.rider_name }));
  }
  return view;
}
function bookingView(b, { riderName = null } = {}) {
  const line = row('SELECT * FROM microbus_lines WHERE id=?', b.line_id);
  const runRow = row('SELECT * FROM microbus_runs WHERE id=?', b.run_id);
  const stops = line ? stopsWithKm(parseStops(line)) : [];
  const pickup = stops[b.pickup_stop_index];
  return {
    id: b.id, run_id: b.run_id, line_id: b.line_id, rider_id: b.rider_id,
    ...(riderName != null ? { rider_name: riderName } : {}),
    seats: b.seats,
    pickup_stop_index: b.pickup_stop_index,
    dropoff_stop_index: b.dropoff_stop_index,
    pickup_name: b.pickup_name, dropoff_name: b.dropoff_name,
    pickup_point: pickup ? { lat: pickup.lat, lng: pickup.lng } : null,
    distance_km: b.distance_km,
    fare_per_person_egp: b.fare_per_person_egp,
    total_fare_egp: b.total_fare_egp,
    status: b.status,
    line_name: line ? (line.name || `${line.from_name} ← ${line.to_name}`) : '',
    run_status: runRow?.status || '',
    departed_at: runRow?.departed_at || null,
    expected_pickup_at: line && pickup
      ? expectedPickupAt(line, runRow, pickup.km_from_start) : null,
    live: runRow && runRow.live_lat != null ? {
      lat: runRow.live_lat, lng: runRow.live_lng, at: runRow.live_at,
      progress_km: runRow.progress_km,
      progress_pct: line?.route_km > 0
        ? Math.min(100, Math.round(runRow.progress_km / line.route_km * 100))
        : 0,
    } : null,
    created_at: b.created_at,
  };
}

// Next occurrence of an "HH:MM" Cairo wall-clock time, as ISO UTC.
// Cairo is UTC+2 year-round since 2023 (DST reinstated Apr-Oct at
// UTC+3 — compute the offset from Intl instead of assuming).
function nextDepartureIso(hhmm, fromMs = Date.now()) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(hhmm || ''));
  if (!m) return null;
  const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Cairo',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit',
    minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const partsAt = (ms) => Object.fromEntries(
    fmt.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  for (let addDays = 0; addDays < 3; addDays++) {
    const p = partsAt(fromMs + addDays * 86400000);
    // Guess UTC then correct by the Cairo offset at that guess.
    let guess = Date.UTC(+p.year, +p.month - 1, +p.day, +m[1], +m[2]);
    for (let i = 0; i < 2; i++) {
      const q = partsAt(guess);
      const asUtc = Date.UTC(+q.year, +q.month - 1, +q.day,
        +q.hour % 24, +q.minute, +q.second);
      guess += Date.UTC(+p.year, +p.month - 1, +p.day, +m[1], +m[2]) - asUtc;
    }
    if (guess > fromMs) return new Date(guess).toISOString();
  }
  return null;
}

export function registerMicrobusRoutes(route, helpers) {
  const { adminOnly, cleanText, driverFromAuth, riderFromAuth,
    broadcastAll, emitToAdmins, emitToUser } = helpers;

  const notifyRun = (line, runRow, event) => {
    const riders = all(`SELECT DISTINCT rider_id FROM microbus_bookings
      WHERE run_id=? AND status IN ('booked','completed')`, runRow.id);
    for (const r of riders) emitToUser('rider', r.rider_id, event);
    emitToUser('driver', line.captain_id, event);
    emitToAdmins(event);
  };
  const lineEvent = (type, line, extra = {}) => ({
    type, line: lineView(line), ...extra });

  function departRun(line, runRow, reason) {
    const upd = run(`UPDATE microbus_runs SET status='departed',
      departed_at=?, updated_at=? WHERE id=? AND status='boarding'`,
      nowIso(), nowIso(), runRow.id);
    if (!upd.changes) return false;
    const fresh = currentRun(line.id);
    notifyRun(line, fresh, lineEvent('microbus.departed', line, {
      run_id: fresh.id, reason,
      message_ar: 'الميكروباص اتحرك — خليك جاهز عند مكان الركوب' }));
    broadcastAll(lineEvent('microbus.line_updated', line));
    return true;
  }
  function maybeAutoDepart(line) {
    const runRow = currentRun(line.id);
    if (!runRow || runRow.status !== 'boarding') return false;
    if (!['when_full', 'either'].includes(line.departure_rule)) return false;
    if (bookedSeats(runRow.id) >= line.capacity) {
      return departRun(line, runRow, 'full');
    }
    return false;
  }
  // Timed departures: sweep every 20s. An empty timed run does not
  // depart into the void — its next departure rolls to tomorrow.
  const sweepTimed = () => {
    try {
      const due = all(`SELECT * FROM microbus_lines WHERE active=1
        AND departure_rule IN ('time','either')
        AND next_departure_at IS NOT NULL AND next_departure_at<=?`,
        nowIso());
      for (const line of due) {
        const runRow = currentRun(line.id);
        if (!runRow || runRow.status !== 'boarding') continue;
        if (bookedSeats(runRow.id) > 0) {
          departRun(line, runRow, 'time');
        } else {
          run('UPDATE microbus_lines SET next_departure_at=?, updated_at=? WHERE id=?',
            nextDepartureIso(line.departure_time,
              new Date(line.next_departure_at).getTime() + 60000),
            nowIso(), line.id);
        }
      }
    } catch { /* sweeper must never crash the server */ }
  };
  setInterval(sweepTimed, 20000).unref();

  function validateLineBody(body, existing = null) {
    const fromName = cleanText(body.from_name ?? existing?.from_name, 80);
    const toName = cleanText(body.to_name ?? existing?.to_name, 80);
    if (!fromName || !toName) return { error: 'from_to_required' };
    const name = body.name === undefined
      ? (existing?.name || '') : cleanText(body.name, 80);
    if (name === null) return { error: 'bad_name' };
    let stops = body.stops;
    if (stops === undefined && existing) stops = parseStops(existing);
    if (!Array.isArray(stops) || stops.length < 2 || stops.length > MAX_STOPS) {
      return { error: 'stops_required' };
    }
    const cleanStops = [];
    for (const s of stops) {
      if (!s || typeof s !== 'object') return { error: 'bad_stop' };
      const sName = cleanText(s.name, 80);
      const lat = Number(s.lat), lng = Number(s.lng);
      if (!sName) return { error: 'stop_name_required' };
      if (!Number.isFinite(lat) || !Number.isFinite(lng) ||
          Math.abs(lat) > 90 || Math.abs(lng) > 180) {
        return { error: 'bad_stop_coords' };
      }
      cleanStops.push({ name: sName, lat, lng });
    }
    // Endpoints are stops too: keep names in sync with from/to.
    cleanStops[0].name = fromName;
    cleanStops[cleanStops.length - 1].name = toName;
    const capacity = body.capacity === undefined
      ? (existing?.capacity ?? 14) : Number(body.capacity);
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 60) {
      return { error: 'bad_capacity' };
    }
    const rule = body.departure_rule ?? existing?.departure_rule ?? 'when_full';
    if (!['when_full', 'time', 'either'].includes(rule)) {
      return { error: 'bad_departure_rule' };
    }
    let departureTime = body.departure_time === undefined
      ? (existing?.departure_time ?? null) : body.departure_time;
    if (rule === 'when_full') departureTime = null;
    if (departureTime != null &&
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(departureTime))) {
      return { error: 'bad_departure_time' };
    }
    if (rule !== 'when_full' && !departureTime) {
      return { error: 'departure_time_required' };
    }
    const withKm = stopsWithKm(cleanStops);
    const routeKm = withKm[withKm.length - 1].km_from_start;
    if (!(routeKm > 0)) return { error: 'route_too_short' };
    return { fields: { name, from_name: fromName, to_name: toName,
      stops: cleanStops, route_km: routeKm, capacity,
      departure_rule: rule, departure_time: departureTime,
      next_departure_at: departureTime
        ? nextDepartureIso(departureTime) : null } };
  }
  function captainEligible(driverId) {
    const d = row('SELECT * FROM drivers WHERE id=? AND is_demo=0', driverId);
    if (!d) return { error: 'captain_not_found', status: 404 };
    if (d.vehicle_type_key !== 'microbus') {
      return { error: 'microbus_captain_only', status: 403 };
    }
    if (d.status !== 'approved') {
      return { error: 'captain_not_approved', status: 403 };
    }
    return { driver: d };
  }
  function ownLineOrAdmin(auth, lineId) {
    const line = row('SELECT * FROM microbus_lines WHERE id=?', lineId);
    if (!line) return { errorResult: { status: 404, error: 'line_not_found' } };
    if (adminOnly(auth)) return { line, isAdmin: true };
    const d = driverFromAuth(auth);
    if (d && d.id === line.captain_id) return { line, isAdmin: false };
    return { errorResult: { status: 403, error: 'not_your_line' } };
  }

  // ---- fare table ----
  route('GET', '/api/v1/microbus/fares', () => ({ fare_bands: fareBands() }));
  route('PUT', '/api/v1/admin/microbus/fares', (req, params, body, auth) => {
    if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
    const bands = body.bands;
    if (!Array.isArray(bands) || !bands.length || bands.length > 20) {
      return { status: 400, error: 'bands_required' };
    }
    const clean = [];
    let prevMax = 0;
    for (let i = 0; i < bands.length; i++) {
      const b = bands[i] || {};
      const min = Number(b.min_km), fare = Number(b.fare_egp);
      const max = b.max_km == null ? null : Number(b.max_km);
      if (!Number.isFinite(min) || min < 0 || min !== prevMax) {
        return { status: 400, error: 'bands_must_be_contiguous_from_zero' };
      }
      if (max != null && (!Number.isFinite(max) || max <= min)) {
        return { status: 400, error: 'bad_band_max' };
      }
      if (max == null && i !== bands.length - 1) {
        return { status: 400, error: 'only_last_band_open_ended' };
      }
      if (!Number.isFinite(fare) || fare < 0 || fare > 10000) {
        return { status: 400, error: 'bad_band_fare' };
      }
      clean.push({ min_km: min, max_km: max, fare_egp: round2(fare) });
      prevMax = max;
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      run('DELETE FROM microbus_fare_bands');
      clean.forEach((b, i) => run(
        'INSERT INTO microbus_fare_bands (id,min_km,max_km,fare_egp,sort) VALUES (?,?,?,?,?)',
        randomUUID(), b.min_km, b.max_km, b.fare_egp, i));
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    broadcastAll({ type: 'microbus.fares_updated', fare_bands: fareBands() });
    return { fare_bands: fareBands() };
  });

  // ---- browse: lines passing near the rider, nearest first ----
  route('GET', '/api/v1/microbus/lines', (req) => {
    const lat = Number(req.query.lat), lng = Number(req.query.lng);
    const near = Number.isFinite(lat) && Number.isFinite(lng) &&
      Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null;
    const radius = Math.min(500, Math.max(0.5,
      Number(req.query.radius_km) || 10));
    let lines = all('SELECT * FROM microbus_lines WHERE active=1')
      .map((l) => lineView(l, { near }))
      .filter((v) => v.run && ['boarding', 'departed'].includes(v.run.status));
    if (near) {
      lines = lines.filter((v) => v.distance_to_route_km <= radius)
        .sort((a, b) => a.distance_to_route_km - b.distance_to_route_km);
    }
    return { lines: lines.slice(0, 50), fare_bands: fareBands() };
  });
  route('GET', '/api/v1/microbus/lines/mine', (req, params, body, auth) => {
    const d = driverFromAuth(auth);
    if (!d) return { status: 403, error: 'driver_token_required' };
    return { lines: all(`SELECT * FROM microbus_lines WHERE captain_id=?
      ORDER BY created_at DESC`, d.id)
      .map((l) => lineView(l, { withBookings: true })) };
  });
  route('GET', '/api/v1/admin/microbus/lines', (req, params, body, auth) => {
    if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
    return { lines: all('SELECT * FROM microbus_lines ORDER BY created_at DESC')
      .map((l) => lineView(l, { withBookings: true })),
      fare_bands: fareBands() };
  });
  route('GET', '/api/v1/microbus/lines/:id', (req, params) => {
    const line = row('SELECT * FROM microbus_lines WHERE id=?', params.id);
    if (!line) return { status: 404, error: 'line_not_found' };
    const lat = Number(req.query.lat), lng = Number(req.query.lng);
    const near = Number.isFinite(lat) && Number.isFinite(lng)
      ? { lat, lng } : null;
    return { line: lineView(line, { near }) };
  });
  route('GET', '/api/v1/microbus/lines/:id/quote', (req, params) => {
    const line = row('SELECT * FROM microbus_lines WHERE id=?', params.id);
    if (!line) return { status: 404, error: 'line_not_found' };
    const stops = stopsWithKm(parseStops(line));
    const p = Number(req.query.pickup_stop_index);
    const q = Number(req.query.dropoff_stop_index);
    if (!Number.isInteger(p) || !Number.isInteger(q) ||
        p < 0 || q >= stops.length || p >= q) {
      return { status: 400, error: 'bad_stop_indexes' };
    }
    const distanceKm = round2(stops[q].km_from_start - stops[p].km_from_start);
    return { distance_km: distanceKm,
      fare_per_person_egp: fareForDistanceKm(distanceKm),
      pickup_name: stops[p].name, dropoff_name: stops[q].name,
      seats_left: lineView(line).seats_left };
  });

  // ---- create / edit / deactivate ----
  route('POST', '/api/v1/microbus/lines', (req, params, body, auth) => {
    let captainId, createdBy;
    if (adminOnly(auth)) {
      captainId = body.captain_id;
      if (!captainId) return { status: 400, error: 'captain_id_required' };
      createdBy = 'admin';
    } else {
      const d = driverFromAuth(auth);
      if (!d) return { status: 403, error: 'driver_token_required' };
      captainId = d.id; createdBy = 'captain';
    }
    const elig = captainEligible(captainId);
    if (elig.error) return { status: elig.status, error: elig.error };
    const v = validateLineBody(body || {});
    if (v.error) return { status: 400, error: v.error };
    const f = v.fields, id = randomUUID();
    db.exec('BEGIN IMMEDIATE');
    try {
      run(`INSERT INTO microbus_lines (id,captain_id,name,from_name,to_name,
        stops_json,route_km,capacity,departure_rule,departure_time,
        next_departure_at,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        id, captainId, f.name, f.from_name, f.to_name,
        JSON.stringify(f.stops), f.route_km, f.capacity, f.departure_rule,
        f.departure_time, f.next_departure_at, createdBy);
      run('INSERT INTO microbus_runs (id,line_id) VALUES (?,?)',
        randomUUID(), id);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    const line = row('SELECT * FROM microbus_lines WHERE id=?', id);
    broadcastAll(lineEvent('microbus.line_updated', line));
    return { status: 201, line: lineView(line, { withBookings: true }) };
  });
  route('PUT', '/api/v1/microbus/lines/:id', (req, params, body, auth) => {
    const own = ownLineOrAdmin(auth, params.id);
    if (own.errorResult) return own.errorResult;
    const line = own.line;
    const runRow = currentRun(line.id);
    const booked = runRow?.status === 'boarding' ? bookedSeats(runRow.id) : 0;
    const v = validateLineBody(body || {}, line);
    if (v.error) return { status: 400, error: v.error };
    const f = v.fields;
    if (booked > 0) {
      // Booked riders keep the route/fare they booked: only the name
      // and a capacity increase may change under them.
      const routeChanged = JSON.stringify(f.stops) !== line.stops_json ||
        f.departure_rule !== line.departure_rule ||
        f.departure_time !== line.departure_time;
      if (routeChanged) {
        return { status: 409, error: 'line_has_bookings',
          message_ar: 'في ركاب حاجزين على الخط ده — ما ينفعش تغيّر الطريق أو المعاد دلوقتي' };
      }
      if (f.capacity < booked) {
        return { status: 409, error: 'capacity_below_booked' };
      }
    }
    run(`UPDATE microbus_lines SET name=?,from_name=?,to_name=?,stops_json=?,
      route_km=?,capacity=?,departure_rule=?,departure_time=?,
      next_departure_at=?,active=1,updated_at=? WHERE id=?`,
      f.name, f.from_name, f.to_name, JSON.stringify(f.stops), f.route_km,
      f.capacity, f.departure_rule, f.departure_time, f.next_departure_at,
      nowIso(), line.id);
    const fresh = row('SELECT * FROM microbus_lines WHERE id=?', line.id);
    broadcastAll(lineEvent('microbus.line_updated', fresh));
    maybeAutoDepart(fresh);
    return { line: lineView(row('SELECT * FROM microbus_lines WHERE id=?',
      line.id), { withBookings: true }) };
  });
  route('DELETE', '/api/v1/microbus/lines/:id', (req, params, body, auth) => {
    const own = ownLineOrAdmin(auth, params.id);
    if (own.errorResult) return own.errorResult;
    const line = own.line, runRow = currentRun(line.id);
    if (runRow?.status === 'departed') {
      return { status: 409, error: 'run_departed',
        message_ar: 'الميكروباص اتحرك خلاص — استنى لما يوصل' };
    }
    if (runRow?.status === 'boarding') {
      run(`UPDATE microbus_bookings SET status='cancelled',updated_at=?
        WHERE run_id=? AND status='booked'`, nowIso(), runRow.id);
      run(`UPDATE microbus_runs SET status='cancelled',updated_at=?
        WHERE id=?`, nowIso(), runRow.id);
      notifyRun(line, runRow, lineEvent('microbus.cancelled', line, {
        message_ar: 'رحلة الميكروباص دي اتلغت' }));
    }
    run('UPDATE microbus_lines SET active=0,updated_at=? WHERE id=?',
      nowIso(), line.id);
    broadcastAll({ type: 'microbus.line_updated',
      line: lineView(row('SELECT * FROM microbus_lines WHERE id=?', line.id)) });
    return { ok: true };
  });

  // ---- seat booking (atomic, no overbook) ----
  route('POST', '/api/v1/microbus/lines/:id/book',
    (req, params, body, auth) => {
      const rider = riderFromAuth(auth);
      if (!rider) return { status: 403, error: 'rider_token_required' };
      if ((rider.status || 'active') !== 'active') {
        return { status: 403, error: 'account_not_active' };
      }
      const seats = Number(body.seats ?? 1);
      const p = Number(body.pickup_stop_index);
      const q = Number(body.dropoff_stop_index);
      if (!Number.isInteger(seats) || seats < 1 || seats > 60) {
        return { status: 400, error: 'bad_seats' };
      }
      let bookingId = null, failure = null;
      db.exec('BEGIN IMMEDIATE');
      try {
        const line = row('SELECT * FROM microbus_lines WHERE id=? AND active=1',
          params.id);
        if (!line) failure = { status: 404, error: 'line_not_found' };
        else {
          const stops = stopsWithKm(parseStops(line));
          const runRow = currentRun(line.id);
          if (!Number.isInteger(p) || !Number.isInteger(q) ||
              p < 0 || q >= stops.length || p >= q) {
            failure = { status: 400, error: 'bad_stop_indexes' };
          } else if (!runRow || runRow.status !== 'boarding') {
            failure = { status: 409, error: 'not_boarding',
              message_ar: 'الميكروباص ده اتحرك أو مش بيحمّل دلوقتي' };
          } else if (row(`SELECT id FROM microbus_bookings WHERE run_id=?
              AND rider_id=? AND status='booked'`, runRow.id, rider.id)) {
            failure = { status: 409, error: 'already_booked',
              message_ar: 'إنت حاجز على الرحلة دي خلاص' };
          } else if (bookedSeats(runRow.id) + seats > line.capacity) {
            failure = { status: 409, error: 'not_enough_seats',
              seats_left: Math.max(0,
                line.capacity - bookedSeats(runRow.id)),
              message_ar: 'ما فيش كراسي كفاية فاضلة' };
          } else {
            const distanceKm = round2(
              stops[q].km_from_start - stops[p].km_from_start);
            const farePer = fareForDistanceKm(distanceKm);
            bookingId = randomUUID();
            run(`INSERT INTO microbus_bookings (id,run_id,line_id,rider_id,
              seats,pickup_stop_index,dropoff_stop_index,pickup_name,
              dropoff_name,distance_km,fare_per_person_egp,total_fare_egp)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
              bookingId, runRow.id, line.id, rider.id, seats, p, q,
              stops[p].name, stops[q].name, distanceKm, farePer,
              round2(farePer * seats));
          }
        }
        db.exec(failure ? 'ROLLBACK' : 'COMMIT');
      } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
      if (failure) return failure;
      const line = row('SELECT * FROM microbus_lines WHERE id=?', params.id);
      broadcastAll(lineEvent('microbus.line_updated', line));
      emitToUser('driver', line.captain_id,
        lineEvent('microbus.booking_created', line, {
          message_ar: 'راكب حجز كرسي على خطك' }));
      // Admin bell: who booked what on which line (tap -> microbus page).
      const bookingRow = row('SELECT * FROM microbus_bookings WHERE id=?', bookingId);
      emitToAdmins(lineEvent('microbus.booking_created', line, {
        booking: { ...bookingView(bookingRow), rider_name: rider.name } }));
      const departed = maybeAutoDepart(line);
      const booking = row('SELECT * FROM microbus_bookings WHERE id=?',
        bookingId);
      return { status: 201, booking: bookingView(booking),
        line: lineView(row('SELECT * FROM microbus_lines WHERE id=?',
          line.id)),
        departed,
        message_ar: departed
          ? 'اكتمل العدد والميكروباص اتحرك — خليك جاهز عند مكان الركوب'
          : 'تم حجز كرسيك — الدفع كاش عند الركوب' };
    });
  route('POST', '/api/v1/microbus/bookings/:id/cancel',
    (req, params, body, auth) => {
      const rider = riderFromAuth(auth);
      if (!rider) return { status: 403, error: 'rider_token_required' };
      const b = row('SELECT * FROM microbus_bookings WHERE id=?', params.id);
      if (!b) return { status: 404, error: 'booking_not_found' };
      if (b.rider_id !== rider.id) {
        return { status: 403, error: 'not_your_booking' };
      }
      if (b.status !== 'booked') {
        return { status: 409, error: 'booking_not_active' };
      }
      const runRow = row('SELECT * FROM microbus_runs WHERE id=?', b.run_id);
      if (runRow?.status !== 'boarding') {
        return { status: 409, error: 'already_departed',
          message_ar: 'الميكروباص اتحرك خلاص — ما ينفعش تلغي دلوقتي' };
      }
      run(`UPDATE microbus_bookings SET status='cancelled',updated_at=?
        WHERE id=?`, nowIso(), b.id);
      const line = row('SELECT * FROM microbus_lines WHERE id=?', b.line_id);
      broadcastAll(lineEvent('microbus.line_updated', line));
      emitToAdmins(lineEvent('microbus.booking_cancelled', line, {
        booking: { ...bookingView(row('SELECT * FROM microbus_bookings WHERE id=?', b.id)),
          rider_name: rider.name } }));
      return { ok: true, booking: bookingView(
        row('SELECT * FROM microbus_bookings WHERE id=?', b.id)),
        line: lineView(line) };
    });
  route('GET', '/api/v1/microbus/bookings/mine',
    (req, params, body, auth) => {
      const rider = riderFromAuth(auth);
      if (!rider) return { status: 403, error: 'rider_token_required' };
      const bookings = all(`SELECT * FROM microbus_bookings
        WHERE rider_id=? AND status='booked'
        ORDER BY created_at DESC LIMIT 20`, rider.id)
        .map((b) => bookingView(b));
      return { bookings };
    });

  // ---- run state machine: depart / arrive / reopen / cancel ----
  route('POST', '/api/v1/microbus/lines/:id/depart',
    (req, params, body, auth) => {
      const own = ownLineOrAdmin(auth, params.id);
      if (own.errorResult) return own.errorResult;
      const runRow = currentRun(own.line.id);
      if (!runRow || runRow.status !== 'boarding') {
        return { status: 409, error: 'not_boarding' };
      }
      if (!departRun(own.line, runRow, 'captain')) {
        return { status: 409, error: 'not_boarding' };
      }
      return { line: lineView(own.line, { withBookings: true }) };
    });
  route('POST', '/api/v1/microbus/lines/:id/arrive',
    (req, params, body, auth) => {
      const own = ownLineOrAdmin(auth, params.id);
      if (own.errorResult) return own.errorResult;
      const runRow = currentRun(own.line.id);
      if (!runRow || runRow.status !== 'departed') {
        return { status: 409, error: 'not_departed' };
      }
      const upd = run(`UPDATE microbus_runs SET status='arrived',
        arrived_at=?, progress_km=?, updated_at=?
        WHERE id=? AND status='departed'`,
        nowIso(), own.line.route_km, nowIso(), runRow.id);
      if (!upd.changes) return { status: 409, error: 'not_departed' };
      run(`UPDATE microbus_bookings SET status='completed',updated_at=?
        WHERE run_id=? AND status='booked'`, nowIso(), runRow.id);
      // A timed line's next departure is its next clock occurrence.
      if (own.line.departure_time) {
        run('UPDATE microbus_lines SET next_departure_at=?,updated_at=? WHERE id=?',
          nextDepartureIso(own.line.departure_time), nowIso(), own.line.id);
      }
      const line = row('SELECT * FROM microbus_lines WHERE id=?', own.line.id);
      notifyRun(line, currentRun(line.id),
        lineEvent('microbus.arrived', line, {
          message_ar: 'الميكروباص وصل لآخر الخط — حمد الله على السلامة' }));
      broadcastAll(lineEvent('microbus.line_updated', line));
      return { line: lineView(line, { withBookings: true }) };
    });
  route('POST', '/api/v1/microbus/lines/:id/reopen',
    (req, params, body, auth) => {
      const own = ownLineOrAdmin(auth, params.id);
      if (own.errorResult) return own.errorResult;
      const runRow = currentRun(own.line.id);
      if (runRow && ['boarding', 'departed'].includes(runRow.status)) {
        return { status: 409, error: 'run_already_open' };
      }
      run('UPDATE microbus_lines SET active=1,updated_at=? WHERE id=?',
        nowIso(), own.line.id);
      run('INSERT INTO microbus_runs (id,line_id) VALUES (?,?)',
        randomUUID(), own.line.id);
      const line = row('SELECT * FROM microbus_lines WHERE id=?', own.line.id);
      broadcastAll(lineEvent('microbus.line_updated', line));
      return { line: lineView(line, { withBookings: true }) };
    });
  route('POST', '/api/v1/microbus/lines/:id/cancel-run',
    (req, params, body, auth) => {
      const own = ownLineOrAdmin(auth, params.id);
      if (own.errorResult) return own.errorResult;
      const runRow = currentRun(own.line.id);
      if (!runRow || runRow.status !== 'boarding') {
        return { status: 409, error: 'not_boarding' };
      }
      run(`UPDATE microbus_bookings SET status='cancelled',updated_at=?
        WHERE run_id=? AND status='booked'`, nowIso(), runRow.id);
      run(`UPDATE microbus_runs SET status='cancelled',updated_at=?
        WHERE id=?`, nowIso(), runRow.id);
      notifyRun(own.line, runRow, lineEvent('microbus.cancelled', own.line, {
        message_ar: 'رحلة الميكروباص دي اتلغت' }));
      broadcastAll(lineEvent('microbus.line_updated', own.line));
      return { line: lineView(own.line, { withBookings: true }) };
    });

  // ---- live location + progress (captain owner only) ----
  route('POST', '/api/v1/microbus/lines/:id/location',
    (req, params, body, auth) => {
      const d = driverFromAuth(auth);
      if (!d) return { status: 403, error: 'driver_token_required' };
      const line = row('SELECT * FROM microbus_lines WHERE id=?', params.id);
      if (!line) return { status: 404, error: 'line_not_found' };
      if (line.captain_id !== d.id) {
        return { status: 403, error: 'not_your_line' };
      }
      const lat = Number(body.lat), lng = Number(body.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) ||
          Math.abs(lat) > 90 || Math.abs(lng) > 180) {
        return { status: 400, error: 'bad_coords' };
      }
      const runRow = currentRun(line.id);
      if (!runRow || !['boarding', 'departed'].includes(runRow.status)) {
        return { status: 409, error: 'run_not_active' };
      }
      const proj = projectOnRoute(parseStops(line), lat, lng);
      // Progress only moves forward along the line.
      const progress = Math.max(runRow.progress_km || 0, proj.route_km);
      run(`UPDATE microbus_runs SET live_lat=?,live_lng=?,live_at=?,
        progress_km=?,updated_at=? WHERE id=?`,
        lat, lng, nowIso(), progress, nowIso(), runRow.id);
      run(`UPDATE drivers SET lat=?,lng=?,location_updated_at=?,updated_at=?
        WHERE id=?`, lat, lng, nowIso(), nowIso(), d.id);
      const fresh = row('SELECT * FROM microbus_lines WHERE id=?', line.id);
      const view = lineView(fresh);
      notifyRun(fresh, currentRun(line.id), {
        type: 'microbus.location', line_id: line.id,
        lat, lng, progress_km: progress,
        progress_pct: view.run?.progress_pct ?? 0,
        next_stop: view.run?.next_stop || null, line: view });
      return { ok: true, progress_km: progress,
        progress_pct: view.run?.progress_pct ?? 0,
        next_stop: view.run?.next_stop || null, line: view };
    });
}
