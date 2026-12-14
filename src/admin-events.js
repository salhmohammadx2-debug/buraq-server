// Admin bell event feed (Saleh): every operational event — rider/captain
// actions, complaints, captain applications, vehicle-change requests,
// SOS, security alerts, trips/orders/shipping created/completed/
// cancelled, microbus bookings/runs — lands in admin_events with an
// Arabic who-did-what description and the EXACT admin page/item to open
// on tap. Owner + helpers read the same feed; read state is per admin
// account, so one helper reading never clears the owner's badge.
//
// Events are derived centrally in server.js emitToAdmins() from the
// existing WS event points (plus a few explicit emits where no WS event
// existed: registrations, trip creation, microbus booking), so a new
// feature that already notifies admins shows in the bell for free.
// dedupe_key makes re-emitted transitions land exactly once.
import { randomUUID } from 'node:crypto';
import { row, all, run, nowIso } from './db.js';

export function adminEventView(e, adminId = null) {
  if (!e) return null;
  let meta = {};
  try { meta = JSON.parse(e.meta_json || '{}'); } catch { meta = {}; }
  const read = adminId
    ? !!row('SELECT 1 AS x FROM admin_event_reads WHERE event_id=? AND admin_id=?',
        e.id, adminId)
    : !!e.read_at;
  return {
    id: e.id, kind: e.kind, title_ar: e.title_ar, body_ar: e.body_ar || '',
    description_ar: e.body_ar ? `${e.title_ar} — ${e.body_ar}` : e.title_ar,
    actor_role: e.actor_role || '', actor_id: e.actor_id ?? null,
    actor_name: e.actor_name || '',
    // Tap target: the admin app opens this exact page/item.
    target_page: e.target_page || 'myNotifications',
    target_kind: e.target_kind || '', target_id: e.target_id ?? null,
    target: { page: e.target_page || 'myNotifications',
      kind: e.target_kind || '', id: e.target_id ?? null },
    meta, read, read_at: e.read_at ?? null,
    created_at: e.created_at,
  };
}

