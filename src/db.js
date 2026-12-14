// SQLite schema for the Buraq pilot backend (node:sqlite, zero-config).
// Every region-scoped table carries region_id so the admin app can open
// new governorates/markazes without code changes.
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { config } from './config.js';

mkdirSync(dirname(config.dbPath), { recursive: true });

export const db = new DatabaseSync(config.dbPath);
db.exec('PRAGMA journal_mode = WAL;');
// WAL + NORMAL: durable against app crashes, no fsync per statement
// (FULL made first-boot seeding take seconds on slow storage).
db.exec('PRAGMA synchronous = NORMAL;');
db.exec('PRAGMA foreign_keys = ON;');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS regions (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('governorate','markaz')),
  parent_id TEXT REFERENCES regions(id),
  name_ar TEXT NOT NULL,
  lat REAL, lng REAL,
  is_active INTEGER NOT NULL DEFAULT 0,
  is_pilot INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS vehicle_types (
  id TEXT PRIMARY KEY,
  region_id TEXT REFERENCES regions(id),
  key TEXT NOT NULL,
  name_ar TEXT NOT NULL,
  section TEXT NOT NULL CHECK (section IN ('ride','shipping','shared')),
  flag_fall REAL NOT NULL DEFAULT 0,
  per_km REAL NOT NULL DEFAULT 0,
  -- Pricing mode per vehicle type (region row overrides global, as fares do):
  -- 'meter' = flag_fall + per_km*distance floor (default, backward compat);
  -- 'conventional' (عرفي/بالاتفاق) = agreed price inside [min,max] when set.
  pricing_mode TEXT NOT NULL DEFAULT 'meter' CHECK (pricing_mode IN ('meter','conventional')),
  conventional_min_egp REAL,
  conventional_max_egp REAL,
  fare_source TEXT NOT NULL DEFAULT 'placeholder',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(region_id, key)
);

CREATE TABLE IF NOT EXISTS drivers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT,
  verified INTEGER NOT NULL DEFAULT 0,
  rating REAL NOT NULL DEFAULT 5.0,
  trips_count INTEGER NOT NULL DEFAULT 0,
  vehicle_type_key TEXT NOT NULL,
  vehicle_model TEXT DEFAULT '',
  plate TEXT DEFAULT '',
  region_id TEXT REFERENCES regions(id),
  lat REAL, lng REAL,
  online INTEGER NOT NULL DEFAULT 0,
  -- Captain work mode (Saleh): which kind of work he is taking right now.
  -- Persisted across restarts/logins; dispatch + availability filter on it.
  -- Compatibility with vehicle_type_key is enforced in src/server.js
  -- (passengers=tuk-tuk/motorcycle/private-car, orders=motorcycle/tricycle,
  -- shipping=tricycle/quarter-truck, microbus_trips=microbus). The column
  -- default is only a placeholder: inserts/migration set the real default
  -- for the vehicle (see the work-mode migration below).
  work_mode TEXT NOT NULL DEFAULT 'passengers'
    CHECK (work_mode IN ('passengers','orders','shipping','microbus_trips')),
  -- Legacy flag: 1 only on the old seeded demo rows (removed by the boot
  -- migration in src/migrate.js). Real registered drivers are always 0.
  is_demo INTEGER NOT NULL DEFAULT 0,
  -- Registration tier the captain chose: 'verified' (documents submitted,
  -- badge only after admin approval) or 'unverified'.
  tier TEXT NOT NULL DEFAULT 'unverified' CHECK (tier IN ('verified','unverified')),
  -- Application lifecycle: new captains are 'pending' until the admin
  -- approves ('approved' = may work) or rejects ('rejected', may reapply).
  -- 'suspended' is an admin stop on an approved captain. Only 'approved'
  -- drivers may go online / receive offers. Legacy 'active' rows are
  -- grandfathered to 'approved' by the migration below.
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','suspended')),
  reject_reason TEXT NOT NULL DEFAULT '',
  -- Admin account control: status_reason is the optional reason the admin
  -- wrote for suspend/pending (shown to the captain, cleared on activate).
  -- held=1 distinguishes an approved captain the admin put back to
  -- 'pending' (تعليق) from a brand-new application awaiting first review.
  status_reason TEXT NOT NULL DEFAULT '',
  held INTEGER NOT NULL DEFAULT 0,
  -- JSON metadata about submitted documents (names/types only, no binaries).
  documents_meta TEXT NOT NULL DEFAULT '{}',
  location_updated_at TEXT,
  -- Real account credential: scrypt hash only (src/auth.js), never plaintext.
  -- NULL = legacy passwordless account (unclaimable by phone alone while
  -- REQUIRE_PASSWORD is on, the default; owner resets it from admin).
  password_hash TEXT,
  password_updated_at TEXT,
  phone_verified INTEGER NOT NULL DEFAULT 0,
  rating_count INTEGER NOT NULL DEFAULT 0,
  -- Captain subscription (Saleh): admin sets/extends the expiry; amount is
  -- admin-entered only (NULL until he sets it — never invented). The
  -- expiry-reminder data (days left / expiring soon) is derived in
  -- src/server.js subscriptionView().
  subscription_started_at TEXT,
  subscription_expires_at TEXT,
  subscription_amount_egp REAL,
  -- Offers (Saleh): 'free_first_month' | 'paid' | 'admin_grant' | ''.
  -- device_hash is SHA-256 of the app-supplied device_id (Android ID);
  -- the raw device id is never stored. See src/offers.js.
  subscription_plan TEXT NOT NULL DEFAULT '',
  device_hash TEXT,
  offer_conflict_identity_id TEXT,
  last_login_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS vehicle_change_requests (
  id TEXT PRIMARY KEY,
  driver_id TEXT NOT NULL REFERENCES drivers(id),
  from_vehicle_type_key TEXT NOT NULL,
  to_vehicle_type_key TEXT NOT NULL,
  tier TEXT NOT NULL DEFAULT 'unverified' CHECK (tier IN ('verified','unverified')),
  vehicle_model TEXT DEFAULT '',
  plate TEXT DEFAULT '',
  -- JSON metadata about new-vehicle photos/documents (names/types/sizes
  -- only; binaries are not uploaded yet).
  documents_meta TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  reject_reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  reviewed_at TEXT
);

