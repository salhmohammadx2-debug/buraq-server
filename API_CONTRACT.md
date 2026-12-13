# Buraq API Contract — v1 (pilot)

Base URL: one configurable address, e.g. `http://localhost:3000` on the pilot PC.
It is the ONLY address the apps talk to. Moving the server (PC → free cloud → VPS)
means changing this one address — no app rebuild.

- All requests/responses are JSON. Errors: `{ "error": "<code>" }` with an HTTP status.
- Auth: `Authorization: Bearer <token>`. Tokens are issued by `/auth/register` and
  `/auth/otp/verify`. Admin endpoints ALWAYS need an admin token. While
  `REQUIRE_AUTH=false` (local pilot default), non-admin requests without a token
  are allowed and logged as demo identity. TODO before public launch: require
  auth everywhere, short-lived signed tokens, rate limits.
- Privacy rule (enforced server-side): driver phone numbers are NEVER returned
  to riders. Chat is in-app only. No WhatsApp with drivers.
- Money rule: cash only. There is no wallet and no electronic payment endpoint.
- Fares: `fare_source: "placeholder"` until the admin app sets real numbers.
  The meter is a floor: `fare = flag_fall + per_km × distance_km`.
- Dispatch rule: sequential, nearest driver first, one driver at a time, never broadcast.
- A trip ends only by rider cancel or completion. Closing the app never ends it
  (the app restores its local state; the server keeps the trip row).

## Conventions

| Field | Meaning |
|---|---|
| `id` | UUID string |
| `region_id` | `gov:<slug>` for governorates, `markaz:<gov>:<n>` for markazes |
| `kind` (trips) | `ride` \| `shipping` \| `order` \| `shared` |
| `status` (trips) | `requested` → `offered` → `accepted` → `en_route` → `arrived` → `boarded` → `completed` \| `cancelled` |
| `section` (vehicle types) | `ride` \| `shipping` \| `shared` |
| Timestamps | ISO 8601 UTC |

## Health

### `GET /health`
→ `{ ok, version, service, regions, db, realtime }`

### `GET /version`
→ `{ version, api, pilot, note }`

## Regions (admin-managed; the app never hardcodes regions)

### `GET /api/v1/regions?kind=&parent_id=&active=1`
→ `{ regions: [Region] }` — `Region = { id, kind, parent_id, name_ar, lat, lng, is_active, is_pilot }`

### `GET /api/v1/regions/:id`
→ `{ region, markazes: [Region] }`

## Vehicle types & fares

### `GET /api/v1/vehicle-types?region_id=`
→ `{ region_id, vehicle_types: [VehicleType] }` — region rows override global defaults.
`VehicleType = { id, region_id, key, name_ar, section, flag_fall, per_km, fare_source, active }`

### `GET /api/v1/fares?region_id=&distance_km=`
→ `{ region_id, distance_km, fares: [VehicleType & { fare }] }` — `fare` is `null` when no distance is given.

## Drivers (demo until real drivers onboard)

### `GET /api/v1/drivers?region_id=&vehicle_type_key=&online=1`
→ `{ drivers: [DriverPublic] }` — `DriverPublic` has NO phone field, ever.

### `POST /api/v1/drivers` — admin only
Body: `{ name, phone?, verified?, rating?, vehicle_type_key, vehicle_model?, plate?, region_id?, lat?, lng?, online?, is_demo? }`
→ `201 { driver }`

### `PUT /api/v1/drivers/:id/location`
Body: `{ lat, lng, online? }` → `{ driver }` (also broadcast on WebSocket).

## Auth / registration (OTP STUBBED — no real SMS is sent)

### `POST /api/v1/auth/register`
Body: `{ name, phone }` → `201 { rider, token, otp_required: true, otp_stub: true, note }`
Creates the rider (phone unverified) and requests an OTP (stub).

### `POST /api/v1/auth/otp/request`
Body: `{ phone }` → `{ id, expires_at, sms_sent: false, stub: true, phone }`

### `POST /api/v1/auth/otp/verify`
Body: `{ phone, code }` → `{ verified, rider, token, dev_stub }` or `400 { ok:false, reason }`.
Dev only (`ALLOW_DEV_OTP=true`): accepts code `000000`. With a real provider
connected, this endpoint verifies the provider's code instead.

## Trips (lifecycle + sequential dispatch)

### `POST /api/v1/trips`
Body:
```
{ rider_id?, region_id?, kind, vehicle_type_key,
  from_name, from_lat, from_lng, to_name?, to_lat?, to_lng?,
  distance_km?, weight_kg?, cargo_description?, voice_request? }
```
- `kind=shipping`: fare is `null` (price by agreement).
- `voice_request=true`: the nearest driver auto-accepts at once; the driver
  determines the destination from the voice recording (see `set-destination`).
