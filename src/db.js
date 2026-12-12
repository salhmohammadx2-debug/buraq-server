// SQLite schema for the Buraq pilot backend (node:sqlite, zero-config).
// Every region-scoped table carries region_id so the admin app can open
// new governorates/markazes without code changes.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { config } from './config.js';

mkdirSync(dirname(config.dbPath), { recursive: true });

export const db = new DatabaseSync(config.dbPath);
db.exec('PRAGMA journal_mode = WAL;');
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
  is_demo INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS riders (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT NOT NULL UNIQUE,
  phone_verified INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS auth_tokens (
  token TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('rider','driver','admin')),
  subject_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS trips (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('ride','shipping','order','shared')),
  rider_id TEXT REFERENCES riders(id),
  region_id TEXT REFERENCES regions(id),
  vehicle_type_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested','offered','accepted','en_route','arrived','boarded','completed','cancelled')),
  from_name TEXT DEFAULT '', from_lat REAL, from_lng REAL,
  to_name TEXT DEFAULT '', to_lat REAL, to_lng REAL,
  distance_km REAL, fare REAL,
  weight_kg REAL,
  cargo_description TEXT DEFAULT '',
  driver_id TEXT REFERENCES drivers(id),
  offered_driver_ids TEXT NOT NULL DEFAULT '[]',
  current_offer_driver_id TEXT REFERENCES drivers(id),
  offer_status TEXT DEFAULT '',
  voice_request INTEGER NOT NULL DEFAULT 0,
  cancelled_by TEXT DEFAULT '',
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
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS places (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name_ar TEXT NOT NULL,
  lat REAL NOT NULL, lng REAL NOT NULL,
  is_favorite INTEGER NOT NULL DEFAULT 0,
  sync_status TEXT NOT NULL DEFAULT 'synced',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS complaints (
  id TEXT PRIMARY KEY,
  rider_id TEXT,
  rider_phone TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('lost_item','driver_behavior','app_problem','other')),
  description TEXT NOT NULL,
  confirmation_number TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'received',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS feed_posts (
  id TEXT PRIMARY KEY,
  author_role TEXT NOT NULL DEFAULT 'admin',
  kind TEXT NOT NULL CHECK (kind IN ('found_item','news')),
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
`;

db.exec(SCHEMA);

export function row(sql, ...params) { return db.prepare(sql).get(...params); }
export function all(sql, ...params) { return db.prepare(sql).all(...params); }
export function run(sql, ...params) { return db.prepare(sql).run(...params); }
export function nowIso() { return new Date().toISOString(); }