CREATE TABLE IF NOT EXISTS riders (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT NOT NULL UNIQUE,
  phone_verified INTEGER NOT NULL DEFAULT 0,
  -- Admin account control: only 'active' riders may order. 'suspended'
  -- (إيقاف) and 'pending' (تعليق) block ordering with an honest error;
  -- status_reason is the admin's optional reason, cleared on activate.
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','pending','suspended')),
  status_reason TEXT NOT NULL DEFAULT '',
  password_hash TEXT,
  password_updated_at TEXT,
  last_login_at TEXT,
  -- Rider free trips (Saleh): 3 free ride trips per 6-month period,
  -- bound to device+phone+account in offer_identities (src/offers.js).
  device_hash TEXT,
  offer_conflict_identity_id TEXT,
  free_trip_period_started_at TEXT,
  free_trip_period_ends_at TEXT,
  free_trips_total INTEGER NOT NULL DEFAULT 0,
  free_trips_used INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Admin accounts (Saleh = owner; helpers he creates). Operational admin
-- routes accept any active admin account; account management is owner-only.
-- The bootstrap ADMIN_TOKEN / minted token stays as the owner recovery path.
CREATE TABLE IF NOT EXISTS admin_accounts (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  phone TEXT,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'helper' CHECK (role IN ('owner','helper')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  created_by TEXT,
  last_login_at TEXT,
  password_updated_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Sessions. token stores ONLY the SHA-256 hash of the bearer token —
-- a leaked DB yields no usable token. kind: access (apps' token) or
-- refresh (rotates; reuse of a rotated refresh revokes the whole family).
CREATE TABLE IF NOT EXISTS auth_tokens (
  token TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('rider','driver','admin')),
  subject_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'access' CHECK (kind IN ('access','refresh')),
  session_id TEXT,
  family_id TEXT,
  expires_at TEXT,
  revoked_at TEXT,
  last_seen_at TEXT,
  device_label TEXT NOT NULL DEFAULT '',
  hashed INTEGER NOT NULL DEFAULT 0, -- 1 only for rows this code issued hashed
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Auth audit trail: every login/register/logout/password/OTP/admin-account
-- event. Never stores passwords, tokens, or raw IPs (ip_hash only).
CREATE TABLE IF NOT EXISTS auth_audit (
  id TEXT PRIMARY KEY,
  event TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  subject_id TEXT NOT NULL DEFAULT '',
  identifier TEXT NOT NULL DEFAULT '',
  success INTEGER NOT NULL DEFAULT 1,
  reason TEXT NOT NULL DEFAULT '',
  ip_hash TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Persisted brute-force counters (login + OTP). Survives server restarts,
-- unlike the old in-memory OTP map.
CREATE TABLE IF NOT EXISTS login_attempts (
  key TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  identifier TEXT NOT NULL DEFAULT '',
  fails INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  window_started_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Rider -> captain ratings on completed trips (server-side account data).
CREATE TABLE IF NOT EXISTS trip_ratings (
  id TEXT PRIMARY KEY,
  trip_id TEXT NOT NULL REFERENCES trips(id),
  rider_id TEXT NOT NULL,
  driver_id TEXT NOT NULL,
  stars INTEGER NOT NULL CHECK (stars BETWEEN 1 AND 5),
  tags TEXT NOT NULL DEFAULT '[]',
  comment TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(trip_id, rider_id)
);

CREATE TABLE IF NOT EXISTS trips (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('ride','shipping','order','shared')),
  rider_id TEXT REFERENCES riders(id),
  region_id TEXT REFERENCES regions(id),
  vehicle_type_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested','offered','accepted','en_route','arrived','boarded','completed','cancelled','no_driver')),
  from_name TEXT DEFAULT '', from_lat REAL, from_lng REAL,
  to_name TEXT DEFAULT '', to_lat REAL, to_lng REAL,
  distance_km REAL, fare REAL,
  agreed_price REAL,
  pricing_mode TEXT NOT NULL DEFAULT 'meter',
  -- Shared (microbus; legacy toyota rows keep theirs): total_fare is the WHOLE vehicle price;
  -- fare is one passenger's share (total / passenger_count), refreshed
  -- as seats fill/empty. passenger_count snapshots the split divisor.
  total_fare REAL,
  passenger_count INTEGER,
  weight_kg REAL,
  cargo_type TEXT DEFAULT '',
  cargo_description TEXT DEFAULT '',
  -- Shipping owner-quote: the captain quotes on cargo type/weight/
  -- distance; fare stays NULL until the customer accepts the quote.
  quote_price REAL,
  quote_status TEXT NOT NULL DEFAULT '',
  quote_driver_id TEXT,
  quote_submitted_at TEXT,
  quote_responded_at TEXT,
  driver_id TEXT REFERENCES drivers(id),
  offered_driver_ids TEXT NOT NULL DEFAULT '[]',
  current_offer_driver_id TEXT REFERENCES drivers(id),
  offer_status TEXT DEFAULT '',
  offered_at TEXT,
  offer_expires_at TEXT,
  voice_request INTEGER NOT NULL DEFAULT 0,
  -- Scheduled booking (Saleh): scheduled_at = when dispatch starts. The
  -- trip stays 'requested' (no new status — existing DBs' CHECK would
  -- reject one) and is NEVER offered before that time; dispatched_at
  -- stamps when the sweeper actually sent it to dispatch.
  scheduled_at TEXT,
  dispatched_at TEXT,
  -- Free-trip fare application: fare=0 honestly, original/discount kept.
  -- free_trip_status: reserved (at booking) -> consumed (completed) or
  -- released (cancelled / no_driver, counter restored). discount_egp is
  -- SHARED with the coupon snapshot below (they never stack on one ride)
  -- and stays nullable: a coupon on a not-yet-priced shipping quote has
  -- discount_egp/payable_egp NULL until the quote is accepted.
  original_fare_egp REAL,
  free_trip INTEGER NOT NULL DEFAULT 0,
  free_trip_status TEXT NOT NULL DEFAULT '',
  free_trip_period_started_at TEXT,
  captain_cancel_count INTEGER NOT NULL DEFAULT 0,
  cancelled_by TEXT DEFAULT '',
  -- Discount coupon snapshot on the trip (suggestion 12): fare stays the
  -- GROSS price (meter floor intact); discount_egp/payable_egp are what
  -- the rider actually pays in cash. coupon_status: '' (none) |
  -- reserved | redeemed | released.
  coupon_id TEXT,
  coupon_code TEXT NOT NULL DEFAULT '',
  coupon_status TEXT NOT NULL DEFAULT '',
  discount_egp REAL,
  payable_egp REAL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS trip_confirmations (
  id TEXT PRIMARY KEY,
  trip_id TEXT NOT NULL REFERENCES trips(id),
  kind TEXT NOT NULL CHECK (kind IN ('loaded','delivered','boarded','completed')),
  answer TEXT NOT NULL CHECK (answer IN ('yes','no')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS trip_messages (
  id TEXT PRIMARY KEY,
  trip_id TEXT NOT NULL REFERENCES trips(id),
  sender_role TEXT NOT NULL CHECK (sender_role IN ('rider','driver','admin')),
  sender_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('text','voice','photo')),
  body TEXT DEFAULT '',
  media_meta TEXT DEFAULT '',
  -- Chat receipts (Saleh): delivered_at = the other side's app received
  -- it (fetched / socket in room / explicit receipt), read_at = opened.
  -- receipt_by_* is who receipted (never the sender).
  delivered_at TEXT,
  read_at TEXT,
  receipt_by_role TEXT DEFAULT '',
  receipt_by_id TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS places (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name_ar TEXT NOT NULL,
  lat REAL NOT NULL, lng REAL NOT NULL,
  is_favorite INTEGER NOT NULL DEFAULT 0,
  sync_status TEXT NOT NULL DEFAULT 'synced',
  -- Public landmarks (admin-curated, shown to every rider/captain) share this
  -- table: is_public=1 + owner_id='admin'. User places stay is_public=0.
  category TEXT DEFAULT '',
  region_id TEXT,
  is_public INTEGER DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS complaints (
  id TEXT PRIMARY KEY,
  rider_id TEXT,
  rider_phone TEXT NOT NULL,
  -- Who sent it: 'rider' (original) or 'captain' (captain app, to admin).
  -- source_* mirror the sender account (id/name/phone from HIS token,
  -- never from the request body); driver_id is set for captain complaints.
  -- rider_id/rider_phone stay for backward compatibility (rider_phone
  -- carries the sender phone for captain rows too, it is NOT NULL legacy).
  source_role TEXT NOT NULL DEFAULT 'rider' CHECK (source_role IN ('rider','captain')),
  source_id TEXT,
  source_name TEXT NOT NULL DEFAULT '',
  source_phone TEXT NOT NULL DEFAULT '',
  driver_id TEXT,
  trip_id TEXT,
  -- Captain complaint ABOUT a rider: the reported rider, derived server-side
  -- from a trip this captain drove (never trusted from the body alone).
  -- target_* is a snapshot so the admin queue + audit trail survive the
  -- rider account being deleted; target_rider_phone is ADMIN-ONLY and is
  -- stripped from every captain-facing payload. No rider rating anywhere:
  -- a complaint is text to the admin, not stars on the rider.
  target_rider_id TEXT,
  target_rider_name TEXT NOT NULL DEFAULT '',
  target_rider_phone TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL CHECK (type IN ('lost_item','driver_behavior','rider_behavior','app_problem','other')),
  description TEXT NOT NULL,
  confirmation_number TEXT NOT NULL UNIQUE,
  -- Queue lifecycle: 'received' (waiting for admin) -> 'resolved' (admin
  -- took an action) | 'dismissed' (admin closed it with no action).
  status TEXT NOT NULL DEFAULT 'received',
  resolution_action TEXT NOT NULL DEFAULT '',
  resolution_reason TEXT NOT NULL DEFAULT '',
  reviewed_by TEXT NOT NULL DEFAULT '',
  reviewed_at TEXT,
  -- Admin reply delivered back to the sender's own app (rider/captain):
  -- status lifecycle received (انتظار) -> in_progress (قيد المعالجة)
  -- -> resolved (تم الحل); 'dismissed' is the legacy closed-no-action.
  admin_reply TEXT NOT NULL DEFAULT '',
  admin_reply_at TEXT,
  admin_reply_by TEXT NOT NULL DEFAULT '',
  admin_reply_by_name TEXT NOT NULL DEFAULT '',
  updated_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Block-pair (admin action on a captain complaint): this captain is never
-- offered this rider's trips again. Dispatch excludes the pair; other
-- captains are unaffected and the rider keeps ordering normally.
CREATE TABLE IF NOT EXISTS captain_rider_blocks (
  driver_id TEXT NOT NULL,
  rider_id TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  complaint_id TEXT,
  created_by TEXT NOT NULL DEFAULT 'admin',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (driver_id, rider_id)
);

-- Rider phone ban list (admin delete+ban): the normalised Egyptian phone
-- can never register / log in / OTP as a RIDER again, even though the
-- account row is deleted. Captain registration with the same phone is a
-- different role and is not blocked by a rider ban. Admin can unban.
CREATE TABLE IF NOT EXISTS rider_phone_bans (
  phone TEXT PRIMARY KEY,
  rider_id TEXT,
  rider_name TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  complaint_id TEXT,
  banned_by TEXT NOT NULL DEFAULT 'admin',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS feed_posts (
  id TEXT PRIMARY KEY,
  -- 'admin' (news/announcement/lost&found) or 'captain' (lost&found only:
  -- found_item = item a passenger forgot, lost_item = captain lost it).
  author_role TEXT NOT NULL DEFAULT 'admin',
  author_id TEXT,
  author_name TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL CHECK (kind IN ('found_item','lost_item','news','announcement')),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  photo_meta TEXT DEFAULT '',
  likes_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS feed_likes (
  post_id TEXT NOT NULL REFERENCES feed_posts(id),
  liker_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (post_id, liker_id)
);

CREATE TABLE IF NOT EXISTS admin_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS otp_codes (
  id TEXT PRIMARY KEY,
  phone TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  salt TEXT NOT NULL DEFAULT '',
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS push_tokens (
  id TEXT PRIMARY KEY,
  subject_role TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  token TEXT NOT NULL,
  platform TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Travel/bus offices (مكاتب سفر): admin-curated ONLY. Seeded with ZERO rows;
-- a phone number exists here only when the admin entered a real one.
CREATE TABLE IF NOT EXISTS travel_offices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  city TEXT NOT NULL DEFAULT '',
  region_id TEXT REFERENCES regions(id),
  phones TEXT NOT NULL DEFAULT '[]',
  address TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Metro fare tiers: seeded once from the rider app's existing documented
-- tiers (see src/seed.js), then owned by the admin. source stays honest.
CREATE TABLE IF NOT EXISTS metro_fares (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  stations_from INTEGER NOT NULL,
  stations_to INTEGER NOT NULL,
  price_egp REAL NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'إدارة بُراق',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Train prices: seeded EMPTY (no invented train prices); admin adds real
-- documented route/class prices only.
CREATE TABLE IF NOT EXISTS train_prices (
  id TEXT PRIMARY KEY,
  route_from TEXT NOT NULL,
  route_to TEXT NOT NULL,
  train_class TEXT NOT NULL DEFAULT '',
  price_egp REAL NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'إدارة بُراق',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- App-config: admin's fixed remote controls over rider/captain apps.
-- One row per top-level section (JSON value), merged over code defaults in
-- src/app-config.js. No rows = defaults = pre-feature behavior.
CREATE TABLE IF NOT EXISTS app_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Admin audit log: who did what (app-config updates), payload summary, when.
CREATE TABLE IF NOT EXISTS admin_audit (
  id TEXT PRIMARY KEY,
  who TEXT NOT NULL DEFAULT 'admin',
  action TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  ts TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Metro fare proposals from the official source: detected changes wait
-- here for admin approval; NEVER auto-published (Saleh, 2026-12-13).
CREATE TABLE IF NOT EXISTS metro_price_proposals (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'pending',
  old_tiers TEXT NOT NULL DEFAULT '[]',
  new_tiers TEXT NOT NULL DEFAULT '[]',
  source_url TEXT NOT NULL DEFAULT '',
  fetched_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  decided_at TEXT,
  decided_by TEXT NOT NULL DEFAULT ''
);

-- SOS alerts (Saleh): rider/captain presses SOS -> location lands here and
-- is pushed to every connected admin socket instantly (src/server.js).
-- subject_phone is an admin-only snapshot for the emergency call-back; it
-- never reaches rider/captain payloads.
CREATE TABLE IF NOT EXISTS sos_alerts (
  id TEXT PRIMARY KEY,
  subject_role TEXT NOT NULL CHECK (subject_role IN ('rider','driver')),
  subject_id TEXT NOT NULL,
  subject_name TEXT NOT NULL DEFAULT '',
  subject_phone TEXT NOT NULL DEFAULT '',
  trip_id TEXT,
  lat REAL NOT NULL, lng REAL NOT NULL,
  message TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','acknowledged','resolved')),
  acknowledged_by TEXT DEFAULT '',
  acknowledged_at TEXT,
  resolved_by TEXT DEFAULT '',
  resolved_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Captain cancels (Saleh): an assigned captain cancelling does NOT end
-- the rider's trip — it re-dispatches. Each cancel is recorded here for
-- the admin (who/when/reason/from which status).
CREATE TABLE IF NOT EXISTS trip_captain_cancels (
  id TEXT PRIMARY KEY,
  trip_id TEXT NOT NULL REFERENCES trips(id),
  driver_id TEXT,
  reason TEXT NOT NULL DEFAULT '',
  from_status TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ---------- offers: captain free first month + rider free trips ----------
-- Global per-offer switch (admin stop/re-enable). One row per offer kind.
CREATE TABLE IF NOT EXISTS offer_controls (
  offer_kind TEXT PRIMARY KEY CHECK (offer_kind IN ('captain_free_month','rider_free_trips')),
  enabled INTEGER NOT NULL DEFAULT 1,
  stopped_at TEXT,
  updated_by TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Eligibility identity: the anti-abuse binding. It SURVIVES account
-- deletion, so delete + re-register on the same device/phone gets no new
-- freebie. Only hashes are stored (phone/device/account), never raw ids.
CREATE TABLE IF NOT EXISTS offer_identities (
  id TEXT PRIMARY KEY,
  offer_kind TEXT NOT NULL CHECK (offer_kind IN ('captain_free_month','rider_free_trips')),
  account_role TEXT NOT NULL CHECK (account_role IN ('rider','driver')),
  account_id TEXT,
  phone_hash TEXT,
  device_hash TEXT,
  status TEXT NOT NULL DEFAULT 'eligible'
    CHECK (status IN ('eligible','granted','disabled')),
  person_disabled INTEGER NOT NULL DEFAULT 0,
  disabled_reason TEXT NOT NULL DEFAULT '',
  paused_since TEXT,
  granted_at TEXT,
  period_started_at TEXT,
  period_ends_at TEXT,
  trips_total INTEGER NOT NULL DEFAULT 0,
  trips_used INTEGER NOT NULL DEFAULT 0,
  free_expires_at TEXT,
  conflict_reason TEXT NOT NULL DEFAULT '',
  conflict_at TEXT,
  reset_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Every phone/device/account key ever bound to an identity (a captain who
-- changes phones does not free his old device for a second free month).
CREATE TABLE IF NOT EXISTS offer_identity_keys (
  id TEXT PRIMARY KEY,
  identity_id TEXT NOT NULL REFERENCES offer_identities(id),
  offer_kind TEXT NOT NULL,
  key_type TEXT NOT NULL CHECK (key_type IN ('phone','device','account')),
  key_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(offer_kind, key_type, key_hash)
);
-- Offer audit: grants, reservations, consumption, releases, conflicts and
-- every admin control (toggle/reset-all/per-person). No raw device/phone.
CREATE TABLE IF NOT EXISTS offer_audit (
  id TEXT PRIMARY KEY,
  event TEXT NOT NULL,
  offer_kind TEXT NOT NULL DEFAULT '',
  account_role TEXT NOT NULL DEFAULT '',
  account_id TEXT NOT NULL DEFAULT '',
  identity_id TEXT NOT NULL DEFAULT '',
  trip_id TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL DEFAULT 'system',
  reason TEXT NOT NULL DEFAULT '',
  details TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS notifications_log (
  id TEXT PRIMARY KEY,
  subject_role TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  trip_id TEXT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'stub',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Fake-GPS / security alerts for admin review (never auto-ban).
CREATE TABLE IF NOT EXISTS security_alerts (
  id TEXT PRIMARY KEY,
  driver_id TEXT NOT NULL,
  driver_name TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  detail_ar TEXT NOT NULL DEFAULT '',
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_security_alerts_driver
  ON security_alerts(driver_id, kind, created_at);

-- Private admin notifications (Saleh): the OWNER sends one to ONE helper
-- account individually; nobody may send one to the owner (enforced in
-- src/server.js). recipient/sender are admin_accounts ids ('admin' =
-- bootstrap owner token identity for the sender only).
CREATE TABLE IF NOT EXISTS admin_notifications (
  id TEXT PRIMARY KEY,
  recipient_admin_id TEXT NOT NULL,
  sender_admin_id TEXT NOT NULL,
  sender_name TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  read_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_admin_notifications_recipient
  ON admin_notifications(recipient_admin_id, created_at);

-- Admin <-> owner messages (Saleh): helpers reach the owner ONLY through
-- complaints/contact messages; the owner replies to that helper. This is
-- deliberately separate from admin_notifications: a complaint/contact
-- message to the owner is allowed, a notification to the owner is not.
CREATE TABLE IF NOT EXISTS admin_messages (
  id TEXT PRIMARY KEY,
  from_admin_id TEXT NOT NULL,
  to_admin_id TEXT NOT NULL,
  from_name TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'contact'
    CHECK (kind IN ('complaint','contact','reply')),
  subject TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  parent_id TEXT,
  read_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_admin_messages_to
  ON admin_messages(to_admin_id, created_at);
CREATE INDEX IF NOT EXISTS idx_admin_messages_from
  ON admin_messages(from_admin_id, created_at);

-- Admin bell event feed (Saleh): EVERY operational event lands here with
-- an Arabic who-did-what description + the exact admin page/item to open
-- on tap (target_page/target_kind/target_id). Owner + helpers all read
-- the same feed; read state is PER admin account (admin_event_reads),
-- so one helper reading never clears the owner's badge. dedupe_key
-- makes re-emitted transitions (trip.updated storms, backfill on every
-- boot) land exactly once.
CREATE TABLE IF NOT EXISTS admin_events (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title_ar TEXT NOT NULL,
  body_ar TEXT NOT NULL DEFAULT '',
  actor_role TEXT NOT NULL DEFAULT '',
  actor_id TEXT,
  actor_name TEXT NOT NULL DEFAULT '',
  target_page TEXT NOT NULL DEFAULT 'myNotifications',
  target_kind TEXT NOT NULL DEFAULT '',
  target_id TEXT,
  meta_json TEXT NOT NULL DEFAULT '{}',
  dedupe_key TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_admin_events_created
  ON admin_events(created_at DESC);
CREATE TABLE IF NOT EXISTS admin_event_reads (
  event_id TEXT NOT NULL REFERENCES admin_events(id),
  admin_id TEXT NOT NULL,
  read_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (event_id, admin_id)
);
CREATE INDEX IF NOT EXISTS idx_admin_event_reads_admin
  ON admin_event_reads(admin_id);
`;

db.exec(SCHEMA);

// ---------- idempotent schema migrations (existing DBs, e.g. on the phone) ----------
// Safe to run on every boot: each step checks before it changes anything.
function tableColumns(table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
}
function addColumnIfMissing(table, column, ddl) {
  if (!tableColumns(table).includes(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    console.log(`[migrate] added column ${table}.${column}`);
  }
}
addColumnIfMissing('drivers', 'tier', "TEXT NOT NULL DEFAULT 'unverified'");
addColumnIfMissing('drivers', 'status', "TEXT NOT NULL DEFAULT 'approved'");
addColumnIfMissing('drivers', 'reject_reason', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('drivers', 'documents_meta', "TEXT NOT NULL DEFAULT '{}'");
addColumnIfMissing('drivers', 'location_updated_at', 'TEXT');
// SQLite forbids non-constant defaults in ADD COLUMN: add plain, then backfill.
addColumnIfMissing('drivers', 'updated_at', 'TEXT');
db.exec("UPDATE drivers SET updated_at = COALESCE(updated_at, created_at, datetime('now'))");
addColumnIfMissing('drivers', 'status_reason', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('drivers', 'held', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('riders', 'status', "TEXT NOT NULL DEFAULT 'active'");
addColumnIfMissing('riders', 'status_reason', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('riders', 'updated_at', 'TEXT');
db.exec("UPDATE riders SET status = COALESCE(NULLIF(status,''), 'active'), status_reason = COALESCE(status_reason, ''), updated_at = COALESCE(updated_at, created_at, datetime('now'))");
db.exec("UPDATE drivers SET status_reason = COALESCE(status_reason, ''), held = COALESCE(held, 0)");
addColumnIfMissing('places', 'category', "TEXT DEFAULT ''");
addColumnIfMissing('places', 'region_id', 'TEXT');
addColumnIfMissing('places', 'is_public', 'INTEGER DEFAULT 0');
db.exec("UPDATE places SET category = COALESCE(category, ''), is_public = COALESCE(is_public, 0)");
addColumnIfMissing('vehicle_types', 'active', 'INTEGER NOT NULL DEFAULT 1');
addColumnIfMissing('vehicle_types', 'pricing_mode', "TEXT NOT NULL DEFAULT 'meter'");
addColumnIfMissing('vehicle_types', 'conventional_min_egp', 'REAL');
addColumnIfMissing('vehicle_types', 'conventional_max_egp', 'REAL');
db.exec("UPDATE vehicle_types SET pricing_mode='meter' WHERE pricing_mode IS NULL OR pricing_mode NOT IN ('meter','conventional')");
addColumnIfMissing('trips', 'agreed_price', 'REAL');
addColumnIfMissing('trips', 'pricing_mode', "TEXT NOT NULL DEFAULT 'meter'");
// Pricing rules (Saleh 2026-12-13): shared split + shipping owner-quote.
addColumnIfMissing('trips', 'total_fare', 'REAL');
addColumnIfMissing('trips', 'passenger_count', 'INTEGER');
addColumnIfMissing('trips', 'cargo_type', "TEXT DEFAULT ''");
addColumnIfMissing('trips', 'quote_price', 'REAL');
addColumnIfMissing('trips', 'quote_status', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('trips', 'quote_driver_id', 'TEXT');
addColumnIfMissing('trips', 'quote_submitted_at', 'TEXT');
addColumnIfMissing('trips', 'quote_responded_at', 'TEXT');
db.exec("UPDATE trips SET cargo_type = COALESCE(cargo_type, ''), quote_status = COALESCE(quote_status, '')");
addColumnIfMissing('trips', 'offered_at', 'TEXT');
addColumnIfMissing('trips', 'offer_expires_at', 'TEXT');

// The drivers.status CHECK must allow the application lifecycle
// (pending/approved/rejected/suspended). SQLite cannot alter a CHECK in
// place, so rebuild once when the old constraint is found. Legacy 'active'
// captains are GRANDFATHERED to 'approved' — nobody already working is
// locked out by the new approval queue. Column intersection is copied.
{
  const driversSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='drivers'").get()?.sql || '';
  if (!driversSql.includes("'pending'")) {
    const oldCols = tableColumns('drivers');
    console.log('[migrate] rebuilding drivers table for application approval statuses (active -> approved)');
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      db.exec('BEGIN');
      db.exec(`CREATE TABLE drivers_new (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        phone TEXT,
        verified INTEGER NOT NULL DEFAULT 0,
        rating REAL NOT NULL DEFAULT 5.0,
        trips_count INTEGER NOT NULL DEFAULT 0,
        vehicle_type_key TEXT NOT NULL,
        vehicle_model TEXT DEFAULT '',
        plate TEXT DEFAULT '',
        region_id TEXT REFERENCES regions(id),
        lat REAL, lng REAL,
        online INTEGER NOT NULL DEFAULT 0,
        is_demo INTEGER NOT NULL DEFAULT 0,
        tier TEXT NOT NULL DEFAULT 'unverified' CHECK (tier IN ('verified','unverified')),
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','suspended')),
        reject_reason TEXT NOT NULL DEFAULT '',
        status_reason TEXT NOT NULL DEFAULT '',
        held INTEGER NOT NULL DEFAULT 0,
        documents_meta TEXT NOT NULL DEFAULT '{}',
        location_updated_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`);
      const newCols = tableColumns('drivers_new');
      const common = oldCols.filter((c) => newCols.includes(c));
      const selectCols = common.map((c) => c === 'status'
        ? "CASE WHEN status='active' THEN 'approved' ELSE status END"
        : c).join(', ');
      db.exec(`INSERT INTO drivers_new (${common.join(', ')}) SELECT ${selectCols} FROM drivers`);
      db.exec('DROP TABLE drivers');
      db.exec('ALTER TABLE drivers_new RENAME TO drivers');
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw e;
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
    const violations = db.prepare('PRAGMA foreign_key_check').all();
    if (violations.length) console.error('[migrate] foreign_key_check violations after drivers rebuild:', violations);
  }
}
db.exec("UPDATE drivers SET reject_reason = COALESCE(reject_reason, '')");
// Pending/rejected/suspended captains are never online.
db.exec("UPDATE drivers SET online=0 WHERE status IN ('pending','rejected','suspended')");

// The trips.status CHECK constraint must allow 'no_driver'. SQLite cannot
// alter a CHECK in place, so rebuild the table once when the old constraint
// is found. Column intersection is copied, so no data is lost.
{
  const tripsSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='trips'").get()?.sql || '';
  if (!tripsSql.includes("'no_driver'")) {
    const oldCols = tableColumns('trips');
    console.log('[migrate] rebuilding trips table to allow status=no_driver');
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      db.exec('BEGIN');
      db.exec(`CREATE TABLE trips_new (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('ride','shipping','order','shared')),
        rider_id TEXT REFERENCES riders(id),
        region_id TEXT REFERENCES regions(id),
        vehicle_type_key TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'requested'
          CHECK (status IN ('requested','offered','accepted','en_route','arrived','boarded','completed','cancelled','no_driver')),
        from_name TEXT DEFAULT '', from_lat REAL, from_lng REAL,
        to_name TEXT DEFAULT '', to_lat REAL, to_lng REAL,
        distance_km REAL, fare REAL,
        agreed_price REAL,
        pricing_mode TEXT NOT NULL DEFAULT 'meter',
        total_fare REAL,
        passenger_count INTEGER,
        weight_kg REAL,
        cargo_type TEXT DEFAULT '',
        cargo_description TEXT DEFAULT '',
        quote_price REAL,
        quote_status TEXT NOT NULL DEFAULT '',
        quote_driver_id TEXT,
        quote_submitted_at TEXT,
        quote_responded_at TEXT,
        driver_id TEXT REFERENCES drivers(id),
        offered_driver_ids TEXT NOT NULL DEFAULT '[]',
        current_offer_driver_id TEXT REFERENCES drivers(id),
        offer_status TEXT DEFAULT '',
        offered_at TEXT,
        offer_expires_at TEXT,
        voice_request INTEGER NOT NULL DEFAULT 0,
        cancelled_by TEXT DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`);
      const newCols = tableColumns('trips_new');
      const common = oldCols.filter((c) => newCols.includes(c)).join(', ');
      db.exec(`INSERT INTO trips_new (${common}) SELECT ${common} FROM trips`);
      db.exec('DROP TABLE trips');
      db.exec('ALTER TABLE trips_new RENAME TO trips');
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw e;
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
    const violations = db.prepare('PRAGMA foreign_key_check').all();
    if (violations.length) console.error('[migrate] foreign_key_check violations after trips rebuild:', violations);
  }
}

// One real driver per (phone, vehicle type): duplicate registration is a
// re-login, never a second row. Partial index so legacy phone-less rows and
// any pre-existing duplicates cannot break boot.
try {
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_drivers_phone_vehicle
           ON drivers(phone, vehicle_type_key) WHERE phone IS NOT NULL AND is_demo = 0`);
} catch (e) {
  console.error('[migrate] could not create unique phone+vehicle index (existing duplicates?):', e.message);
}

// feed_posts.kind must allow lost_item/announcement (the admin handler
// accepts them; the old CHECK made those posts a 500). Rebuild once.
{
  const feedSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='feed_posts'").get()?.sql || '';
  if (feedSql && !feedSql.includes("'lost_item'")) {
    const oldCols = tableColumns('feed_posts');
    console.log('[migrate] rebuilding feed_posts to allow lost_item/announcement');
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      db.exec('BEGIN');
      db.exec(`CREATE TABLE feed_posts_new (
        id TEXT PRIMARY KEY,
        author_role TEXT NOT NULL DEFAULT 'admin',
        author_id TEXT,
        author_name TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL CHECK (kind IN ('found_item','lost_item','news','announcement')),
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        photo_meta TEXT DEFAULT '',
        likes_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`);
      const newCols = tableColumns('feed_posts_new');
      const common = oldCols.filter((c) => newCols.includes(c)).join(', ');
      db.exec(`INSERT INTO feed_posts_new (${common}) SELECT ${common} FROM feed_posts`);
      db.exec('DROP TABLE feed_posts');
      db.exec('ALTER TABLE feed_posts_new RENAME TO feed_posts');
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw e;
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
  }
}

// ---------- captain complaints + lost&found feed (existing DBs) ----------
// Complaints gain a source (rider|captain) so the admin can tell a captain
// complaint from a rider one; feed posts gain an author so an approved
// captain can publish lost&found (found/forgotten items) next to admin
// posts. Legacy complaints are rider complaints: backfill source_* from
// rider_id/rider_phone. The complaints.type CHECK must also allow
// 'rider_behavior' (a captain complaining about a rider) — rebuild once,
// column intersection copied, no data lost.
addColumnIfMissing('complaints', 'source_role', "TEXT NOT NULL DEFAULT 'rider'");
addColumnIfMissing('complaints', 'source_id', 'TEXT');
addColumnIfMissing('complaints', 'source_name', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('complaints', 'source_phone', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('complaints', 'driver_id', 'TEXT');
addColumnIfMissing('complaints', 'trip_id', 'TEXT');
addColumnIfMissing('feed_posts', 'author_id', 'TEXT');
addColumnIfMissing('feed_posts', 'author_name', "TEXT NOT NULL DEFAULT ''");
db.exec(`UPDATE complaints SET source_role='rider' WHERE source_role IS NULL OR source_role NOT IN ('rider','captain');
         UPDATE complaints SET source_id=rider_id WHERE source_role='rider' AND source_id IS NULL;
         UPDATE complaints SET source_phone=rider_phone WHERE source_phone IS NULL OR source_phone='';
         UPDATE feed_posts SET author_role='admin' WHERE author_role IS NULL OR author_role='';
         UPDATE feed_posts SET author_name=COALESCE(author_name,'')`);
{
  const complaintsSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='complaints'").get()?.sql || '';
  if (complaintsSql && !complaintsSql.includes("'rider_behavior'")) {
    const oldCols = tableColumns('complaints');
    console.log('[migrate] rebuilding complaints to allow type=rider_behavior + source_role');
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      db.exec('BEGIN');
      db.exec(`CREATE TABLE complaints_new (
        id TEXT PRIMARY KEY,
        rider_id TEXT,
        rider_phone TEXT NOT NULL,
        source_role TEXT NOT NULL DEFAULT 'rider' CHECK (source_role IN ('rider','captain')),
        source_id TEXT,
        source_name TEXT NOT NULL DEFAULT '',
        source_phone TEXT NOT NULL DEFAULT '',
        driver_id TEXT,
        trip_id TEXT,
        type TEXT NOT NULL CHECK (type IN ('lost_item','driver_behavior','rider_behavior','app_problem','other')),
        description TEXT NOT NULL,
        confirmation_number TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'received',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`);
      const newCols = tableColumns('complaints_new');
      const common = oldCols.filter((c) => newCols.includes(c)).join(', ');
      db.exec(`INSERT INTO complaints_new (${common}) SELECT ${common} FROM complaints`);
      db.exec('DROP TABLE complaints');
      db.exec('ALTER TABLE complaints_new RENAME TO complaints');
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw e;
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
  }
}

// ---------- captain work-mode migration (idempotent, existing DBs) ----------
// Runs after every table rebuild above (a rebuild would drop a column added
// before it). Existing captains get the default mode for their vehicle, so
// nobody who was working stops receiving his usual work on upgrade:
// tuk-tuk/motorcycle/private-car -> passengers, tricycle/quarter-truck ->
// shipping, microbus -> microbus_trips. A VALID mode the captain chose
// himself (e.g. a motorcycle in 'orders', a tricycle in 'orders') is never
// overwritten; only missing/unknown/incompatible values are corrected.
addColumnIfMissing('drivers', 'work_mode', "TEXT NOT NULL DEFAULT 'passengers'");
db.exec(`UPDATE drivers SET work_mode = CASE vehicle_type_key
    WHEN 'microbus' THEN 'microbus_trips'
    WHEN 'tricycle' THEN 'shipping'
    WHEN 'quarter-truck' THEN 'shipping'
    ELSE 'passengers' END
  WHERE work_mode IS NULL
     OR work_mode NOT IN ('passengers','orders','shipping','microbus_trips')
     OR (work_mode = 'passengers' AND vehicle_type_key NOT IN ('tuk-tuk','motorcycle','private-car'))
     OR (work_mode = 'orders' AND vehicle_type_key NOT IN ('motorcycle','tricycle'))
     OR (work_mode = 'shipping' AND vehicle_type_key NOT IN ('tricycle','quarter-truck'))
     OR (work_mode = 'microbus_trips' AND vehicle_type_key <> 'microbus')`);

// ---------- real-accounts migrations (idempotent, existing DBs) ----------
addColumnIfMissing('drivers', 'password_hash', 'TEXT');
addColumnIfMissing('drivers', 'password_updated_at', 'TEXT');
addColumnIfMissing('drivers', 'phone_verified', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('drivers', 'rating_count', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('drivers', 'last_login_at', 'TEXT');
addColumnIfMissing('riders', 'password_hash', 'TEXT');
addColumnIfMissing('riders', 'password_updated_at', 'TEXT');
addColumnIfMissing('riders', 'last_login_at', 'TEXT');
addColumnIfMissing('auth_tokens', 'kind', "TEXT NOT NULL DEFAULT 'access'");
addColumnIfMissing('auth_tokens', 'session_id', 'TEXT');
addColumnIfMissing('auth_tokens', 'family_id', 'TEXT');
addColumnIfMissing('auth_tokens', 'expires_at', 'TEXT');
addColumnIfMissing('auth_tokens', 'revoked_at', 'TEXT');
addColumnIfMissing('auth_tokens', 'last_seen_at', 'TEXT');
addColumnIfMissing('auth_tokens', 'device_label', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('auth_tokens', 'hashed', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('otp_codes', 'salt', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('otp_codes', 'attempts', 'INTEGER NOT NULL DEFAULT 0');
db.exec(`CREATE INDEX IF NOT EXISTS idx_auth_tokens_subject ON auth_tokens(role, subject_id, kind);
         CREATE INDEX IF NOT EXISTS idx_auth_tokens_session ON auth_tokens(session_id);
         CREATE INDEX IF NOT EXISTS idx_auth_tokens_family ON auth_tokens(family_id);
         CREATE INDEX IF NOT EXISTS idx_auth_audit_created ON auth_audit(created_at);
         CREATE INDEX IF NOT EXISTS idx_trip_ratings_driver ON trip_ratings(driver_id);`);
// Legacy plaintext tokens -> SHA-256 hashes in place. The presented token
// keeps working (lookup hashes it first), but the DB no longer contains a
// usable secret. Legacy sessions get a 30-day grace expiry from migration
// so nobody is logged out by the upgrade itself; refresh is available
// after the next password login / re-register.
{
  const legacy = db.prepare('SELECT token, role, subject_id FROM auth_tokens WHERE COALESCE(hashed,0)=0').all();
  if (legacy.length) {
    const grace = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
    const upd = db.prepare(`UPDATE auth_tokens SET token=?, hashed=1, kind='access',
      session_id=COALESCE(session_id, ?), family_id=COALESCE(family_id, ?),
      expires_at=COALESCE(expires_at, ?) WHERE token=?`);
    for (const t of legacy) {
      const hash = createHash('sha256').update(t.token).digest('hex');
      const sid = randomUUID();
      try { upd.run(hash, sid, sid, grace, t.token); }
      catch { db.prepare('DELETE FROM auth_tokens WHERE token=?').run(t.token); }
    }
    console.log(`[migrate] hashed ${legacy.length} legacy plaintext auth token(s); 30-day grace expiry applied`);
  }
}

// ---------- suggestions 11/12/14/15 migrations (idempotent) ----------
// Tables live here (CREATE IF NOT EXISTS) so fresh and existing phone DBs
// both get them on boot, after every table rebuild above.
db.exec(`
CREATE TABLE IF NOT EXISTS coupons (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  title_ar TEXT NOT NULL DEFAULT '',
  description_ar TEXT NOT NULL DEFAULT '',
  discount_type TEXT NOT NULL DEFAULT 'percent' CHECK (discount_type IN ('percent','fixed')),
  discount_value REAL NOT NULL,
  max_discount_egp REAL,
  min_fare_egp REAL,
  starts_at TEXT,
  ends_at TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  usage_limit_total INTEGER,
  usage_limit_per_rider INTEGER NOT NULL DEFAULT 1,
  first_ride_only INTEGER NOT NULL DEFAULT 0,
  kinds TEXT NOT NULL DEFAULT '["ride","order"]',
  vehicle_type_keys TEXT NOT NULL DEFAULT '[]',
  region_id TEXT REFERENCES regions(id),
  source TEXT NOT NULL DEFAULT 'admin',
  deleted_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS coupon_redemptions (
  id TEXT PRIMARY KEY,
  coupon_id TEXT NOT NULL REFERENCES coupons(id),
  code TEXT NOT NULL,
  rider_id TEXT NOT NULL,
  trip_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved','redeemed','released')),
  discount_type TEXT NOT NULL,
  discount_value REAL NOT NULL,
  max_discount_egp REAL,
  min_fare_egp REAL,
  fare_egp REAL,
  discount_egp REAL,
  payable_egp REAL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  redeemed_at TEXT,
  released_at TEXT,
  release_reason TEXT NOT NULL DEFAULT '',
  UNIQUE(trip_id)
);
CREATE TABLE IF NOT EXISTS user_blocks (
  id TEXT PRIMARY KEY,
  blocker_role TEXT NOT NULL CHECK (blocker_role IN ('rider','driver')),
  blocker_id TEXT NOT NULL,
  blocked_role TEXT NOT NULL CHECK (blocked_role IN ('rider','driver')),
  blocked_id TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(blocker_role, blocker_id, blocked_role, blocked_id)
);
CREATE TABLE IF NOT EXISTS peak_patterns (
  id TEXT PRIMARY KEY,
  name_ar TEXT NOT NULL,
  message_ar TEXT NOT NULL DEFAULT '',
  region_id TEXT REFERENCES regions(id),
  kind TEXT CHECK (kind IS NULL OR kind IN ('ride','shipping','order','shared')),
  vehicle_type_key TEXT,
  days_of_week TEXT NOT NULL DEFAULT '[0,1,2,3,4,5,6]',
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  lead_minutes INTEGER NOT NULL DEFAULT 45,
  level TEXT NOT NULL DEFAULT 'high' CHECK (level IN ('info','high')),
  is_active INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL DEFAULT 'admin',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);`);
addColumnIfMissing('trips', 'coupon_id', 'TEXT');
addColumnIfMissing('trips', 'coupon_code', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('trips', 'coupon_status', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('trips', 'discount_egp', 'REAL');
addColumnIfMissing('trips', 'payable_egp', 'REAL');
db.exec(`CREATE INDEX IF NOT EXISTS idx_coupon_redemptions_coupon ON coupon_redemptions(coupon_id, status);
         CREATE INDEX IF NOT EXISTS idx_coupon_redemptions_rider ON coupon_redemptions(rider_id, status);
         CREATE INDEX IF NOT EXISTS idx_user_blocks_pair ON user_blocks(blocker_role, blocker_id, blocked_role, blocked_id);
         CREATE INDEX IF NOT EXISTS idx_user_blocks_blocked ON user_blocks(blocked_role, blocked_id);
         CREATE INDEX IF NOT EXISTS idx_trips_created ON trips(created_at);
         CREATE INDEX IF NOT EXISTS idx_trips_region_kind_created ON trips(region_id, kind, created_at);`);
// ---------- suggestions migrations (Saleh, idempotent, existing DBs) ----------
// Scheduled trips, captain-cancel re-dispatch, subscription expiry, chat
// receipts. New tables (sos_alerts, trip_captain_cancels) come from SCHEMA
// above (CREATE TABLE IF NOT EXISTS runs on every boot).
addColumnIfMissing('trips', 'scheduled_at', 'TEXT');
addColumnIfMissing('trips', 'dispatched_at', 'TEXT');
addColumnIfMissing('trips', 'captain_cancel_count', 'INTEGER NOT NULL DEFAULT 0');
db.exec("UPDATE trips SET captain_cancel_count = COALESCE(captain_cancel_count, 0)");
addColumnIfMissing('drivers', 'subscription_started_at', 'TEXT');
addColumnIfMissing('drivers', 'subscription_expires_at', 'TEXT');
addColumnIfMissing('drivers', 'subscription_amount_egp', 'REAL');
addColumnIfMissing('trip_messages', 'delivered_at', 'TEXT');
addColumnIfMissing('trip_messages', 'read_at', 'TEXT');
addColumnIfMissing('trip_messages', 'receipt_by_role', "TEXT DEFAULT ''");
addColumnIfMissing('trip_messages', 'receipt_by_id', "TEXT DEFAULT ''");
db.exec(`CREATE INDEX IF NOT EXISTS idx_trips_scheduled ON trips(status, scheduled_at);
         CREATE INDEX IF NOT EXISTS idx_sos_status ON sos_alerts(status, created_at);
         CREATE INDEX IF NOT EXISTS idx_captain_cancels_trip ON trip_captain_cancels(trip_id);
         CREATE INDEX IF NOT EXISTS idx_trip_messages_trip ON trip_messages(trip_id, created_at);`);

// ---------- captain complaint about a rider (idempotent, existing DBs) ----------
// Runs after the complaints rebuild above (a rebuild would drop columns
// added before it). New tables (captain_rider_blocks, rider_phone_bans)
// come from SCHEMA above. Legacy captain complaints that already carry a
// trip_id get their target rider backfilled from that trip, so the admin
// queue can act on them too.
addColumnIfMissing('complaints', 'target_rider_id', 'TEXT');
addColumnIfMissing('complaints', 'target_rider_name', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('complaints', 'target_rider_phone', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('complaints', 'resolution_action', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('complaints', 'resolution_reason', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('complaints', 'reviewed_by', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('complaints', 'reviewed_at', 'TEXT');
addColumnIfMissing('complaints', 'admin_reply', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('complaints', 'admin_reply_at', 'TEXT');
addColumnIfMissing('complaints', 'admin_reply_by', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('complaints', 'admin_reply_by_name', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('complaints', 'updated_at', 'TEXT');
db.exec(`UPDATE complaints SET status='received'
           WHERE status IS NULL OR status NOT IN ('received','in_progress','resolved','dismissed');
         UPDATE complaints SET
           target_rider_id = (SELECT t.rider_id FROM trips t WHERE t.id = complaints.trip_id),
           target_rider_name = COALESCE((SELECT r.name FROM trips t
             JOIN riders r ON r.id = t.rider_id WHERE t.id = complaints.trip_id), ''),
           target_rider_phone = COALESCE((SELECT r.phone FROM trips t
             JOIN riders r ON r.id = t.rider_id WHERE t.id = complaints.trip_id), '')
           WHERE source_role='captain' AND target_rider_id IS NULL
             AND trip_id IS NOT NULL
             AND EXISTS (SELECT 1 FROM trips t WHERE t.id = complaints.trip_id
                           AND t.rider_id IS NOT NULL);
         CREATE INDEX IF NOT EXISTS idx_complaints_queue
           ON complaints(source_role, status, created_at);
         CREATE INDEX IF NOT EXISTS idx_complaints_target_rider
           ON complaints(target_rider_id);
         CREATE INDEX IF NOT EXISTS idx_captain_rider_blocks_rider
           ON captain_rider_blocks(rider_id);`);

// ---------- offers migrations (idempotent, existing DBs) ----------
addColumnIfMissing('drivers', 'subscription_plan', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('drivers', 'device_hash', 'TEXT');
addColumnIfMissing('drivers', 'offer_conflict_identity_id', 'TEXT');
addColumnIfMissing('riders', 'device_hash', 'TEXT');
addColumnIfMissing('riders', 'offer_conflict_identity_id', 'TEXT');
addColumnIfMissing('riders', 'free_trip_period_started_at', 'TEXT');
addColumnIfMissing('riders', 'free_trip_period_ends_at', 'TEXT');
addColumnIfMissing('riders', 'free_trips_total', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('riders', 'free_trips_used', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('riders', 'photo', 'TEXT'); // rider profile photo (data URL/https), shown to his captain
addColumnIfMissing('trips', 'original_fare_egp', 'REAL');
addColumnIfMissing('trips', 'discount_egp', 'REAL'); // shared with coupons; NULL = pending fare
addColumnIfMissing('trips', 'free_trip', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('trips', 'free_trip_status', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('trips', 'free_trip_period_started_at', 'TEXT');
db.exec(`UPDATE drivers SET subscription_plan = COALESCE(subscription_plan, '');
         UPDATE riders SET free_trips_total = COALESCE(free_trips_total, 0),
           free_trips_used = COALESCE(free_trips_used, 0);
         UPDATE trips SET free_trip = COALESCE(free_trip, 0),
           free_trip_status = COALESCE(free_trip_status, '');
         INSERT OR IGNORE INTO offer_controls (offer_kind, enabled)
           VALUES ('captain_free_month', 1), ('rider_free_trips', 1);
         CREATE INDEX IF NOT EXISTS idx_offer_identities_account
           ON offer_identities(offer_kind, account_id);
         CREATE INDEX IF NOT EXISTS idx_offer_keys_lookup
           ON offer_identity_keys(offer_kind, key_type, key_hash);
         CREATE INDEX IF NOT EXISTS idx_offer_audit_created
           ON offer_audit(created_at);
         CREATE INDEX IF NOT EXISTS idx_offer_audit_account
           ON offer_audit(account_role, account_id, created_at);
         CREATE INDEX IF NOT EXISTS idx_trips_free_reserved
           ON trips(rider_id, free_trip_status);`);

// ---------- scheduled-cancellation penalties (Saleh, idempotent) ----------
// Cancel a scheduled booking >1h after booking => 25% of the fare,
// added to the rider's next trip; that captain collects cash, confirms,
// and the amount credits his monthly subscription (src/penalties.js).
db.exec(`
CREATE TABLE IF NOT EXISTS rider_penalties (
  id TEXT PRIMARY KEY,
  rider_id TEXT NOT NULL,
  source_trip_id TEXT NOT NULL UNIQUE,
  attached_trip_id TEXT,
  fare_egp REAL NOT NULL,
  amount_egp REAL NOT NULL,
  scheduled_at TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','attached','collected','waived')),
  collected_by_driver_id TEXT,
  collected_at TEXT,
  subscription_credit_egp REAL,
  waived_by TEXT NOT NULL DEFAULT '',
  waive_reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_penalties_rider
  ON rider_penalties(rider_id, status);
CREATE INDEX IF NOT EXISTS idx_penalties_attached
  ON rider_penalties(attached_trip_id, status);`);
addColumnIfMissing('trips', 'penalty_egp', 'REAL NOT NULL DEFAULT 0');
addColumnIfMissing('trips', 'accepted_at', 'TEXT');
addColumnIfMissing('rider_penalties', 'kind',
  "TEXT NOT NULL DEFAULT 'scheduled_cancel'");
addColumnIfMissing('drivers', 'subscription_credit_egp',
  'REAL NOT NULL DEFAULT 0');
db.exec(`UPDATE trips SET penalty_egp = COALESCE(penalty_egp, 0);
         UPDATE drivers SET subscription_credit_egp =
           COALESCE(subscription_credit_egp, 0);`);

// ---------- captain/rider sync state machine (Saleh) ----------
// Captain declares arrived/boarded/ended; the rider confirms
// «ركبت» / «نزلت ودفعت». sync_state: '' | awaiting_rider_boarded |
// in_progress | awaiting_rider_completion. Legacy boarded rows keep
// '' and are treated as already-started, never stuck awaiting.
addColumnIfMissing('trips', 'sync_state', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('trips', 'sync_awaiting_since', 'TEXT');
addColumnIfMissing('trips', 'sync_alerted_at', 'TEXT');
addColumnIfMissing('trips', 'rider_boarded_at', 'TEXT');
addColumnIfMissing('trips', 'captain_ended_at', 'TEXT');
addColumnIfMissing('trips', 'rider_completed_at', 'TEXT');
addColumnIfMissing('trip_confirmations', 'answer_by_role',
  "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('trip_confirmations', 'answer_by_id', 'TEXT');
// Arrived question (Saleh): captain «وصلت» asks the rider immediately;
// 15 s physically at pickup without pressing asks the same question
// automatically (arrived_via='proximity', admin-visible). The trip
// itself starts (trip_started_at, directions, fare meter) only after
// the rider presses «ركبت — ابدأ المشوار» AND the captain declares
// boarded, in either order.
addColumnIfMissing('trips', 'arrived_via', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('trips', 'arrived_question_at', 'TEXT');
addColumnIfMissing('trips', 'proximity_since', 'TEXT');
addColumnIfMissing('trips', 'trip_started_at', 'TEXT');
addColumnIfMissing('drivers', 'location_accuracy', 'REAL');

// ---------- real photos (Saleh): image bytes as DB BLOBs ----------
// Personal / vehicle / document / vehicle-change photos uploaded by the
// rider/captain himself (src/photos.js). Stored under a random UUID id —
// no filesystem path is ever derived from the original name, and the
// bytes are served only to an admin or the uploader, never publicly.
db.exec(`
CREATE TABLE IF NOT EXISTS photos (
  id TEXT PRIMARY KEY,
  owner_role TEXT NOT NULL CHECK (owner_role IN ('rider','driver')),
  owner_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'document'
    CHECK (kind IN ('personal','vehicle','document','vehicle_change')),
  category TEXT NOT NULL DEFAULT '',
  mime TEXT NOT NULL CHECK (mime IN ('image/jpeg','image/png','image/webp')),
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL DEFAULT '',
  original_name TEXT NOT NULL DEFAULT '',
  data BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_photos_owner
  ON photos(owner_role, owner_id, created_at);`);

export function row(sql, ...params) { return db.prepare(sql).get(...params); }
export function all(sql, ...params) { return db.prepare(sql).all(...params); }
export function run(sql, ...params) { return db.prepare(sql).run(...params); }
export function nowIso() { return new Date().toISOString(); }