→ `201 { trip, offer: { offered, driver? | reason } }` — the trip is immediately
offered to the nearest online driver of that type in the region.

### `GET /api/v1/trips/:id`
→ `{ trip, driver, offered_driver, confirmations: [] }`

### `GET /api/v1/trips?rider_id=&driver_id=&status=`
→ `{ trips: [Trip] }` (history, latest 100).

### `POST /api/v1/trips/:id/offer/respond`
Body: `{ driver_id, decision: "accept" | "reject" }`
- `accept` → trip `accepted`, driver assigned.
- `reject` → the offer passes to the NEXT nearest driver automatically.
→ `{ trip, next_offer? }` or `409 { error: "no_pending_offer_for_driver" }`.

### `POST /api/v1/trips/:id/retry-offer`
Re-runs the sequential offer (e.g. when no driver was available).
→ `{ trip, offer }`

### `POST /api/v1/trips/:id/progress`
Body: `{ status: "en_route" | "arrived" | "boarded" | "completed" }`
→ `{ trip }` (each transition emits a WebSocket event + a stubbed push log entry).

### `POST /api/v1/trips/:id/cancel`
Only the rider cancels. Body: `{}` → `{ trip }` with `status: "cancelled"`, `cancelled_by: "rider"`.

### `POST /api/v1/trips/:id/set-destination`
Body: `{ to_name, to_lat, to_lng }` — used by the driver (voice requests) or admin.
→ `{ trip }`

### `POST /api/v1/trips/:id/confirmations`
Body: `{ kind: "loaded" | "delivered" | "boarded" | "completed", answer: "yes" | "no" }`
→ `201 { confirmation }`. Confirmations never auto-complete anything; a `no`
answer notifies the admin (stubbed push log).

### `GET /api/v1/trips/:id/messages` → `{ messages: [] }`
### `POST /api/v1/trips/:id/messages`
Body: `{ sender_role?, sender_id?, kind: "text" | "voice" | "photo", body?, media_meta? }`
→ `201 { message }`. Voice/photo send metadata only in v1 (no binary upload yet).

## Shared trips (demand/count — vehicles depart when full, no fixed schedule)

### `GET /api/v1/shared/vehicles?region_id=`
→ `{ region_id, vehicles: [{ driver, capacity, requested, seats_left, departs_when_full: true }] }`

### `POST /api/v1/shared/request`
Body: `{ rider_id?, region_id?, vehicle_type_key?, driver_id?, from_name, from_lat, from_lng }`
→ `201 { trip }` (a seat request; the server counts seats, not the driver).

## Places & favorites

### `GET /api/v1/places?owner_id=` → `{ places: [Place] }`
`Place = { id, owner_id, name_ar, lat, lng, is_favorite, sync_status }`

### `POST /api/v1/places`
Body: `{ owner_id, name_ar, lat, lng, is_favorite? }` → `201 { place }`

### `DELETE /api/v1/places/:id` → `{ deleted: true }`

### `POST /api/v1/places/:id/favorite`
Body: `{ is_favorite: true|false }` (the search-star toggle) → `{ place }`

## Complaints (private) & feed (likes only — NO comments)

### `POST /api/v1/complaints`
Body: `{ rider_id?, rider_phone, type: "lost_item" | "driver_behavior" | "app_problem" | "other", description }`
→ `201 { complaint, confirmation_number: "BRQ-######", note }`.
Complaints go to the admin ONLY and are NEVER published on the feed.

### `GET /api/v1/complaints` — admin only → `{ complaints: [] }`

### `GET /api/v1/feed/posts` → `{ posts: [Post] }`
`Post = { id, kind: "found_item" | "news", title, body, photo_meta, likes_count }`

### `POST /api/v1/feed/posts` — admin only
Body: `{ kind?, title, body, photo_meta? }` → `201 { post }`

### `POST /api/v1/feed/posts/:id/like`
Body: `{ liker_id }` → `{ liked: true|false, likes_count }` (toggle).

## Push tokens & notification log (STUBBED — FCM not connected)

### `POST /api/v1/push/tokens`
Body: `{ subject_role?, subject_id, token, platform? }` → `201 { stored: true, note }`

### `GET /api/v1/notifications?subject_id=` → `{ notifications: [] }`
Every notification the server WOULD send is recorded here (channel `stub`).

## Admin (remote config — the admin app controls the rider & captain apps)

All endpoints require an admin token.

### `GET /api/v1/admin/settings` → `{ settings: { key: value } }`
### `PUT /api/v1/admin/settings`
Body: `{ key: value, ... }` → `{ updated: [keys] }` (feature flags, texts, buttons).