// Insert one event. Returns the stored row, or null when the dedupe_key
// already landed (re-emit / backfill re-run) — callers then skip the WS
// bell push so nobody gets the same event twice.
export function recordAdminEvent({ kind, titleAr, bodyAr = '', actorRole = '',
  actorId = null, actorName = '', targetPage = 'myNotifications',
  targetKind = '', targetId = null, meta = {}, dedupeKey = null,
  createdAt = null }) {
  if (!kind || !titleAr) return null;
  if (dedupeKey && row('SELECT id FROM admin_events WHERE dedupe_key=?', dedupeKey)) {
    return null;
  }
  const id = randomUUID();
  try {
    run(`INSERT INTO admin_events (id, kind, title_ar, body_ar, actor_role,
           actor_id, actor_name, target_page, target_kind, target_id,
           meta_json, dedupe_key, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, kind, String(titleAr).slice(0, 300), String(bodyAr || '').slice(0, 1000),
      actorRole || '', actorId || null, String(actorName || '').slice(0, 160),
      targetPage || 'myNotifications', targetKind || '', targetId || null,
      JSON.stringify(meta || {}).slice(0, 4000), dedupeKey || null,
      // Normalise to SQLite datetime('now') shape (UTC, space separator)
      // so lexicographic ordering matches the backfilled legacy rows.
      String(createdAt || nowIso()).replace('T', ' ').replace(/\.\d+Z$/, '').replace(/Z$/, ''));
  } catch (err) {
    // Unique dedupe race: the event already landed, that is success.
    if (dedupeKey && /UNIQUE/i.test(err.message || '')) return null;
    throw err;
  }
  // Prune: keep the newest 2000 events (bell history, not an archive;
  // the audit logs keep the permanent record). Cheap, runs per insert.
  run(`DELETE FROM admin_event_reads WHERE event_id IN
         (SELECT id FROM admin_events ORDER BY created_at DESC, rowid DESC
          LIMIT -1 OFFSET 2000)`);
  run(`DELETE FROM admin_events WHERE id IN
         (SELECT id FROM admin_events ORDER BY created_at DESC, rowid DESC
          LIMIT -1 OFFSET 2000)`);
  return row('SELECT * FROM admin_events WHERE id=?', id);
}

export function listAdminEvents(adminId, { limit = 100, before = null,
  unreadOnly = false } = {}) {
  const lim = Math.min(200, Math.max(1, Number(limit) || 100));
  let sql = `SELECT e.*, r.read_at AS read_at FROM admin_events e
    LEFT JOIN admin_event_reads r ON r.event_id=e.id AND r.admin_id=?
    WHERE 1=1`;
  const p = [adminId];
  if (unreadOnly) sql += ' AND r.read_at IS NULL';
  if (before) { sql += ' AND e.created_at < ?'; p.push(before); }
  sql += ' ORDER BY e.created_at DESC, e.rowid DESC LIMIT ?';
  p.push(lim);
  return all(sql, ...p).map((e) => adminEventView(e));
}

export function adminEventsUnread(adminId) {
  return row(`SELECT COUNT(*) AS c FROM admin_events e
    LEFT JOIN admin_event_reads r ON r.event_id=e.id AND r.admin_id=?
    WHERE r.read_at IS NULL`, adminId).c;
}

export function markAdminEventRead(adminId, eventId) {
  const e = row('SELECT * FROM admin_events WHERE id=?', eventId);
  if (!e) return null;
  run(`INSERT INTO admin_event_reads (event_id, admin_id, read_at)
       VALUES (?,?,?) ON CONFLICT(event_id, admin_id)
       DO UPDATE SET read_at=excluded.read_at`, eventId, adminId, nowIso());
  return adminEventView(e, adminId);
}

export function markAllAdminEventsRead(adminId) {
  const before = adminEventsUnread(adminId);
  run(`INSERT INTO admin_event_reads (event_id, admin_id, read_at)
       SELECT id, ?, ? FROM admin_events WHERE 1
       ON CONFLICT(event_id, admin_id) DO NOTHING`, adminId, nowIso());
  return before;
}

// Backfill on boot (idempotent via dedupe keys): recent complaints,
// pending captain applications, pending vehicle-change requests, active
// SOS and recent security alerts that predate the bell still show up,
// with their original timestamps. Only rows from the last 30 days, so a
// fresh install on an old DB does not flood the badge with history.
export function backfillAdminEvents() {
  let added = 0;
  const since = "datetime('now','-30 days')";
  for (const c of all(`SELECT * FROM complaints WHERE created_at >= ${since}
      ORDER BY created_at DESC LIMIT 100`)) {
    const who = c.source_role === 'captain' ? 'الكابتن' : 'الراكب';
    if (recordAdminEvent({
      kind: 'complaint.created',
      titleAr: `شكوى جديدة من ${who} ${c.source_name || ''}`.trim(),
      bodyAr: `رقم التأكيد ${c.confirmation_number} — ${String(c.description || '').slice(0, 160)}`,
      actorRole: c.source_role, actorId: c.source_id, actorName: c.source_name || '',
      targetPage: 'inbox', targetKind: 'complaint', targetId: c.id,
      meta: { complaint_id: c.id, confirmation_number: c.confirmation_number,
        source_role: c.source_role, backfilled: true },
      dedupeKey: `complaint-created:${c.id}`, createdAt: c.created_at,
    })) added++;
  }
  for (const d of all(`SELECT * FROM drivers WHERE is_demo=0 AND status='pending'
      AND held=0 AND created_at >= ${since} ORDER BY created_at DESC LIMIT 100`)) {
    if (recordAdminEvent({
      kind: 'captain.application',
      titleAr: `طلب تسجيل كابتن جديد: ${d.name}`,
      bodyAr: 'مستني مراجعة الإدارة والموافقة أو الرفض',
      actorRole: 'captain', actorId: d.id, actorName: d.name,
      targetPage: 'applications', targetKind: 'captain', targetId: d.id,
      meta: { captain_id: d.id, vehicle_type_key: d.vehicle_type_key, backfilled: true },
      dedupeKey: `captain-application:${d.id}`, createdAt: d.created_at,
    })) added++;
  }
  try {
    for (const vc of all(`SELECT v.*, d.name AS driver_name
        FROM vehicle_change_requests v JOIN drivers d ON d.id=v.driver_id
        WHERE v.status='pending' AND v.created_at >= ${since}
        ORDER BY v.created_at DESC LIMIT 100`)) {
      if (recordAdminEvent({
        kind: 'vehicle_change.requested',
        titleAr: `الكابتن ${vc.driver_name} طلب تغيير مركبة`,
        bodyAr: 'مستني مراجعة الإدارة والموافقة أو الرفض',
        actorRole: 'captain', actorId: vc.driver_id, actorName: vc.driver_name,
        targetPage: 'applications', targetKind: 'vehicle_change', targetId: vc.id,
        meta: { vehicle_change_id: vc.id, captain_id: vc.driver_id, backfilled: true },
        dedupeKey: `vehicle-change:${vc.id}`, createdAt: vc.created_at,
      })) added++;
    }
  } catch { /* table shape differs on very old DBs: skip, never block boot */ }
  for (const a of all(`SELECT * FROM sos_alerts WHERE status='active'
      ORDER BY created_at DESC LIMIT 50`)) {
    if (recordAdminEvent({
      kind: 'sos.alert',
      titleAr: `نداء استغاثة SOS من ${a.subject_role === 'driver' ? 'الكابتن' : 'الراكب'} ${a.subject_name}`,
      bodyAr: a.message || 'طلب مساعدة عاجلة — الموقع في صفحة تنبيهات الأمان',
      actorRole: a.subject_role === 'driver' ? 'captain' : 'rider',
      actorId: a.subject_id, actorName: a.subject_name,
      targetPage: 'alerts', targetKind: 'sos', targetId: a.id,
      meta: { sos_id: a.id, trip_id: a.trip_id, backfilled: true },
      dedupeKey: `sos:${a.id}`, createdAt: a.created_at,
    })) added++;
  }
  for (const a of all(`SELECT * FROM security_alerts
      WHERE created_at >= ${since} ORDER BY created_at DESC LIMIT 50`)) {
    if (recordAdminEvent({
      kind: 'security.alert',
      titleAr: `تنبيه أمان: ${a.driver_name || 'كابتن'}`,
      bodyAr: a.detail_ar || a.kind,
      actorRole: 'captain', actorId: a.driver_id, actorName: a.driver_name || '',
      targetPage: 'alerts', targetKind: 'security', targetId: a.id,
      meta: { security_alert_id: a.id, captain_id: a.driver_id, backfilled: true },
      dedupeKey: `security:${a.id}`, createdAt: a.created_at,
    })) added++;
  }
  return added;
}