### `GET`/`PUT` regions — see above; admin writes:
- `PUT /api/v1/admin/regions/:id` — Body `{ is_active?, is_pilot?, name_ar? }` → `{ region }`
- `POST /api/v1/admin/regions` — Body `{ id?, kind, parent_id?, name_ar, lat?, lng?, is_active?, is_pilot? }` → `201 { region }`

### Vehicle types — admin writes:
- `PUT /api/v1/admin/vehicle-types/:id` — Body `{ flag_fall?, per_km?, active? }` → `{ vehicle_type }` (sets `fare_source: "admin"`)
- `POST /api/v1/admin/vehicle-types` — Body `{ region_id?, key, name_ar, section, flag_fall, per_km, active? }` → `201 { vehicle_type }`
  (This is how new types like "تمناية" are added later, with their fares.)

## WebSocket — `GET /ws?role=&subject_id=` (upgrade)

Client → server messages:
- `{ type: "subscribe", trip_id }` — join a trip room; server replies with the current trip state.
- `{ type: "location", trip_id, driver_id?, lat, lng }` — driver live location.
- `{ type: "chat", trip_id, kind, body?, media_meta? }` — in-app chat message.

Server → client events:
- `{ type: "connected", role, version }`
- `{ type: "trip.updated", trip }` — any trip change.
- `{ type: "trip.offered", trip, driver, distance_km }`
- `{ type: "trip.location", trip_id, lat, lng, driver_id }`
- `{ type: "chat.message", trip_id, message }`
- `{ type: "trip.confirmation", trip_id, confirmation }`
- `{ type: "driver.location", driver }` (admin sockets)
- `{ type: "admin.settings_changed", keys }` (admin sockets)

## Supervisor (server control — separate process, port 3001)

`src/supervisor.js` is a tiny always-on process that manages the main server
as a child. It listens on `SUPERVISOR_PORT` (default `3001`), binds `0.0.0.0`,
and starts the server automatically on boot. **Every** supervisor endpoint
requires the admin token (`Authorization: Bearer <token>`, the same token as
the main server); missing/wrong token → `403 { error: "admin_only" }`.
There is no arbitrary command execution endpoint — only these fixed actions.

- `GET /supervisor/status` → `{ running, pid, uptime_sec, started_at,
  server_version, node_version, db_path, db_size_bytes, memory_mb,
  supervisor_version, server_port, supervisor_port, require_auth,
  allow_dev_otp, last_exit }` (`pid`/`started_at` are `null` when stopped)
- `POST /supervisor/start` → `{ running: true, pid }`
- `POST /supervisor/stop` → `{ running: false }` (graceful SIGTERM, then
  SIGKILL; an intentional stop never auto-restarts)
- `POST /supervisor/restart` → `{ running: true, pid }`
- `POST /supervisor/update` → fixed action only: `git pull --ff-only`, then
  `npm install` if `package.json`/`package-lock.json` changed, then restart.
  → `{ updated, pull_summary, restarted, ... }`; on git failure
  `{ updated: false, restarted: false, error: "git_pull_failed", pull_summary }`
  and the server is left running. Already current →
  `{ updated: false, already_up_to_date: true, restarted: false }`.
- `GET /supervisor/logs?lines=200` → `{ lines: [...] }` (tail of the server's
  captured stdout/stderr; also written to `logs/server.log`, rotated at ~1MB
  keeping one `server.log.old`)
- `POST /supervisor/backup` → `201 { name, size_bytes, created_at }`
  (consistent SQLite snapshot in `backups/buraq-<timestamp>.db`)
- `GET /supervisor/backups` → `{ backups: [{ name, size_bytes, created_at }] }`
- `GET /supervisor/backup/:name` → downloads the file. Names are strictly
  validated (`buraq-*.db` only); anything else → `400 invalid_backup_name`.
- `POST /supervisor/config` body `{ require_auth?, allow_dev_otp? }` (booleans
  only; any other key → `400 unknown_config_key`). Merges into
  `buraq.config.json` (as `requireAuth`/`allowDevOtp`, other keys preserved),
  restarts the server so the flags take effect →
  `{ config: { require_auth, allow_dev_otp }, require_auth, allow_dev_otp,
  restarted, running, pid }`

Unexpected server crash → auto-restart with backoff (2s initial, doubling,
max 5 rapid retries, then it stays down and `status` reports
`running: false` with `last_exit`).

## What is NOT real yet (honest stubs)

- **SMS/OTP**: `src/otp.js` logs only. No SMS is sent. Dev code `000000` works
  only with `ALLOW_DEV_OTP=true` (local pilot). A real provider is required
  before any real registration.
- **Push (FCM)**: `src/notify.js` logs only and records `notifications_log`.
- **Drivers**: seeded demo drivers only. Real driver onboarding comes with the
  captain app + verification flow.
- **Payments**: none. Cash only, by design.
- **Fares**: placeholders until the admin app sets them.
