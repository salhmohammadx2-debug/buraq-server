# Buraq API Contract — v1 (real drivers, no demo data)

Base URL: one configurable address, e.g. `http://localhost:3000` on the pilot PC.
It is the ONLY address the apps talk to. Moving the server (PC → free cloud → VPS)
means changing this one address — no app rebuild.

- All requests/responses are JSON. Errors: `{ "error": "<code>" }` with an HTTP status.
- Auth (real accounts): `Authorization: Bearer <token>`. Passwords are
  scrypt-hashed server-side; session tokens are random, stored only as
  SHA-256 hashes, expire, rotate via refresh token, and are revoked on
  logout. `REQUIRE_AUTH=true` and `ALLOW_DEV_OTP=false` are the DEFAULTS
  now — relaxing either is an explicit local-pilot choice. Everything
  requires a valid token EXCEPT public bootstrap reads (`GET /health`,
  `/version`, regions/vehicle-types/fares/drivers/driver-ratings/
  availability/places-public/feed/shared-vehicles/travel-offices/
  ticket-prices/app-config) and `POST /drivers/register`, `/auth/register`,
  `/auth/login`, `/auth/admin/login`, `/auth/refresh`, `/auth/otp/*`,
  `/auth/password/reset/*`. WebSocket sockets must present
  `?role=&subject_id=&token=` matching the session. Auth failures are
  `401 {"error":"unauthorized"}`; brute-force lockout is `429
  {"error":"too_many_attempts","retry_after_seconds":N}` (persisted).
  OTP is still an honest stub: no SMS provider is connected, so with dev
  OTP off, OTP request fails `503 otp_provider_not_connected` — never a
  fake sent code. See "Real accounts" below.
- Privacy rule (enforced server-side): driver phone numbers are NEVER returned
  to riders. Chat is in-app only. No WhatsApp with drivers.
- Money rule: cash only. There is no wallet and no electronic payment endpoint.
- Fares: `fare_source: "placeholder"` until the admin app sets real numbers.
  Per vehicle type (region row overrides global) the admin picks
  `pricing_mode`: `"meter"` (default; the meter is a floor:
  `fare = flag_fall + per_km × distance_km`, higher by agreement allowed,
  below the floor rejected) or `"conventional"` (عرفي: no per-km floor;
  the agreed price must lie inside `conventional_min_egp`/
  `conventional_max_egp` for whichever bounds are set).
- Saleh's pricing rules (2026-12-13) override the above per section:
  **shared** microbus only — the vehicle TOTAL is split among the
  passengers (`total`/`per_passenger`/`passenger_count`, updating as seats
  fill; `trip.fare` is one passenger's share, never the whole total once
  others are seated); **shipping** tricycle/quarter-truck — the vehicle
  owner quotes on cargo type/weight/distance and the customer accepts or
  rejects (`pricing_mode: "owner_quote"`, no fixed meter final price);
  **orders** — 20 EGP up to 1500 m, +10 EGP per extra km
  (`20 + max(0, meters-1500) × 0.01`, nearest pound; 1500 m = 20,
  2500 m = 30, 3000 m = 35, 3500 m = 40), admin-tunable in app-config
  `pricing.orders` (`base_egp`/`included_distance_m`/`extra_per_km_egp`).
- Dispatch rule: sequential, nearest driver first, one driver at a time, never
  broadcast. Only REAL registered drivers who are approved by the admin,
  online, and have a fresh GPS fix (≤5 min) are ever offered work or counted
  in availability. Each offer expires after the admin-set
  `captain.offer_timeout_seconds` in app-config (default 30s; the
  `OFFER_TIMEOUT_MS` env applies until the admin sets it) and passes to the
  next driver; when nobody remains the trip is `no_driver`. With
  `captain.verified_only_dispatch` on, only badge-verified captains are
  offered work or counted in availability. Captain maintenance stops all
  offers; rider maintenance blocks trip creation (see App-config).
- Captain work modes: a captain takes ONE kind of work at a time —
  `passengers` (tuk-tuk/motorcycle/private-car, kind `ride`), `orders`
  (motorcycle/tricycle, kind `order`), `shipping`
  (tricycle/quarter-truck, kind `shipping`), `microbus_trips` (microbus,
  kind `shared`). The mode is persisted on his account
  (`drivers.work_mode`), defaults by vehicle (ride types → `passengers`,
  tricycle/quarter-truck → `shipping`, microbus → `microbus_trips`), and
  dispatch offers + availability count ONLY captains whose mode matches
  the trip kind AND whose vehicle fits that mode. The mode cannot change
  mid-trip (pending offer / accepted trip / reserved shared seats →
  `409 work_mode_locked_active_trip`; re-sending the current mode is a
  no-op success). See Drivers → work mode.
- Vehicle types (6 seeded): tuk-tuk, motorcycle, private-car (ride);
  tricycle, quarter-truck (shipping); microbus (shared, capacity 14).
  The covered Toyota (`toyota`) is EXCLUDED by Saleh's order (2026-12-13)
  and is a retired key: never seeded, absent from vehicle-types/fares/
  availability/shared-vehicles/public drivers, and not selectable in
  registration, trip/shared creation, vehicle-change, or admin writes
  (new attempts → `400 bad_vehicle_type`; admin type create/update or
  approving a change into it → `409 vehicle_type_retired`). A boot
  migration on existing databases deactivates its fare rows, forces its
  captains offline (going online → `403 vehicle_type_retired`) and ends
  unaccepted toyota trips as `no_driver` with
  `offer_status: "vehicle_type_retired"` (retry-offer never re-dispatches
  them). Nothing is deleted: toyota driver/trip/fare records stay
  readable to admin, the captain himself (same-phone sign-in still
  works) and trip history (legacy capacity 11 and stored prices kept;
  accepted seats keep riding and re-split among those remaining), and a
  toyota captain can vehicle-change to an active type.
- No demo data: the seed creates only regions + vehicle types/fares. Drivers
  exist only by captain registration; feed posts only from the admin. A boot
  migration removes the old seeded demo drivers/feed posts from existing
  databases exactly once (exact-match, real records untouched).
- A trip ends only by rider cancel or completion. Closing the app never ends it
  (the app restores its local state; the server keeps the trip row).

## Conventions

| Field | Meaning |
|---|---|
| `id` | UUID string |
| `region_id` | `gov:<slug>` for governorates, `markaz:<gov>:<n>` for markazes |
| `kind` (trips) | `ride` \| `shipping` \| `order` \| `shared` |
| `status` (trips) | `requested` → `offered` → `accepted` → `en_route` → `arrived` → `boarded` → `completed` \| `cancelled` \| `no_driver` (nobody available/accepted; rider may `retry-offer`) |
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
→ `{ region_id, pricing, vehicle_types: [VehicleType] }` — region rows override global defaults.
`VehicleType = { id, region_id, key, name_ar, section, flag_fall, per_km,
pricing_mode: "meter"|"conventional"|"owner_quote" (tricycle/quarter-truck),
fare_rule: "meter_or_conventional"|"owner_quote"|"split_among_passengers",
capacity (14 microbus, else null; legacy toyota trips read back 11),
conventional_min_egp (null|number), conventional_max_egp (null|number),
fare_source, active }`. `pricing` is the app-config pricing section below.

### `GET /api/v1/fares?region_id=&distance_km=&agreed_price=&passenger_count=`
→ `{ region_id, distance_km, fares: [VehicleType & { fare, pricing_mode, … }],
pricing, order_fare_egp, order_pricing }`.
Meter mode: `fare = flag_fall + per_km × distance_km` (`null` with no
distance). Conventional mode: `fare`/`quoted_price` is the `agreed_price`
query value clamped into the admin range for preview (`null` when no
`agreed_price` is passed), plus `requires_agreed_price: true` and the
`conventional_min_egp`/`conventional_max_egp` bounds. Trip creation itself
never clamps — see below.
Shipping types (tricycle/quarter-truck): `fare: null`,
`pricing_mode: "owner_quote"`, `requires_owner_quote: true` — never a meter
price. Shared type (microbus only): `fare` is the vehicle TOTAL, plus
`total`/`total_egp`/`total_fare`, `per_passenger`/`per_passenger_egp`
(total ÷ `passenger_count` query, defaulting to a full vehicle),
`passenger_count`, `capacity`, `per_passenger_when_full`, `fare_split`.
Motorcycle/tricycle entries carry `order_fare_egp` for the distance;
top-level `order_fare_egp`/`order_pricing` give the order formula result.

## Drivers (real registered captains only)

`DriverPublic` (rider-facing) = `{ id, name, verified (0|1 badge), rating,
trips_count, vehicle_type_key, vehicle_model, plate, region_id, lat, lng,
online (0|1), work_mode ("passengers"|"orders"|"shipping"|"microbus_trips"),
tier ("verified"|"unverified"), status ("pending"|"approved"|"rejected"|"suspended"),
location_updated_at, created_at, updated_at }` — NO phone, NO documents, ever.
The captain's own view (`DriverSelf`, registration/online responses) adds his
own `phone`, `documents` (metadata object), `work_mode_label_ar`,
`available_work_modes` (the modes his vehicle may take) and
`work_mode_labels_ar`. The admin view adds `completed_trips`.

### `POST /api/v1/drivers/register` (alias `POST /drivers/register`)
Body: `{ name, phone, vehicle_type, tier: "verified"|"unverified",
documents?: {…metadata}, region_id?, vehicle_model?, plate?, work_mode? }`
(`work_mode` optional starting mode; absent = the vehicle's default.
Unknown mode → `400 bad_work_mode`; a mode the vehicle cannot take →
`400 work_mode_not_for_vehicle` with `available_work_modes`. On
re-register/login a sent `work_mode` applies only if he is free to change
it — never mid-trip; the response always shows the persisted mode.)
(`vehicle_type_key` also accepted for `vehicle_type`.)
- Phone is normalised (Arabic-Indic digits, spaces, `+20`/`0020` accepted)
  and must be an Egyptian mobile `01[0125]xxxxxxxx`, else `400 invalid_phone`.
  Unknown/retired type (e.g. `toyota`) → `400 bad_vehicle_type` for a new
  application; bad tier → `400 bad_tier`. (An existing toyota captain
  re-registering with the same phone still signs in to his preserved
  account — see the retired-type rule above.)
- New captain → `201 { driver: DriverSelf, token, existing: false }` with
  `driver.status: "pending"` — an APPLICATION awaiting admin approval. The
  captain app stays locked on the waiting screen; online/location/offers
  are blocked (`403 account_pending`) until the admin approves. The
  `verified` badge is separate from approval to work and starts `0`
  whatever the tier — only the admin verify action grants it.
- Same phone + same vehicle type again → same application, NO duplicate row:
  `200 { driver, token, existing: true }`. A `rejected` captain reapplying
  returns to `pending` (`reapplied: true`, reason cleared); pending stays
  pending; approved/suspended keep status/badge/trips.
- Legacy captains registered before approval existed are grandfathered to
  `approved` by migration.

### `POST /api/v1/drivers/:id/online` (alias `POST /drivers/:id/online`)
### `PUT /api/v1/drivers/:id/location`
Header: `Authorization: Bearer <driver token>` (or admin token) — required.
Body: `{ online?: bool, lat?, lng?, work_mode? }` → `{ driver: DriverSelf }`.
A `work_mode` here switches his mode in the same call (validated like the
work-mode endpoint below, mid-trip lock included; an invalid/locked change
rejects the whole presence call). Heartbeats may re-send the current mode.
Going online needs coordinates (in this call or already stored), else
`400 location_required`. Under captain maintenance (app-config) an
offline→online transition → `403 { error: "maintenance", message }`
(admin token exempt; already-online captains may heartbeat, going offline
is always allowed). A captain whose vehicle type is retired (`toyota`)
can never go online → `403 { error: "vehicle_type_retired", driver }`.
Only `approved` captains may go online/publish
location: pending → `403 account_pending`, rejected →
`403 account_rejected`, suspended → `403 driver_suspended`.
No/wrong token → `403 driver_token_required`.

### `PUT|POST /api/v1/drivers/me/work-mode` (aliases `PUT|POST /drivers/me/work-mode`, `PUT|POST /api/v1/drivers/:id/work-mode`, `POST /drivers/:id/work-mode`)
Header: the captain's own token (or admin token on the `:id` form).
Body: `{ work_mode: "passengers"|"orders"|"shipping"|"microbus_trips" }`
(field alias `mode` accepted) → `{ driver: DriverSelf, work_mode,
work_mode_label_ar, available_work_modes, work_mode_labels_ar,
work_mode_changed }`. The mode is persisted on the account (survives
restarts/logins) and immediately governs dispatch + availability.
Compatibility is enforced server-side: `passengers` =
tuk-tuk/motorcycle/private-car, `orders` = motorcycle/tricycle,
`shipping` = tricycle/quarter-truck, `microbus_trips` = microbus only.
Errors: missing field → `400 work_mode_required`; unknown value →
`400 bad_work_mode`; mode the vehicle cannot take →
`400 work_mode_not_for_vehicle` (+ `available_work_modes`); changing
while an offer is pending, a trip is accepted/in progress, or shared
seats are reserved on his vehicle → `409 work_mode_locked_active_trip`
(+ `active_trip: { id, kind, status }`, Arabic `message`). Re-sending
the current mode is always a `200` no-op (`work_mode_changed: false`),
even mid-trip. No/wrong token → `401`/`403 driver_token_required`.
An approved vehicle change keeps the mode when it still fits the new
vehicle (motorcycle `orders` → tricycle `orders`), else resets it to
the new vehicle's default.

### `GET /api/v1/drivers/me/status` (alias `GET /drivers/me/status`)
Header: captain token. → `{ driver: DriverSelf, status, reject_reason,
work_mode, work_mode_label_ar, available_work_modes, work_mode_labels_ar,
vehicle_change }` — the locked waiting/rejected screens poll this.

### `DELETE /api/v1/drivers/me` (alias `DELETE /drivers/me`) — self-delete
Header: the captain's OWN token (subject from auth; any body id is ignored;
rider/admin/no token → `403 driver_token_required` / `401`). Deletes his
account + auth/push tokens with the same anonymized-history rule as admin
delete; a merely offered trip passes to the next captain. Guard: an
in-progress trip (`accepted|en_route|arrived|boarded`) →
`409 { error: "active_trip_in_progress", trip_id, trip_status }` until it
ends or is cancelled. → `{ deleted: true, id, anonymized_trips,
self_deleted: true }`. Registering again afterwards is a fresh application
(pending approval, vehicle type chosen fresh).

### Photos — real image upload/display
`POST /api/v1/photos` (rider/captain token; owner = token subject, never a
body field). Body: `{ kind: "personal"|"vehicle"|"document"|"vehicle_change",
category?, name?, type?, data_base64 }` or `{ …, data_url }`. Actual image
bytes, decoded ≤ 5 MB, type decided by magic bytes only (jpeg/png/webp;
spoofed/mismatched → `415`, oversize → `413`). Stored as a DB BLOB under a
random UUID (original name is display metadata only, never a path).
Captain registration/document/vehicle/personal photos also join his
`documents_meta.uploaded_photos`; admin driver/rider payloads carry a
`photos` metadata list (ids, never bytes). Rider `personal` also refreshes
the small captain-card photo when ≤ 300 KB.
→ `201 { photo: { photo_id, kind, category, name, type, size, … } }`.
`GET /api/v1/photos/:id` → the image bytes, ONLY for an admin (owner/helper)
or the uploader; unauthenticated → `401`, stranger → `403`, malformed/
traversal id → `404`. There is no public photo URL.
`GET /api/v1/photos` → own photo metadata list.

### `POST /api/v1/drivers/me/vehicle-change` (alias `POST /drivers/me/vehicle-change`)
Header: captain token; approved captains only. Body:
`{ vehicle_type, tier: "verified"|"unverified", vehicle_model?, plate?,
documents?: {…metadata}, photos?: [{photo_id}|{name,type,size}] }` — real
photos upload first via `POST /api/v1/photos` (kind `vehicle_change`) and
attach by `photo_id` (must be this captain's own, else `400
photo_not_owned`); legacy metadata-only entries stay readable. One pending request at a
time (`409 vehicle_change_pending`); same type → `400 same_vehicle_type`;
changing TO a retired type (`toyota`) → `400 bad_vehicle_type`, while a
toyota captain changing to an active type is the supported path back.
→ `201 { vehicle_change, driver }`. The captain keeps working with his
CURRENT vehicle until the admin decides.
Location updates stamp `location_updated_at`; a fix older than 5 minutes
makes the driver invisible to availability and dispatch.

### `GET /api/v1/drivers?region_id=&vehicle_type_key=&online=1&work_mode=&kind=`
→ `{ drivers: [DriverPublic] }` — real, approved drivers only (retired
`toyota` captains are never listed to riders); `online=1`
additionally requires a fresh GPS fix. `work_mode=` (or `kind=ride|order|
shipping|shared`) lists only captains currently taking that kind of work,
vehicle-compatible; a bad value → `400 bad_work_mode`.

### `POST /api/v1/drivers` — admin only
Body: `{ name, phone?, verified?, rating?, vehicle_type_key, vehicle_model?, plate?, region_id?, lat?, lng?, online?, work_mode?, tier?, status?, documents? }`
(`work_mode` optional, validated for vehicle compatibility as above.)
→ `201 { driver }` (admin view).

## Availability

### `GET /api/v1/availability?region_id=&lat=&lng=&kind=&work_mode=` (alias `GET /availability`)
→ `{ region_id, work_mode?, kind?, availability: [{ type, vehicle_type_key,
name_ar, section, work_mode, kind, available_work_modes,
work_modes: { passengers, orders, shipping, microbus_trips },
online_count, online_total_count, nearest_eta_min,
nearest_distance_km }] }` — one entry per active vehicle type.
`online_count`/`nearest_*` count only real, approved, online drivers with
GPS ≤5 min old in the region (a governorate id includes its markazes; a
markaz id also includes its parent governorate, because a captain's
region is derived from his GPS on every presence update — registration
defaults to the pilot markaz and never decides where he works) **whose
work mode matches the requested work**: pass `kind=ride|order|shipping|
shared` (or `work_mode=passengers|orders|shipping|microbus_trips`) for a
specific section — e.g. the orders section must query `kind=order`, since
a motorcycle/tricycle captain in `orders` mode is not passenger/shipping
availability. Without `kind`/`work_mode`, each type counts its own
section's work (ride types → `passengers`, shipping types → `shipping`,
microbus → `microbus_trips`). `work_modes` is the full per-mode breakdown
for the type and `online_total_count` the all-modes total, so any section
can be rendered from one response. Bad `kind`/`work_mode` →
`400 bad_work_mode`.
`nearest_eta_min` is from the nearest counted driver at a town speed per type
(tuk-tuk/tricycle 25, motorcycle/quarter-truck/microbus 35, car
40 km/h), minimum 1; `null` when nobody is available or no `lat/lng` given.
There is no `toyota` entry (retired type).

## Auth / registration (OTP STUBBED — no real SMS is sent)

### `POST /api/v1/auth/register`
Body: `{ name, phone, password }` (password required) → `201 { rider, token, otp_required: true, otp_stub: true, note }`
Creates the rider (phone unverified) and requests an OTP (stub).

### `GET /api/v1/riders/me/status` (alias `GET /riders/me/status`)
Header: the rider's OWN token. → `{ rider: { id, name, phone },
account_status: "active"|"pending"|"suspended", status_reason }`. A deleted
account's token is dead → `401` (never silently recreated by a status read).

### `DELETE /api/v1/riders/me` (alias `DELETE /riders/me`) — self-delete
Header: the rider's OWN token (subject from auth; any body id is ignored;
driver/admin/no token → `403 rider_token_required` / `401`). Deletes his
account + auth/push tokens; history preserved anonymized (`rider_id`
nulled, chat sender `deleted`, private places removed). Guard: an active
trip (`requested|offered|accepted|en_route|arrived|boarded`, incl. shared)
→ `409 { error: "active_trip_in_progress", trip_id, trip_status }` until it
ends or is cancelled. → `{ deleted: true, id, anonymized_trips,
self_deleted: true }`. Registering again (same or new phone) creates a
fresh active account.

### `POST /api/v1/auth/otp/request`
Body: `{ phone }` → `{ id, expires_at, sms_sent, stub, phone }`.
Real SMS when the owner configured a gateway (below): a random 6-digit
code is sent, `sms_sent:true, stub:false` only when the provider accepted
it; provider failure → `503 sms_send_failed` and the code is burned.
Dev stub (`ALLOW_DEV_OTP=true`, explicit owner switch): `sms_sent:false,
stub:true`, code `000000`. Neither configured →
`503 otp_provider_not_connected`. Throttle: 5 requests/phone/10min → `429`.

### `POST /api/v1/auth/otp/verify`
Body: `{ phone, code }` → `{ verified, rider, password_required, dev_stub }` or `400 { ok:false, reason }` (`wrong_code|expired|no_code_requested|otp_provider_not_connected`, `429 too_many_attempts`).
Codes expire in 10 minutes, are single-use, and 5 wrong tries burn the
code. `dev_stub:true` only in dev mode; a password account never gets a
session from OTP alone.

### Push (FCM) + SMS gateway — admin status / owner config
- `GET /api/v1/admin/push-sms/status` (admin) → `{ fcm:{configured,
  project_id, service_account_set, missing[], app_requirements[],
  registered_devices}, otp:{active, mode:'sms'|'dev_stub'|'inactive',
  dev_otp, sms:{configured, enabled, active, source, endpoint, sender,
  key_set, key_masked, missing[]}} }` — exactly what is missing, never a
  secret value.
- `PUT /api/v1/admin/push-sms/sms` (OWNER only) `{ enabled?, endpoint?,
  api_key?, sender?, key_header?, key_prefix?, body_template?,
  to_format? }` — generic HTTP gateway: `POST endpoint`, header
  `<key_header>: <key_prefix><api_key>` (default `Authorization: Bearer`),
  JSON `{to:"+20…", sender, text}` (or `body_template` with
  `{{to}} {{sender}} {{text}} {{code}}`). HTTPS required (http only for
  localhost). Empty `api_key` keeps the stored one, `null` clears it.
  Stored server-side; returned masked only; never in `/admin/settings`.
  Env alternative: `SMS_ENDPOINT/SMS_API_KEY/SMS_SENDER`.
- `POST /api/v1/admin/push-sms/sms/test` (OWNER only) `{ phone }` →
  `{sent:true}` only on the provider's real 2xx, else `503 {sent:false}`.
- FCM credentials are environment-only (`FCM_PROJECT_ID` +
  `FCM_SERVICE_ACCOUNT_JSON`/`_PATH`); each APK also needs its
  `google-services.json` (`com.saleh.buraq[.captain|.admin]`).

## Real accounts (passwords, sessions, admin owner/helpers)

Registration REQUIRES `password` (min 8 chars rider/captain, 10 admin;
weak/common rejected `password_too_short|password_too_weak`;
`REQUIRE_PASSWORD` defaults ON — `false` is an explicit local-pilot
relaxation only). A legacy passwordless account (password_hash NULL)
cannot be claimed or logged into by phone number alone:
re-registering its phone (with or without a new password) is
`409 password_claim_requires_admin` with an Arabic `message`, and
login is `409 password_not_set`. Only its own live session may set the
first password (`POST /auth/password/set`), or the OWNER sets/resets
it from admin: `POST /api/v1/admin/riders/:id/reset-password` /
`POST /api/v1/admin/drivers/:id/reset-password` `{ new_password }`
(owner-only — a helper gets `403 owner_only`; all the person's
sessions are revoked and the reset is audited). Once an account HAS a
password it is enforced everywhere: re-registering that phone
without/with a wrong password is `401 password_required|
invalid_credentials`. The dev-OTP stub never issues a session and
never sets a password (known code): `otp/verify` only verifies, and
`password/reset/verify` accepts ONLY a real-provider SMS code
(`dev_stub:false`); the dev-stub code is
`503 otp_provider_not_connected` — owner reset above is the recovery
path while no real SMS provider is connected.

Every register/login/refresh returns a session:
`{ token, refresh_token, token_type:"Bearer", session_id, expires_at,
refresh_expires_at }` (`token` is the access token the apps already store;
rider/captain 30d access / 90d refresh, admin 7d / 30d — config
`SESSION_TTL_DAYS` etc.). Apps should persist BOTH tokens: on `401`, call
refresh once and retry; on refresh `401`, send the user to login.

- `POST /api/v1/auth/login` `{ role:"rider"|"driver", phone, password, vehicle_type?, device_label? }`
  → session + `rider|driver` + `account_status`. Unknown phone and wrong
  password are the same `401 invalid_credentials`. Passwordless legacy
  account → `409 password_not_set`. 5 wrong tries (per identifier+IP)
  lock login for 15 min (`429 too_many_attempts`), persisted across
  restarts.
- `POST /api/v1/auth/admin/login` `{ username, password }` → session +
  `admin` + `admin_role:"owner"|"helper"`.
- `POST /api/v1/auth/refresh` `{ refresh_token }` → NEW session pair; the
  old access+refresh die. Reusing a rotated refresh revokes the whole
  session family (`401 refresh_token_reused`).
- `POST /api/v1/auth/logout` (session) revokes this session immediately;
  `POST /api/v1/auth/logout-all` revokes all; `GET /api/v1/auth/sessions`
  lists own sessions; `DELETE /api/v1/auth/sessions/:id` revokes one.
- `GET /api/v1/auth/me` → own server-side account data: rider profile +
  trip stats + recent trips; captain profile + `earnings`
  (today/week/month/total, completed cash trips) + `rating_summary`;
  admin account. Aliases: `GET /api/v1/riders/me`, `GET /api/v1/drivers/me`,
  `GET /api/v1/drivers/me/earnings`.
- `PATCH /api/v1/auth/me` `{ name }` renames own account. Phone change →
  `400 phone_change_requires_sms` until a real SMS provider exists.
- `POST /api/v1/auth/password/set|change`
  `{ current_password?, new_password }` — current required when one is
  set; all other sessions are revoked.
- `POST /api/v1/auth/password/reset/request|verify` — OTP-based; works
  only in explicit dev-OTP mode (`dev_stub:true`, no SMS sent) and revokes
  all sessions. Real recovery in the pilot is the admin reset below.
- `POST /api/v1/trips/:id/rating` (rider, own completed trip)
  `{ stars:1..5, tags?, comment? }` — one editable rating per trip;
  captain `rating` is the average of real ratings.
  `GET /api/v1/drivers/:id/ratings` is public and identity-free.

Admin accounts: the bootstrap admin token holder creates the first owner
ONCE via `POST /api/v1/admin/accounts/bootstrap { username, name, password }`
(second call `409 admin_accounts_exist`). Owner-only:
`GET|POST /api/v1/admin/accounts` (create helper/owner),
`POST /api/v1/admin/accounts/:id/suspend|activate|kick|delete|reset-password`
(suspend/kick revoke sessions instantly; own/last-owner account is
protected), and `GET /api/v1/admin/auth-audit` (every register/login/
logout/password/OTP/admin-account event; no passwords/tokens/raw IPs).
Helpers keep full operational admin access but get `403 owner_only` on
all account management. Supervisor (server control) accepts only the
bootstrap token or an owner session. Admin recovery for users:
`POST /api/v1/admin/riders/:id/reset-password` and
`POST /api/v1/admin/drivers/:id/reset-password` `{ new_password }`
(revokes their sessions, audited).

OTP honesty: `sms_sent:false, stub:true` always until a provider is
connected. Dev code `000000` exists only with `ALLOW_DEV_OTP=true`
(off by default) and even then OTP success issues NO session for a
password-protected account (`password_required:true`) — it only marks
`phone_verified`.

## Trips (lifecycle + sequential dispatch)

### `POST /api/v1/trips`
Body:
```
{ rider_id?, region_id?, kind, vehicle_type_key,
  from_name, from_lat, from_lng, to_name?, to_lat?, to_lng?,
  distance_km?, agreed_price?, weight_kg?, cargo_type?, cargo_description?,
  voice_request? }
```
- `kind=shipping` (tricycle/quarter-truck, owner-quote): the customer must
  describe the cargo — `cargo_type` and/or `cargo_description`, `weight_kg`
  (> 0), and a distance (`to_lat/to_lng` and/or `distance_km`) — else
  `400 cargo_description_required | cargo_weight_required |
  cargo_distance_required`. Sending `agreed_price` →
  `400 shipping_price_by_owner_quote`. `trip.fare` stays `null`,
  `trip.pricing_mode: "owner_quote"`, `trip.quote.status:
  "awaiting_owner_quote"` until the captain quotes and the customer
  accepts (see quote endpoints below). Response adds `{ quote, cargo }`.
- `kind=order` (motorcycle/tricycle): fixed order formula from app-config
  `pricing.orders` — `fare = round(base_egp + max(0, meters -
  included_distance_m) × extra_per_km_egp/1000)` (defaults 20 EGP ≤ 1500 m,
  +10/km beyond, nearest pound), `trip.pricing_mode: "order_fixed"`,
  response adds `order_pricing`. An `agreed_price` different from the
  formula → `400 { error: "order_price_fixed", order_fare_egp }`.
- `kind=shared` (microbus only; `toyota` → `400 bad_vehicle_type`): the priced amount is the vehicle TOTAL
  (meter total for the distance, or `agreed_price` understood as the total
  and validated as one); `trip.fare` is one passenger's share. Response
  adds `{ total, per_passenger, passenger_count, fare_split }` (also on the
  trip itself, with `total_fare`, `capacity`, `seats_left`).
- `kind=ride` pricing by the vehicle type's `pricing_mode` (snapshotted on
  the trip as `trip.pricing_mode`, with `trip.agreed_price` and `trip.fare`):
  - `meter`: `fare` is the meter floor; `agreed_price` above it is accepted
    as the fare, below it → `400 { error: "agreed_price_below_meter_floor",
    meter_fare }`.
  - `conventional`: no per-km floor. With admin bounds set, `agreed_price`
    is required (`400 agreed_price_required`) and must lie inside
    `[conventional_min_egp, conventional_max_egp]` — outside →
    `400 { error: "agreed_price_out_of_range", conventional_min_egp,
    conventional_max_egp }` (rejected, never silently clamped). With no
    bounds and no `agreed_price`, `fare` stays `null` (pure agreement).
    A valid conventional trip's `fare` equals the agreed price.
- `voice_request=true`: the nearest driver auto-accepts at once; the driver
  determines the destination from the voice recording (see `set-destination`).
  Shipping and shared never auto-accept (owner quote / seat filling first).
  Blocked with `403 voice_order_disabled` when app-config
  `rider.voice_order_enabled` or `rider_sections.voice_order` is off.
- App-config gates (admin exempt): rider maintenance →
  `403 { error: "maintenance", message }`; a disabled section for the trip
  kind (`rides|shipping|orders|shared`) → `403 { error: "section_disabled",
  section }` (voice orders are governed by the voice flags, not `rides`).
  The same maintenance/section gates apply to `POST /shared/request`;
  captain maintenance also blocks offer `accept` (`403 maintenance`) and
  ends pending offers as `no_driver`/`offer_status: "maintenance"`.
→ `201 { trip, offer: { offered, driver?, offer_expires_at? | reason } }` — the
trip is immediately offered to the nearest eligible real driver of that type
in the region. If none is eligible (or all reject/time out) the trip status
is `no_driver` with `offer: { offered: false, reason: "none_available" }`.
Trip fields include `offered_at` and `offer_expires_at` (offer window =
app-config `captain.offer_timeout_seconds`, default 30s; the `offer` object
carries `offer_timeout_seconds`).

### `GET /api/v1/trips/:id`
→ `{ trip, driver, offered_driver, confirmations: [] }`

### `GET /api/v1/trips?rider_id=&driver_id=&status=`
→ `{ trips: [Trip] }` (history, latest 100).

### `POST /api/v1/trips/:id/offer/respond`
Header: `Authorization: Bearer <driver token>` — required, must be the
offered driver himself (else `403 driver_token_required`).
Body: `{ driver_id, decision: "accept" | "reject" | "quote", quote_price? }`
- `accept` → trip `accepted`, driver assigned. Shipping has NO
  captain-accept: `409 owner_quote_required` (or `quote_pending_customer`
  once quoted) — the captain quotes, the customer decides.
- `quote` (shipping only, with `quote_price`) → same as `POST …/quote` below.
- `reject` → the offer passes to the NEXT nearest driver automatically.
- No answer within 30s → the offer times out and passes on the same way
  (persisted `offer_expires_at` + sweeper, so it survives restarts; a late
  accept gets `409 no_pending_offer_for_driver`). Already-offered drivers
  are excluded for the rest of that search cycle.
→ `{ trip, next_offer? }` or `409 { error: "no_pending_offer_for_driver" }`.

### `POST /api/v1/trips/:id/quote` — shipping owner-quote (captain)
Header: the offered captain's own token. Body:
`{ driver_id?, quote_price }` (`price_egp`/`amount_egp` also accepted;
must be > 0, else `400 quote_price_invalid`; non-shipping →
`400 quote_only_for_shipping`; not the offered captain →
`409 no_pending_offer_for_driver`).
Sets `trip.quote = { status: "pending_customer", price_egp, driver_id,
submitted_at, … }`; `trip.fare` stays `null` and the offer clock stops
while the customer decides. The captain may revise his quote while it is
pending. Emits `trip.quote_submitted` (trip room + admins) + `trip.updated`.
→ `{ trip, quote }`

### `POST /api/v1/trips/:id/quote/respond` — customer decision
Header: the trip rider's token (captain token → `403 not_your_trip`).
Body: `{ decision: "accept" | "reject" }`; no pending quote →
`409 no_pending_quote`.
- `accept` → trip `accepted`, driver assigned, `fare = agreed_price =
  quote price` (the final price), `quote.status: "accepted"`.
  Emits `trip.quote_accepted`.
- `reject` → the quote is discarded, the request passes to the NEXT
  captain (who quotes fresh; `quote.status` back to
  `"awaiting_owner_quote"`, or `"rejected"` on the ended trip when nobody
  is left → `no_driver`). Emits `trip.quote_rejected`.
  → `{ trip, quote: {…rejected quote}, next_offer }`
From `no_driver`/`requested` only: starts a NEW search cycle (previously
offered drivers may be offered again). While an offer is pending →
`409 offer_pending`. → `{ trip, offer }`

### `POST /api/v1/trips/:id/progress` — captain declarations + sync machine
Body: `{ status: "en_route" | "arrived" | "boarded" | "completed",
lat?, lng?, accuracy? }` → `{ trip, idempotent }`.
**Arrival gate (Saleh):** `arrived`/`boarded` (pickup) and `completed`
(destination) with GPS supplied require raw distance ≤ 30 m AND
accuracy-aware effective distance `dist − min(accuracy, 10)` ≤ 25 m;
accuracy worse than 50 m → `409 gps_too_weak`; farther →
`409 too_far_from_target` (Arabic message + `distance_m`).
**Sync:** captain `arrived` immediately asks the rider
«لقد وصل عندك الكابتن، هل ركبت أم لا؟» once (`trip.boarded_question`
WS + push, `sync_state:"awaiting_rider_boarded"`, `arrived_via:"captain"`).
A captain physically inside the gate at pickup for 15 s without pressing
(location updates + sweeper) gets the same question automatically with
`arrived_via:"proximity"` (admin WS `trip.arrived_proximity`); leaving the
radius resets the timer; the question is never duplicated per episode.
Captain `boarded` is a declaration only: the trip does **not** start
(`trip_started_at:null`, `directions_unlocked:false`,
`fare_meter_started:false`) until the rider presses «ركبت — ابدأ المشوار»
**and** the captain declared boarded, in either order
(`sync_state:"rider_boarded"` while only the rider pressed, then
`"in_progress"`). `completed` before that → `409 awaiting_rider_boarded`.
Captain `completed` («انتهت») only moves to
`sync_state:"awaiting_rider_completion"`; settlement (earnings,
`trips_count`, coupon, free trip, penalty) happens exactly once when the
rider confirms «نزلت ودفعت». Every repeat of a declaration/completion
returns `200 { idempotent:true }` with the same result — hammering
complete/collect never double-settles. A completed trip's offer pointer
is cleared and it is never re-offered/re-shown; the captain is
immediately dispatch-eligible for a new trip. Rider silence past
5 min (boarded) / 10 min (completion) alerts admins
(`trip.confirmation_timeout`, `confirmation_timed_out:true`) and never
fakes a transition; an admin confirmation is the honest fallback.

### `POST /api/v1/trips/:id/cancel`
Either side cancels: rider, assigned captain, or admin. Terminal on
both apps instantly (WS `trip.cancelled` + push to both), no
re-dispatch. Repeat cancel → `200 { idempotent:true }`; cancelling a
completed trip → `409 trip_ended`. Rider penalty quote/confirmation
rules are unchanged for rider cancels.

### `POST /api/v1/trips/:id/set-destination`
Body: `{ to_name, to_lat, to_lng }` — used by the driver (voice requests) or admin.
Re-prices by kind: ride meter floor, order formula, shared total re-split;
shipping updates the cargo distance and invalidates a pending quote (the
captain re-quotes; an accepted quote stays final).
→ `{ trip }`

### `POST /api/v1/trips/:id/confirmations` — rider routine confirmation
Body: `{ kind: "loaded" | "delivered" | "boarded" | "completed", answer: "yes" | "no" }`
→ `201 { confirmation, trip, idempotent, free_trips? }`. Rider (or admin
fallback) only: the captain can never confirm his own declaration
(`409 rider_confirmation_required`); confirming before the captain's
declaration/question → `409 confirmation_too_early`. `boarded:yes` after
the arrived question records «ركبت» (starts the trip once the captain
also declared boarded); `boarded:no` closes the question episode and the
captain waits at pickup. `completed:yes` while awaiting completion
finalizes exactly once; `completed:no` returns the trip to
`in_progress` and alerts admins. Repeats are idempotent `200`.

### `GET /api/v1/trips/:id/messages` → `{ messages: [] }`
### `POST /api/v1/trips/:id/messages`
Body: `{ sender_role?, sender_id?, kind: "text" | "voice" | "photo", body?, media_meta? }`
→ `201 { message }`. Voice/photo send metadata only in v1 (no binary upload yet).

## Shared trips (demand/count — vehicles depart when full, no fixed schedule)

The vehicle TOTAL (meter total for the route distance, or an agreed total)
is split among the seated passengers: `per_passenger = total /
passenger_count`, refreshed on every join/cancel and pushed to each
rider (`trip.updated` on their trip room + `shared.fare_updated` to all
sockets). `trip.fare` is always one passenger's share.

### `GET /api/v1/shared/vehicles?region_id=&distance_km=`
→ `{ region_id, distance_km, vehicles: [{ driver, capacity, requested,
passenger_count, seats_left, departs_when_full: true, total, total_egp,
total_fare, per_passenger, per_passenger_egp, per_passenger_when_full,
fare_split }] }` — only microbus captains in `microbus_trips` work mode
are listed. With `distance_km`, `total` is that route's vehicle
total; without one it is an existing seat's total or `null` (never
invented), and `per_passenger` is `null` while nobody is seated.

### `POST /api/v1/shared/request`
Body: `{ rider_id?, region_id?, vehicle_type_key?, driver_id?, from_name,
from_lat, from_lng, to_name?, to_lat?, to_lng?, distance_km?, agreed_price? }`
→ `201 { trip, total, per_passenger, passenger_count, fare_split }` (a seat
request; the server counts seats, not the driver). The trip carries the
same split fields plus `total_fare`, `capacity`, `seats_left`.
A named `driver_id` must be an approved microbus captain in
`microbus_trips` work mode, else `400 driver_not_available`.
An `agreed_price` sent here is the vehicle TOTAL, validated as a total
against the type's pricing mode (same errors as `POST /trips`) but not
required up front. Joining re-splits everyone's share; cancelling a seat
re-splits the remainder.

## Places & favorites

Two kinds share the `places` table: private user places (`is_public: 0`,
owned by a rider/driver) and admin-curated public landmarks
(`is_public: 1`, `owner_id: "admin"`) shown on every rider/captain map.
Landmarks are never seeded or invented — one exists only when the admin
adds it with real coordinates (e.g. from the admin app's «أماكن ومعالم»).

### `GET /api/v1/places?owner_id=` → `{ places: [Place] }`
The owner's private places only (public landmarks are never returned here).
`Place = { id, owner_id, name_ar, lat, lng, is_favorite, sync_status, category, region_id, is_public, created_at }`

### `POST /api/v1/places`
Body: `{ owner_id, name_ar, lat, lng, is_favorite?, category?, region_id? }` → `201 { place }`.
`is_public` is forced to `0` — only the admin landmark route can publish.

### `DELETE /api/v1/places/:id` → `{ deleted: true }`
Deletes a private user place only; it can never delete a public landmark.

### `POST /api/v1/places/:id/favorite`
Body: `{ is_favorite: true|false }` (the search-star toggle) → `{ place }`

### `GET /api/v1/places/public?min_lat=&max_lat=&min_lng=&max_lng=&limit=`
The public landmark layer for rider/captain/admin maps (no token needed).
The bbox is optional, but all four bounds must come together as numbers
with `min < max`, otherwise `400 { error: "bbox_incomplete" | "bbox_invalid" }`.
`limit` defaults to 500, max 1000.
→ `{ places: [PublicPlace] }` where
`PublicPlace = { id, name_ar, lat, lng, category, region_id, is_public: 1, created_at }`
(only `is_public = 1` rows; private user places never appear here).

### `POST /api/v1/admin/places` — admin only
Body: `{ name_ar, lat, lng, category?, region_id? }` → `201 { place: PublicPlace }`.
Validates: non-empty name (≤120 chars), finite coordinates inside
Egypt-ish bounds (lat 21.5–32.0, lng 24.0–37.0), known `region_id` if given.
Errors: `403 admin_only`, `400 name_ar_required | coords_out_of_range | region_not_found`.

### `PATCH /api/v1/admin/places/:id` — admin only
Partial body `{ name_ar?, lat?, lng?, category?, region_id? }` (coordinates
move as a pair) → `{ place: PublicPlace }`. `404 place_not_found` for an
unknown id or a private user place id (user places are never touched here).

### `DELETE /api/v1/admin/places/:id` — admin only
→ `{ deleted: true }`. Only a public admin landmark can be deleted this
way; a user place id is `404 place_not_found` and is left untouched.
Landmark create/patch/delete also emit `{ type: "places.public_changed", ... }`
to admin WebSocket sockets.

## Travel offices (مكاتب سفر — admin-curated, zero seeded)

An office exists only when the admin adds a real one; no phone number is
ever seeded or invented. `TravelOffice = { id, name, city, region_id
(null|region id), phones: [string], address, notes, is_active (0|1),
created_at, updated_at }`. Phones are normalised (Arabic-Indic digits,
spaces/dashes, `+20`/`0020`): Egyptian mobile `01[0125]xxxxxxxx`, landline
`0…` (9–11 digits), or a 5-digit hotline; anything else is rejected.

### `GET /api/v1/travel-offices?city=&region_id=` (public)
Active offices only (`city` is a substring match), ordered by city/name.
→ `{ travel_offices: [TravelOffice] }`

### `GET /api/v1/admin/travel-offices` — admin only
All offices including inactive. → `{ travel_offices: [TravelOffice] }`
`GET /api/v1/admin/travel-offices/:id` → `{ travel_office, office }` or
`404 travel_office_not_found`.

### `POST /api/v1/admin/travel-offices` — admin only
Body: `{ name, city?, region_id?, phones?: [string] (or phone), address?,
notes?, is_active? }` → `201 { travel_office, office }` (same object).
Validation: `name` required (`400 name_required`); at least one valid
phone OR an address (`400 phone_or_address_required`); bad phone →
`400 invalid_phone`; unknown `region_id` → `400 region_not_found`.

### `PATCH /api/v1/admin/travel-offices/:id` — admin only
Partial body (same fields) → `{ travel_office, office }`;
`404 travel_office_not_found`. Deactivate with `{ is_active: false }`
(hidden from the public list, kept for the admin).

### `DELETE /api/v1/admin/travel-offices/:id` — admin only
→ `{ deleted: true, id }`; unknown id → `404 travel_office_not_found`.
Create/patch/delete broadcast `{ type: "travel_offices_updated", office? |
deleted_id?, updated_at }` to every WebSocket socket.

## Ticket prices (مترو + قطارات — admin-owned, honest source)

Metro tiers were seeded once from the rider app's existing documented
values (حتى ٩ محطات ١٠ج، ١٠–١٦ بـ١٢، ١٧–٢٣ بـ١٥، ٢٤–٣٩ بـ٢٠) with source
«إدارة بُراق»; train prices start EMPTY (never invented) until the admin
adds documented route/class prices. `MetroFare = { id, label,
stations_from, stations_to, price_egp, sort, source, created_at,
updated_at }`; `TrainPrice = { id, route_from, route_to, train_class,
price_egp, notes, source, created_at, updated_at }`.

### `GET /api/v1/ticket-prices` (public)
→ `{ metro: [MetroFare], trains: [TrainPrice], updated_at, source:
"إدارة بُراق", auto_update: { connected: false, configured, reason,
manual_admin_edit: true, research_sources: [urls] } }`.
`updated_at` changes on every admin edit below.

### Admin edits (admin token; each broadcasts `ticket_prices_updated`)
- `GET /api/v1/admin/ticket-prices` → same payload as public.
- `PUT /api/v1/admin/ticket-prices/metro` — Body `{ metro: [{ id?, label,
  stations_from, stations_to, price_egp, sort? }] }` replaces all tiers.
- `POST /api/v1/admin/ticket-prices/metro` → `201 { metro_fare, …payload }`
- `PATCH /api/v1/admin/ticket-prices/metro/:id` (partial) →
  `{ metro_fare, …payload }`; `404 metro_fare_not_found`.
- `DELETE /api/v1/admin/ticket-prices/metro/:id` → `{ deleted, id, …payload }`
- `POST /api/v1/admin/ticket-prices/trains` — Body `{ route_from, route_to,
  train_class?, price_egp, notes? }` → `201 { train_price, …payload }`
- `PATCH /api/v1/admin/ticket-prices/trains/:id` (partial) →
  `{ train_price, …payload }`; `404 train_price_not_found`.
- `DELETE /api/v1/admin/ticket-prices/trains/:id` → `{ deleted, id, …payload }`
Validation: price must be `0 < price_egp ≤ 100000`
(`400 price_egp_invalid`); metro stations are integers 1–200 with
`stations_from ≤ stations_to`; labels/routes required.

### Auto-update: NOT connected (researched, honest stub)
There is no stable machine-readable official feed for Egypt metro fares or
ENR train prices: Cairo Metro publishes human HTML pages
(https://cairometro.gov.eg/en/bookings/3), fare changes arrive as press
releases (https://sis.gov.eg/en/media-center/news/railway-metro-ticket-prices-to-change-starting-friday/),
and ENR prices live only inside its per-route booking flow. Scraping
fragile HTML would risk publishing wrong fares, so auto-update is a
config-gated stub (`src/ticket-price-source.js`, like FCM):
`GET /api/v1/admin/ticket-prices/auto-update` → `{ auto_update }` with
`connected: false`; `POST …/auto-update/refresh` →
`503 { error: "ticket_price_source_not_connected", updated: false, … }`
and never changes prices. Manual admin edit above is the update path.

## Complaints (private) & feed (likes only — NO comments)

Two senders, one admin inbox. Every complaint carries
`source_role: "rider" | "captain"`, `source_id`, `source_name`,
`source_phone` (alias `phone`); captain rows also carry `driver_id` /
`captain_id` and optional `trip_id`. Complaints go to the admin ONLY and
are NEVER published on the feed. Admin sockets get a WS
`{ type: "complaint.created", source_role, complaint }` event; new feed
posts emit `{ type: "feed.post_created", author_role, post }`.

### `POST /api/v1/complaints` — rider complaint
Body: `{ rider_id?, rider_phone, type: "lost_item" | "driver_behavior" | "app_problem" | "other", description }`
→ `201 { complaint, confirmation_number: "BRQ-######", note }`
(`complaint.source_role: "rider"`). A **captain token** on this endpoint is
treated as a captain complaint (below), never as a rider one.

### `POST /api/v1/captain/complaints` — captain token only
Body: `{ type: "lost_item" | "rider_behavior" | "app_problem" | "other", description, trip_id?, target_rider_id? }`
(`reported_rider_id` / `rider_id` accepted as aliases of `target_rider_id`.)
→ `201 { complaint, confirmation_number: "BRQ-######", note }` with
`complaint.source_role: "captain"`, `complaint.status: "received"`. The
captain's name/phone come from his account (body identity fields are
ignored). Any captain status may complain (pending/rejected/suspended
included). `trip_id`, when sent, must be a trip he drove
(`404 trip_not_found` / `403 not_your_trip`).

**Complaint about a rider:** the reported rider is derived server-side —
from `trip_id` (that trip's rider becomes `target_rider_id` /
`reported_rider_id` + `target_rider_name`), or from `target_rider_id` ONLY
if this captain actually drove that rider before (the most recent shared
trip is linked; a stranger claim → `403 no_shared_trip_with_rider`, unknown
rider → `404 rider_not_found`, target ≠ trip rider →
`400 target_rider_mismatch`). No trip/target = a general complaint to the
admin. The same open complaint (captain + rider + trip + type) returns
`200 { duplicate: true, complaint }` instead of a second queue entry.
**There is NO rider rating** — `stars`/`rating` in the body are ignored,
never stored. The captain-facing complaint NEVER carries the rider's phone
(`target_rider_phone` is admin-only) nor the admin's resolution reason;
he sees `status` (`received|resolved|dismissed`) + `resolution_action`.
Rider/admin token → `403 driver_token_required`; bad type → `400 bad_type`
(+ `types` list).

### `GET /api/v1/captain/complaints` — captain token only
→ `{ complaints: [] }` — only his own, newest first, with queue status.

### `GET /api/v1/complaints?source_role=rider|captain&status=received|in_progress|resolved|dismissed|all&limit=N` — admin only
→ `{ complaints: [] }` (both sources, newest first, default limit 100,
max 500; bad `source_role` → `400 bad_source_role`, bad `status` →
`400 bad_status`). Admin view includes `target_rider_phone`,
`resolution_reason`, `reviewed_by`. Every complaint view carries
`status_ar` (انتظار/قيد المعالجة/تم الحل) + `admin_reply`/`admin_reply_at`
(the replier's identity is admin-only).

### Complaints control — admin only (owner + helpers; delete owner-only)
- `GET /api/v1/admin/complaints/:id` → `{ complaint, can_delete }`.
- `POST /api/v1/admin/complaints/:id/reply` `{ reply, status? }` — stores
  the reply, moves `received` → `in_progress` unless `status` is given,
  notifies the sender in his app (WS `complaint.reply` + push log).
- `POST /api/v1/admin/complaints/:id/status` `{ status }` — accepts
  `received|in_progress|resolved|dismissed` or the Arabic labels;
  notifies the sender (WS `complaint.status`).
- `DELETE /api/v1/admin/complaints/:id` (alias `POST .../delete`) —
  **owner only**; a helper gets `403 owner_only` (helpers may reply and
  set status, never erase the record). All actions are audited
  (`admin_audit`) and land in the bell feed.
- `GET /api/v1/complaints/mine` — rider token; his own complaints with
  reply + status (captains use `GET /api/v1/captain/complaints`).

## Admin bell event feed — admin only (owner + helpers)
Every operational event (rider/captain registrations and actions,
complaints, captain applications, vehicle-change requests, SOS,
security alerts, trips/orders/shipping/shared created/accepted/
arrived/started/completed/cancelled/no-driver, shipping quotes,
microbus bookings/runs, feed posts, penalties, admin decisions) is
stored in `admin_events` with an Arabic who-did-what description
(`title_ar`/`body_ar`), `actor_*`, `created_at`, and the exact tap
target (`target_page`/`target_kind`/`target_id`, also nested as
`target`). Admin sockets get a live WS `{ type: "admin.event", event }`.
Read state is **per admin account** (owner bootstrap + owner account
count as one identity); one helper reading never clears another badge.
Recent complaints/applications/vehicle-changes/SOS/security alerts are
backfilled on boot (dedupe keys make it idempotent).
- `GET /api/v1/admin/events?limit=N&unread=1&before=ISO` →
  `{ events: [...], unread }` (newest first, each with `read`).
- `GET /api/v1/admin/events/unread-count` → `{ unread }` (bell badge).
- `POST /api/v1/admin/events/:id/read` → `{ event, unread }`.
- `POST /api/v1/admin/events/read-all` → `{ ok, marked, unread }`.

### Captain-complaint queue + admin actions — admin only
`GET /api/v1/admin/captain-complaints?status=received|resolved|dismissed|all&limit=N`
(alias `/admin/captain-complaints`, `/api/v1/admin/complaints/queue`;
default `status=received` = the waiting queue)
→ `{ complaints: [QueueItem], counts: { received, resolved, dismissed, total }, status }`.
Queue = captain complaints reporting a rider (+ `rider_behavior` rows with
no target). `QueueItem` = admin complaint view + `rider { id, name, phone,
status, exists, trips_count }` (`exists:false, status:"deleted"` after
delete+ban, snapshot kept), `captain { id, name, phone, status,
vehicle_type_key, exists }`, `trip { id, kind, status, from_name, to_name,
fare, created_at } | null`, `pair_blocked`, `phone_banned`,
`complaints_about_rider`.
`GET /api/v1/admin/captain-complaints/:id` → `{ complaint: QueueItem }`
(`404 complaint_not_found`, `400 not_captain_complaint`).

Actions (body `{ reason? }`, aliases under `/admin/captain-complaints/:id/…`
and `/api/v1/admin/complaints/:id/…`; or
`POST /api/v1/admin/captain-complaints/:id/action` with
`{ action: "block_pair"|"unblock_pair"|"suspend_rider"|"delete_ban_rider"|"dismiss", reason? }`).
Each returns `{ action, complaint: QueueItem, … }`, marks the complaint
`resolved` (dismiss → `dismissed`) with `resolution_action/reason`,
`reviewed_by/at`, writes an `admin_audit` row
(`captain_complaint.<action>`, payload: complaint/captain/rider/phone/
trip/reason), emits WS `{ type: "complaint.resolved", action, complaint }`
to admins, and pushes the captain the outcome (no rider phone in it).
Actions on a complaint with no target rider →
`409 complaint_has_no_target_rider` (dismiss still works).

- `POST …/:id/block-pair` — this captain is never offered this rider again
  (sequential dispatch + voice auto-accept skip the pair; other captains
  and other riders unaffected; rider keeps ordering). A pending offer
  between the pair passes to the next captain now (`offers_passed`).
  → `{ pair_blocked: true, already_blocked, offers_passed }`.
  `POST …/:id/unblock-pair` undoes it.
- `POST …/:id/suspend-rider` — rider `status:"suspended"` + reason;
  ordering → `403 rider_suspended`; his pre-boarded active trips are
  cancelled by admin (`active_trips_cancelled`; a boarded trip finishes).
  Sessions stay so he sees the reason. Reactivate via the existing
  `POST /api/v1/admin/riders/:id/activate`. → `{ already_suspended, rider }`.
- `POST …/:id/delete-ban-rider` — account deleted (history anonymized,
  sessions dead) AND the normalised phone joins the **rider phone ban
  list**: rider register / login / OTP request+verify with that number in
  any written form (+20, Arabic digits…) → `403 { error: "phone_banned",
  banned: true, reason, message }`, auth-audited. The ban is rider-role
  only — the same phone may still register/login as a captain.
  → `{ deleted, already_deleted, banned: true, already_banned, phone, ban }`.
  (Plain `POST /api/v1/admin/riders/:id/delete` does NOT ban.)
- `POST …/:id/dismiss` — close with no action; already closed →
  `409 complaint_already_closed`.

### Rider phone ban list — admin only
`GET /api/v1/admin/rider-phone-bans` (alias `/admin/rider-phone-bans`)
→ `{ bans: [{ phone, rider_id, rider_name, reason, complaint_id, banned_by, created_at, updated_at }] }`.
`POST /api/v1/admin/rider-phone-bans/:phone/unban` (alias `/admin/…`, or
`DELETE /api/v1/admin/rider-phone-bans/:phone`) body `{ reason? }`
→ `{ unbanned: true, phone }` (`404 phone_not_banned`); audited as
`rider_phone.unban`. Unbanning does not resurrect the deleted account —
the phone may register fresh as a rider.

### `GET /api/v1/feed/posts` → `{ posts: [Post] }` (public)
`Post = { id, author_role: "admin" | "captain", author_name, kind:
"found_item" | "lost_item" | "news" | "announcement", title, body,
photo_meta, likes_count, liked_by_me, created_at }`.
`liked_by_me` follows the caller's rider/captain token (`false` anonymous).
The public shape never carries `author_id` or any phone number; with an
admin token each post also carries `author_id` + `captain_id`.

### `POST /api/v1/feed/posts` — admin (any kind) or captain (lost&found)
Admin body: `{ kind?, title, body, photo_meta? }` → `201 { post }`
(`author_role: "admin"`). A captain token here follows the captain rules
below. Rider token → `403 admin_only`.

### `POST /api/v1/captain/feed/posts` — captain token, APPROVED captains only
Lost&found publish: `found_item` = a passenger forgot it in his vehicle,
`lost_item` = the captain lost something. `news`/`announcement` stay
admin-only (`400 bad_kind` + `kinds` list).
Body: `{ kind?: "found_item" | "lost_item" (default "found_item"), title, body, photo_meta? }`
→ `201 { post }` with `post.author_role: "captain"`, `author_name` = his
name, `author_id` = his id (own response only). Pending/rejected/suspended
→ `403 account_pending` / `account_held` / `account_rejected` /
`driver_suspended`. Exact duplicate (kind+title+body) → `409 duplicate_post`.

### `GET /api/v1/captain/feed/posts` — captain token only
→ `{ posts: [] }` — only his own posts, newest first.

### `POST /api/v1/feed/posts/:id/like` — rider OR captain token, same rules
Toggle like; the liker is the authenticated account (a body `liker_id` is
ignored). → `{ liked: true|false, liked_by_me, liker_role: "rider" |
"captain", post_id, likes_count }`. Unknown post → `404 post_not_found`.
No comments anywhere — likes only.

## Push tokens & notification log (FCM scaffold, env-configured)

### `POST /api/v1/push/tokens` — captain/rider token required
Body: `{ token, platform? }` → `201 { stored: true, fcm_configured, note }`.
The subject comes from the auth token (a body `subject_id`/`subject_role`
that disagrees is `403 push_token_subject_mismatch`); a device token
belongs to one account at a time and moves on re-registration.

### `DELETE /api/v1/push/tokens` — captain/rider token required
Body: `{ token? }` (omit `token` to unregister all of the caller's devices)
→ `{ deleted: true }`.

### `GET /api/v1/notifications?subject_id=` → `{ notifications: [] }`
Every notification is recorded here. Channel is `fcm` only when FCM is
configured (`FCM_PROJECT_ID` + `FCM_SERVICE_ACCOUNT_JSON` /
`FCM_SERVICE_ACCOUNT_PATH` / `FCM_CLIENT_EMAIL`+`FCM_PRIVATE_KEY`) AND the
subject has a registered device token — then it is really sent via the
FCM HTTP v1 API. Otherwise channel is `stub` and nothing was sent.

## App-config (admin remote controls — fixed safe fields only)

The admin's controls over the rider/captain apps. ONLY the fields below
exist — unknown keys are rejected (`400 unknown_config_key`), there is no
arbitrary code/command execution. Stored per top-level section in
`app_config`, merged over these defaults (no rows = defaults = original
behavior). Every successful admin PUT is audited (`admin_audit`) and
broadcast to ALL WebSocket sockets as
`{ type: "app_config_updated", config, updated_at }`.

### `GET /api/v1/app-config` (public — no token, even `REQUIRE_AUTH=true`)
### `GET /api/v1/admin/app-config` — admin only (alias `/admin/app-config`)
→ `{ config, updated_at }` (`updated_at: null` until the first admin PUT).
Exact shape with defaults:
```json
{
  "rider_sections": { "rides": true, "shipping": true, "orders": true,
    "shared": true, "travel": true, "metro": true, "voice_order": true,
    "chat": true, "favorites": true },
  "captain_sections": { "chat": true, "vehicle_change": true, "earnings": true },
  "announcement": { "rider": { "enabled": false, "text": "" },
                    "captain": { "enabled": false, "text": "" } },
  "maintenance": {
    "rider":   { "enabled": false, "message": "التطبيق في صيانة دلوقتي، حاول تاني بعد شوية." },
    "captain": { "enabled": false, "message": "التطبيق في صيانة دلوقتي، حاول تاني بعد شوية." } },
  "support": { "whatsapp_number": "", "website_url": "" },
  "texts": { "greeting": "أهلاً بيك في بُراق",
    "about_short": "بُراق — مشاوير محافظة قنا، بداية من مركز قوص. الدفع كاش فقط.",
    "cash_notice": "الدفع كاش فقط" },
  "min_version": { "rider": "", "captain": "",
    "update_message": "في نسخة أحدث من التطبيق، حدّث عشان تكمل." },
  "captain": { "offer_timeout_seconds": 30, "subscription_amount_egp": null,
    "verified_only_dispatch": false },
  "rider": { "voice_order_enabled": true },
  "pricing": {
    "orders": { "base_egp": 20, "included_distance_m": 1500,
      "extra_per_km_egp": 10, "round_to_egp": 1,
      "description": "الأوردرات: ٢٠ جنيه في حدود كيلو ونص…",
      "included_distance_km": 1.5, "extra_per_meter_egp": 0.01,
      "per_meter_egp": 0.01, "per_km_egp": 10 },
    "shared": { "description": "الميكروباص: سعر المركبة الكلي بيتوزع على الركاب…" },
    "shipping": { "description": "التروسيكل والربع نقل: التسعير لصاحب المركبة…" } }
}
```

### `PUT /api/v1/admin/app-config` — admin only (alias `/admin/app-config`)
Partial body: only the named fields change (deep merge), e.g.
`{ "maintenance": { "rider": { "enabled": true } } }` keeps the message.
→ `{ config, updated_at, updated: [top-level keys], changes:
{ "path.to.field": { from, to } }, maintenance_passed_offers }`.
Validation (whole PUT rejected, nothing stored, no audit row):
booleans must be JSON booleans; texts are trimmed strings with max lengths
(announcement/maintenance/update_message 500, greeting/cash_notice 200,
about_short 1000); an enabled announcement needs non-empty text
(`announcement_text_required`); `support.whatsapp_number` is `""` or a
mobile number — Egyptian (`010…`, `+20…`, Arabic-Indic digits accepted) or
international with country code (`+44…`) — stored digits-only international
(`201012345678`, wa.me-ready), landlines rejected
(`invalid_whatsapp_number`); `support.website_url` is `""` or an `https://`
URL (`invalid_website_url`); `min_version.rider|captain` is `""` or dotted
digits (`1.2.0`, `invalid_version`); `captain.offer_timeout_seconds` is an
integer 10–120; `captain.subscription_amount_egp` is `null` (unset) or
0–100000; `pricing.orders.base_egp` 0–100000, `included_distance_m`
1–100000, `extra_per_km_egp` 0–10000, `round_to_egp` 0.01–100 (numbers or
Arabic-Indic digit strings; derived `extra_per_meter_egp`/`per_*` fields
are read-only and rejected on PUT), `pricing.*.description` text ≤ 1000.
A pricing PUT also broadcasts `fares_updated` with the new `pricing`.
Empty body → `400 empty_update`.

Server-side enforcement (never trust the client; admin exempt):
- `maintenance.rider.enabled`: `POST /trips` + `POST /shared/request` →
  `403 { error: "maintenance", message }`. Existing trips continue.
- `maintenance.captain.enabled`: go-online blocked (`403 maintenance` +
  message), no new offers (availability honestly 0, trips end `no_driver`
  with `offer_status: "maintenance"`), offer `accept` blocked, and turning
  it on immediately passes pending offers to that honest end.
- `rider.voice_order_enabled` / `rider_sections.voice_order` off: voice
  trips → `403 voice_order_disabled`.
- `rider_sections.rides|shipping|orders|shared` off: that trip kind →
  `403 section_disabled`. `captain_sections.vehicle_change` off:
  vehicle-change → `403 section_disabled`. `rider_sections.chat` /
  `captain_sections.chat` off: trip messages (HTTP + WS) →
  `403 chat_disabled`. The remaining sections (`travel`, `metro`,
  `favorites`, `earnings`) are UI-visibility controls.
- `captain.verified_only_dispatch`: dispatch + availability include only
  badge-verified (`verified: 1`) captains.
- `captain.offer_timeout_seconds`: the actual dispatch offer window.

### `GET /api/v1/admin/audit?limit=50` — admin only (alias `/admin/audit`)
→ `{ audit: [{ id, who: "admin", action: "app_config.update",
payload: { keys, changes }, ts }] }`, newest first, `limit` 1–200.
Also carries captain-complaint actions (`captain_complaint.block_pair` /
`unblock_pair` / `suspend_rider` / `delete_ban_rider` / `dismiss`) and
`rider_phone.unban`, each with complaint/captain/rider/reason in `payload`.

## Admin (remote config — the admin app controls the rider & captain apps)

All endpoints require an admin token.

### `GET /api/v1/admin/drivers` (alias `GET /admin/drivers`)
→ `{ drivers: [DriverAdmin] }` — all real drivers incl. `phone` (admin-only),
`tier`, `verified`, `status`, `online`, `trips_count`, `completed_trips`,
`documents`. Suspended drivers are listed but excluded from dispatch.
### `POST /api/v1/admin/drivers/:id/verify` (alias `/admin/drivers/:id/verify`)
Grants the verified badge (`verified: 1`, tier `verified`). Body
`{ verified: false }` removes the badge. → `{ driver }`
### `POST /api/v1/admin/drivers/:id/suspend` (alias `/admin/drivers/:id/suspend`)
Body `{ reason? }` (stored as `status_reason`, shown to the captain).
`status: "suspended"`, forced offline, cannot go online
(`403 driver_suspended` + `reason`) or receive offers; a pending offer
passes to the next driver. Already suspended → `409 already_suspended`.
→ `{ driver }`
### `POST /api/v1/admin/drivers/:id/pending` (alias `/admin/drivers/:id/pending`)
تعليق: body `{ reason? }`. Back to `status: "pending"` with `held: 1`
(admin hold on an existing captain, distinct from a fresh application;
appears in the applications queue marked held). Forced offline, cannot go
online (`403 account_held` + `reason`) or receive offers; a pending offer
passes on. Already pending → `409 already_pending`. → `{ driver }`
### `POST /api/v1/admin/drivers/:id/activate` (alias `/admin/drivers/:id/activate`)
`status: "approved"`, `held: 0`, reasons cleared (stays offline until the
captain goes online). Already approved → `409 already_active`. → `{ driver }`
### `POST /api/v1/admin/drivers/:id/delete` (alias `/admin/drivers/:id/delete`)
Deletes the captain account + his auth/push tokens. Trip history is
preserved anonymized (`driver_id`/`current_offer_driver_id` nulled, id
scrubbed from `offered_driver_ids`, chat sender becomes `deleted`); an
active assigned trip ends as `no_driver`. → `{ deleted: true, id, anonymized_trips }`
### `GET /api/v1/admin/applications` (alias `GET /admin/applications`)
→ `{ applications: [DriverAdmin pending], vehicle_changes: [...pending with
driver_name/driver_phone/documents metadata], counts: {applications,
vehicle_changes, total} }` — the «طلبات الكباتن» review queue.
### `POST /api/v1/admin/drivers/:id/approve` (alias `/admin/drivers/:id/approve`)
Pending application → `status: "approved"` (app opens; badge unchanged).
Not pending → `409 not_pending`. → `{ driver }`
### `POST /api/v1/admin/drivers/:id/reject` (alias `/admin/drivers/:id/reject`)
Body `{ reason? }`. Pending application → `status: "rejected"` +
`reject_reason`, forced offline; captain may reapply. → `{ driver }`
### `POST /api/v1/admin/vehicle-changes/:id/approve` (alias `/admin/vehicle-changes/:id/approve`)
Body `{ verified?: bool }`. Switches the captain's `vehicle_type_key`/`tier`
to the request; badge granted only for verified tier + `verified: true`
(unverified tier clears it). Same-phone conflict on target type →
`409 vehicle_change_conflict`. → `{ vehicle_change, driver }`
### `POST /api/v1/admin/vehicle-changes/:id/reject` (alias `/admin/vehicle-changes/:id/reject`)
Body `{ reason? }`. Captain keeps current vehicle; reason shown to him.
→ `{ vehicle_change, driver }`
### `GET /api/v1/admin/riders` (alias `GET /admin/riders`)
→ `{ riders: [{ id, name, phone, phone_verified, status, status_reason, created_at, trips_count }] }`
Rider `status` is `active` | `pending` (تعليق) | `suspended` (إيقاف);
only `active` riders may order — trip/shared creation by a suspended rider
→ `403 rider_suspended` + `reason`, by a held rider → `403 account_pending`
+ `reason`. Re-registering never bypasses the status (`account_status` +
`status_reason` are returned by register/OTP-verify).
### `POST /api/v1/admin/riders/:id/suspend|pending|activate|delete`
(aliases `/admin/riders/:id/...`) Same account control as captains, per
rider. `suspend`/`pending` take `{ reason? }`; `activate` restores
`active` and clears the reason; same-state repeats → `409
already_suspended|already_pending|already_active`. `delete` removes the
rider + tokens, cancels his active trips (`cancelled_by: "admin"`), and
preserves history anonymized (`rider_id` nulled). → `{ rider }` or
`{ deleted: true, id, anonymized_trips }`.
Owner/admin accounts are untouchable through all account-control
endpoints: id `admin`/`owner` or any admin-token subject →
`403 protected_account`.

### `GET /api/v1/admin/settings` → `{ settings: { key: value } }`
### `PUT /api/v1/admin/settings`
Body: `{ key: value, ... }` → `{ updated: [keys] }`. Legacy free-form store;
app controls belong in app-config above (validated + audited).

### `GET`/`PUT` regions — see above; admin writes:
- `PUT /api/v1/admin/regions/:id` — Body `{ is_active?, is_pilot?, name_ar? }` → `{ region }`
- `POST /api/v1/admin/regions` — Body `{ id?, kind, parent_id?, name_ar, lat?, lng?, is_active?, is_pilot? }` → `201 { region }`

### Vehicle types — admin writes:
- `PUT /api/v1/admin/vehicle-types/:id` — Body `{ flag_fall?, per_km?,
  pricing_mode?: "meter"|"conventional", conventional_min_egp?: number|null,
  conventional_max_egp?: number|null, active? }` → `{ vehicle_type }`
  (sets `fare_source: "admin"`; explicit `null` clears a conventional bound;
  `400 pricing_mode_invalid | conventional_range_invalid` on bad input).
  Because vehicle types are region-scoped, setting the mode on a region row
  overrides the global default for that region only.
- `POST /api/v1/admin/vehicle-types` — Body `{ region_id?, key, name_ar,
  section, flag_fall, per_km, pricing_mode?, conventional_min_egp?,
  conventional_max_egp?, active? }` → `201 { vehicle_type }`
  (This is how new types like "تمناية" are added later, with their fares.)
- The retired `toyota` key can never be created or updated/reactivated:
  both writes → `409 { error: "vehicle_type_retired" }`; its deactivated
  rows are preserved history only. Likewise approving a pending
  vehicle-change INTO `toyota` → `409 vehicle_type_retired` (rejecting
  it still works).
- Both broadcast `{ type: "fares_updated", vehicle_type, updated_at }` to
  every WebSocket socket.

## Suggestions 11/12/14/15 — peak alerts, coupons, mutual blocks, statistics

(Suggestions 9, 10, 13 are excluded by Saleh and not implemented.)

### 11 — Peak-time demand alerts

- `GET /api/v1/peak-alerts?region_id=&kind=&vehicle_type_key=` — rider/captain/
  admin token. → `{ timezone: "Africa/Cairo", now_cairo, region_id,
  active_alerts: [pattern + state + demand], upcoming_alerts: [next 24h],
  demand }`. Pattern: `{ id, name_ar, message_ar, region_id, kind,
  vehicle_type_key, days_of_week: [0=Sunday..6], start_time, end_time`
  (Cairo `HH:MM`, `end<=start` crosses midnight), `lead_minutes, level:
  info|high, is_active, source, state: { phase: alerting|in_peak|upcoming,
  starts_in_minutes, ends_in_minutes } }`.
- `demand` is REAL live data (never invented): `{ trips_last_15m,
  trips_last_60m, waiting_trips, active_trips, online_captains,
  demand_per_captain, demand_level: quiet|low|moderate|high|very_high|
  no_captains, by_kind_last_60m }`. The same `peak_alerts` (active) +
  `demand` ride along on `GET /api/v1/availability`, and trip creation
  returns `peak_alerts`.
- Four Qus default patterns are seeded ONCE (`source: "default_qus"`:
  morning school/work Sun–Thu 06:45–09:00, midday 12:00–14:30, evening
  17:00–20:30, Friday prayer 11:30–13:30). They are editable starting
  patterns, not measured demand; deleting all of them sticks (no reseed).
- Admin CRUD: `GET/POST /api/v1/admin/peak-patterns`,
  `PATCH/DELETE /api/v1/admin/peak-patterns/:id` (same fields; `kind` /
  `vehicle_type_key` / `region_id` null = all). Writes are audited and
  broadcast as WS `peak_patterns_updated`. When an alert window opens and
  again when the peak starts, the server broadcasts WS `peak_alert`
  `{ phase: alerting|in_peak, alert: pattern + state + demand }` once each.

### 12 — Discount coupons

- Admin CRUD: `GET/POST /api/v1/admin/coupons` (`?include_deleted=1`),
  `GET/PATCH/DELETE /api/v1/admin/coupons/:id` (`:id` may be the code),
  `GET /api/v1/admin/coupons/:id/redemptions`. Fields: `code` (3–32 chars,
  normalised upper-case, Arabic digits accepted), `title_ar`,
  `description_ar`, `discount_type: percent|fixed`, `discount_value`
  (percent ≤ 100), `max_discount_egp` (percent cap), `min_fare_egp`,
  `starts_at`/`ends_at` (ISO or Cairo date), `is_active`,
  `usage_limit_total` (null = unlimited), `usage_limit_per_rider`
  (default 1), `first_ride_only`, `kinds` (default `["ride","order"]`),
  `vehicle_type_keys` ([] = all), `region_id` (null = all). Admin view adds
  `state: active|inactive|not_started|expired|deleted` + used/redeemed/
  reserved/released counts + `discount_total_egp`. DELETE is soft (history
  kept, code stops validating); a used code cannot be renamed
  (`409 coupon_code_locked`). Writes audited + WS `coupons_updated`.
- Rider: `POST /api/v1/coupons/validate { code, kind?, vehicle_type_key?,
  region_id?, fare_egp? }` previews without consuming →
  `{ valid, coupon, discount_egp, payable_egp, pending_fare }` or
  `{ valid: false, error }`. `GET /api/v1/coupons/available?kind=&
  vehicle_type_key=&region_id=` lists codes this rider can use right now
  (window/limits/first-ride already filtered).
- Applying: pass `coupon_code` on `POST /api/v1/trips` (any kind) or
  `POST /api/v1/shared/request`. An invalid code fails the order with a
  specific 400 (`coupon_not_found|coupon_inactive|coupon_not_started|
  coupon_expired|coupon_kind_not_eligible|coupon_vehicle_not_eligible|
  coupon_region_not_eligible|coupon_min_fare_not_met|
  coupon_usage_exhausted|coupon_per_rider_limit|coupon_first_ride_only|
  coupon_requires_rider`) — never silently dropped. Rules are snapshotted
  at reservation; later admin edits don't change a held trip's terms.
- Fare application: `trip.fare` stays the GROSS price (meter floor
  intact). Every trip view carries `coupon { code, status:
  reserved|redeemed|released, discount_type/value, max/min, pending_fare,
  below_min_fare }`, `fare_before_discount_egp`, `discount_egp`,
  `payable_egp` (= `fare_after_discount_egp`, the cash the rider pays;
  captain earnings count payable). Shared seats discount ONE passenger's
  share and re-cap as seats fill/leave. Shipping reserves with
  `pending_fare` and discounts the accepted owner quote (min-fare checked
  then). Lifecycle: reserved at creation → redeemed on completion →
  released on cancel/`no_driver` (a release never burns limits or
  first-ride eligibility); `retry-offer` re-holds the same code if still
  valid, else proceeds full-price and says so in `coupon_retry`.
  `first_ride_only` = the rider has no completed trip yet.
  A coupon and a rider free trip (Offers) never stack on one ride:
  `coupon_code` + `use_free_trip:true` → `400
  free_trip_and_coupon_conflict`; a coupon alone suppresses the automatic
  free trip, which stays preserved for a later ride.

### 14 — Mutual block rider ↔ captain

- `POST /api/v1/blocks { driver_id }` (rider token) or `{ rider_id }`
  (captain token), optional `reason` → `201 { created, block,
  passed_offers, cancelled_shared_seats }` (re-block is idempotent 200).
  `GET /api/v1/blocks` → my blocks (names only, never phones) +
  `blocked_by_others_count` (who blocked me is not revealed).
  `DELETE /api/v1/blocks/:id` and `POST /api/v1/blocks/unblock
  { driver_id|rider_id }` remove my block.
- Admin: `GET /api/v1/admin/blocks` (both names), `POST
  /api/v1/admin/blocks { blocker_role, blocker_id, blocked_id, reason? }`,
  `DELETE /api/v1/admin/blocks/:id`.
- Enforcement (both directions, whoever blocked): sequential dispatch
  never offers the pair, rider-token `availability`/`drivers`/
  `shared/vehicles` exclude the captain, and a shared seat request to a
  blocked captain answers the generic `400 driver_not_available` (neither
  side learns who blocked whom). Blocking passes a pending offer to the
  next captain immediately and cancels a not-yet-accepted shared seat;
  an already accepted/boarded trip is left to finish or be cancelled
  normally. Unblocking restores matching at once.

### 15 — Admin statistics

- `GET /api/v1/admin/statistics?from=&to=&region_id=&kind=&
  vehicle_type_key=&top_limit=` — admin only. `from`/`to` are Cairo dates
  (`YYYY-MM-DD`, default last 30 Cairo days incl. today) or ISO instants;
  max range 366 days. → `{ timezone, range, filters, totals { trips,
  completed, cancelled, no_driver, active, completion/cancellation/
  no_driver rates, gross_fare_egp, discount_egp, payable_egp,
  avg_completed_fare_egp, avg_distance_km, unique_riders/drivers },
  demand_by_hour[24] (Cairo hour), peak_hours[5], demand_by_day_of_week[7],
  demand_by_date[], by_section/by_kind[] (ride=مشاوير, order=أوردرات,
  shipping=شحن, shared=رحلات مشتركة), by_vehicle_type[], by_region[],
  by_status[], top_pickup_places[], top_destination_places[], top_routes[]
  (each bucket carries trips/completed/cancelled/no_driver/active +
  gross/discount/payable + rates), coupons { redeemed/reserved/released/
  discount_total_egp/active_coupons }, blocks { total, created_in_range },
  current_demand }`. Revenue counts completed trips only, at payable.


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
- `{ type: "trip.quote_submitted" | "trip.quote_accepted" |
  "trip.quote_rejected", trip, quote }` (trip room + admin sockets)
- `{ type: "shared.fare_updated", driver_id, vehicle_type_key, total,
  per_passenger, passenger_count, capacity, seats_left, updated_at }`
  (ALL sockets — a seat joined/left, shares changed)
- `{ type: "driver.location", driver }` (admin sockets)
- `{ type: "admin.settings_changed", keys }` (admin sockets)
- `{ type: "travel_offices_updated", office? | deleted_id?, updated_at }`
  (ALL sockets — refetch `GET /api/v1/travel-offices`)
- `{ type: "ticket_prices_updated", updated_at }` (ALL sockets — refetch
  `GET /api/v1/ticket-prices`)
- `{ type: "fares_updated", vehicle_type, updated_at }` (ALL sockets —
  refetch `GET /api/v1/fares`)
- `{ type: "app_config_updated", config, updated_at }` (ALL sockets — apply
  `config` immediately or refetch `GET /api/v1/app-config`)
- `{ type: "offers_updated", offers }` (ALL sockets — an offer was
  stopped/re-enabled/reset or a per-person control changed; refetch
  `GET /api/v1/offers/mine` / app-config)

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

## Suggestions (Saleh approved): captain-cancel, receipts, scheduled, weekly, SOS, rolling rating

### 1. `POST /api/v1/trips/:id/captain-cancel` (alias `driver-cancel`) — captain token
The ASSIGNED captain (`accepted`/`en_route`/`arrived`/`boarded`) cancels
with optional `{ reason }`. Cancel by either side instantly cancels on
both (Saleh sync rule): the cancel is recorded
(`trip_captain_cancels`, `trip.captain_cancel_count`), the trip is
terminally `cancelled` with `cancelled_by:'driver'`, coupon/free-trip/
attached penalties are released, both sides get WS `trip.cancelled` +
push, and there is **no re-dispatch** of the same trip. →
`{ trip, captain_cancel, cancelled_by:'driver', reason }`.
Not the assigned captain → `409 not_assigned_captain` (a merely-offered
captain uses offer/respond reject).

### 2. Chat delivered/read receipts
Every message carries `delivered_at`, `read_at`, `receipt_by_role/id` and a
derived `status: 'sent'|'delivered'|'read'` (+ `delivered`/`read` booleans).
Fetching `GET /trips/:id/messages` (or joining the trip WS room, or already
sitting in it when a message lands) marks the other side's messages
**delivered** server-side. Explicit receipts:
`POST /trips/:id/messages/delivered` and `POST /trips/:id/messages/read`
(body `{ message_ids: [...] }`, or empty = all pending), plus single-message
`POST /trips/:id/messages/:messageId/delivered|read`. Read implies delivered.
WS equivalents: send `{type:'chat.delivered'|'chat.read', trip_id, message_ids}`.
Receipts broadcast to the trip room as `{type:'chat.receipt', receipt, by_role,
message_ids, messages}`. The sender receipting his own message →
`409 cannot_receipt_own_message`.

### 4. Scheduled trips — `POST /api/v1/trips/scheduled` (or `scheduled_at` on `POST /trips`)
Same body as trip creation plus `scheduled_at` (aliases `scheduled_for`,
`pickup_at`, `dispatch_at`): future only (`400 scheduled_at_in_past`), at most
30 days ahead (`400 scheduled_at_too_far`). The trip is stored `requested`
with `is_scheduled:true`, `scheduled_status:'scheduled'`, `dispatch_at`, and
is **never offered before its time**; the sweeper dispatches it automatically
when the time comes (persisted, restart-safe), WS `trip.scheduled_dispatched`
+ rider push. `GET /api/v1/trips/scheduled` lists my upcoming bookings
(admin: all); `GET /trips?status=scheduled` works too.
`POST /trips/:id/reschedule { scheduled_at }` moves a still-scheduled booking
(rider only, before dispatch). Cancel works as usual.

### 6. Weekly earnings report + subscription reminder data — captain token
`GET /api/v1/drivers/me/weekly-report` (aliases `drivers/me/earnings/weekly`,
`/drivers/me/weekly-report`) → `{ weekly_report, earnings, rating_summary,
subscription, trips_count }`. `weekly_report` = last 7 calendar days (UTC):
`days[]` day-by-day `{date, trips, total_egp}`, `trips`, `total_egp`,
`avg_per_trip_egp`, `avg_per_day_egp`, `by_kind[]`, `best_day`,
`previous_week`, `change_egp`, `change_percent`, `captain_cancels`.
`subscription` — see **Offers** below for the full view (free first month,
monthly price, enforcement, eligibility). Admin renewal:
`POST /api/v1/admin/drivers/:id/subscription` `{ months:1 }` / `{ days }` /
`{ expires_at }` / `{ free_month:true }`;
`GET /api/v1/admin/subscription-reminders` lists captains needing a reminder.

### 7. SOS — `POST /api/v1/sos` (alias `/sos`) — rider or captain token
Body `{ lat, lng, trip_id?, message? }`. Location falls back to the captain's
last GPS / the trip pickup; none available → `400 sos_location_required`
(never invented). The alert is stored (`sos_alerts`, status `active`) and
pushed to **every connected admin socket instantly**
(`{type:'sos.alert', sos}` incl. `subject_phone` for call-back, admin-only)
plus an admin push log entry. Repeat presses within 60s update the same
active alert (`200, deduped:true`). `GET /api/v1/sos/mine` = my alerts.
Admin: `GET /api/v1/admin/sos?status=active|acknowledged|resolved`,
`POST /api/v1/admin/sos/:id/ack`, `POST /api/v1/admin/sos/:id/resolve`.

### 8. Rolling rating (recent trips)
`rating` is now the average of the captain's **most recent 20** rated trips
(his current form), everywhere it appears (driver view, ratings endpoint,
rating response). Summaries also carry `rating_recent`, `rating_recent_count`,
`rating_window:20`, `rating_all_time`, `rating_count` (all-time count).
Stored `drivers.rating` is recomputed on each new rating and once at boot.

## Offers — captain free first month + rider 3 free trips (Saleh)

Two offers, each with its own global admin switch:
`captain_free_month` and `rider_free_trips`. Current state is in
`GET /api/v1/app-config` → `offers` (and `config.offers`), and in
`GET /api/v1/offers/mine` (own token) with the caller's own
`subscription` (captain) or `free_trips` (rider).

### Device binding (anti-abuse)
The apps send `device_id` (Android ID) as body field `device_id`
(alias `android_id`) or header `X-Device-Id` on register / login /
status / trip creation / captain online, or explicitly:
`POST /api/v1/offers/device { device_id }` (aliases
`/riders/me/device`, `/drivers/me/device`, own token).
Invalid → `400 device_id_invalid`. Only SHA-256 hashes of
device+phone+account are stored, in an eligibility identity that
**survives account deletion and reinstall**: a new account on the same
device or phone gets **no new freebie** — a rider inherits the old
period/counter, a captain inherits the already-used free month (same
expiry). Every device ever bound stays bound. Without a `device_id`
nothing is granted (`pending_device`); the grant lands when the device
first binds. **Honest limits:** MAC/IP are not used (randomised MACs,
shared/NAT IPs); Android ID changes on factory reset / new user profile
/ different signing key and can be spoofed on rooted/emulator devices
(no Play Integrity verification); a new phone + new SIM is a new
identity; a shared family device shares ONE eligibility (admin
per-person reset fixes that case).

### Captain: first month free, then monthly admin-set price
Approval of a device-bound eligible captain grants **1 calendar month
free** (`plan:'free_first_month'`, `amount_egp:0`). After that the
monthly price is the admin-set app-config
`captain.subscription_amount_egp` (`null` = not set yet, never invented).
`subscription` view (captain self/admin only, never rider-facing):
`{ status:'none'|'active'|'expiring_soon'|'expired'|'paused'|
'ineligible'|'disabled'|'offer_stopped', plan, is_free, started_at,
expires_at, amount_egp, monthly_amount_egp, price_set, days_left,
reminder, eligibility:{ device_bound, offer_enabled, person_disabled,
free_month_granted, eligible_for_free_month, reason },
enforcement:{ blocked, reason } }`.
Enforcement: once a monthly price > 0 is set, a captain without a live
subscription (free or paid) cannot go online (`403
subscription_required|subscription_expired|subscription_paused|
subscription_disabled_by_admin`), is not counted in availability and
receives no offers; an in-progress trip always completes. Before a
price is set, an expired free month is grace
(`enforcement.reason:'price_not_set_grace'`); an expired paid/admin
period still blocks. Admin renewal
`POST /api/v1/admin/drivers/:id/subscription`:
`{ months:1 }` (calendar month from max(now, expiry), amount snapshots
the monthly price), `{ days }`, `{ expires_at }`, optional
`amount_egp` override, or `{ free_month:true }` explicit grant
(consumes eligibility). `GET .../subscription` reads it back.

### Rider: 3 free ride trips every 6 months
Device-bound registration grants a 6-calendar-month period with
`free_trips { status:'active'|'exhausted'|'pending_device'|
'pending_grant'|'ineligible'|'disabled'|'offer_stopped', total, used,
reserved, remaining, period_started_at, period_ends_at, can_use_now,
message_ar }` (in rider view, register/login, `riders/me/status`,
`auth/me`, trip create/cancel/progress responses). Periods renew every
6 months from the original anchor; unused trips expire, never
accumulate. Free trips apply to **individual ride trips only**
(`kind:'ride'`, incl. scheduled/voice) — not orders, shipping or shared
seats (`use_free_trip:true` there → `400 free_trip_not_for_kind`).
Trip creation applies one automatically when available;
`use_free_trip:false` pays normally and preserves it;
`use_free_trip:true` with none left → `409 free_trip_unavailable`.
A free trip and a discount coupon never stack on one ride (see Coupons):
explicitly asking for both → `400 free_trip_and_coupon_conflict`, and a
coupon alone suppresses the automatic free trip (preserved, not burned).
The trip's `fare`/`amount_due_egp` is honestly **0**, with
`original_fare_egp` and `discount_egp` kept visible to rider, captain
and admin; captain earnings count the trip at 0 EGP (no compensation
is invented). Lifecycle: **reserved** at booking (scheduled too),
**consumed** on completion, **released** back on cancel / `no_driver`
(retry-offer re-reserves if still available, else restores the original
fare). Changing destination re-prices the original/discount, fare stays
0. A trip reserved in a previous period never eats the new period.

### Admin offer controls
- `GET /api/v1/admin/offers` → `{ offers, counts }` (both switches,
  price, identities/granted/disabled/reserved/consumed counts).
- Global stop / re-enable **per offer**:
  `POST /api/v1/admin/offers/:offer/stop|enable|disable|toggle`
  (`:offer` = `captain_free_month`|`rider_free_trips`, toggle takes
  `{ enabled }`, optional `{ reason }`). Stopping freezes existing
  periods/free months — on re-enable they shift by the stopped
  duration; already-reserved free trips are honoured; no new grants
  while stopped (they land on next contact after re-enable).
- Reset **all** eligibility for one offer (or `all`):
  `POST /api/v1/admin/offers/reset-all { offer, confirm:true, reason? }`
  (alias `POST /api/v1/admin/offers/:offer/reset-all`). Without
  `confirm:true` → `400 confirmation_required`. Forgets every
  device/phone/account binding for that offer, clears current benefits,
  releases reserved free trips restoring their fares, then regrants
  fresh to device-bound riders / approved device-bound captains (one
  eligibility per shared device — first account wins). Paid captain
  subscriptions are untouched.
- Per-person: rider `POST /api/v1/admin/riders/:id/free-trips/
  disable|enable|reset|reset-period|adjust` (`adjust` takes one of
  `{ remaining, used, add }`; `reset` = eligibility reset + fresh grant,
  `{ grant:false }` to only forget) and
  `GET /api/v1/admin/riders/:id/free-trips`; captain
  `POST /api/v1/admin/drivers/:id/free-month/disable|enable|reset`
  (aliases under `.../eligibility/...`). Disable freezes that person's
  period/free month (shifts on enable; a person-disabled captain is
  blocked from work until re-enabled or paid). Reset grants that person
  his own eligibility even on a shared device, leaving the other
  person's untouched.
- Lookup: `GET /api/v1/admin/offers/eligibility?phone=|device_id=` →
  who holds the eligibility (hashes/fingerprint prefix only, never the
  raw device id).
- Audit: `GET /api/v1/admin/offers/audit?limit=&offer=&account_id=&event=`
  — every grant, reservation, consumption, release, device conflict,
  period renewal and admin control, with actor + reason; admin actions
  are also mirrored into `GET /api/v1/admin/audit` as `offers.*`.
  Admin driver/rider views carry `offer:{ identity, device_bound,
  device_fingerprint }`.


## Microbus lines (Saleh's redesign — defined line, seat booking)

A microbus is a vehicle with a DEFINED LINE (`src/microbus.js`), not a
free-form shared ride. The captain (approved, microbus vehicle) or the
admin for him defines: route from->to, named stops along the road
(`stops:[{name,lat,lng}]`, endpoints are stops too), seat `capacity`
(e.g. 14), and `departure_rule`: `when_full` | `time` | `either`
(`departure_time` "HH:MM" Africa/Cairo for the timed rules). Each line
has one current run: `boarding -> departed -> arrived` (or
`cancelled`); `reopen` starts the next boarding run. A run departs
automatically when its seats fill (when_full/either), at its time when
it has riders (an empty timed run rolls to the next day), or by the
captain/admin `depart`. On departure every booked rider gets WS
`microbus.departed` with «الميكروباص اتحرك»; captain
`POST .../location` emits `microbus.location` (live lat/lng +
progress_km/pct + next_stop) to booked riders, the captain and admins.
`microbus.line_updated` broadcasts seat changes; `microbus.arrived` /
`microbus.cancelled` close the loop. Cash on boarding; no phones cross
between rider and captain.

Fare is PER PERSON by travelled distance from the admin fare table
(`GET /api/v1/microbus/fares`, `PUT /api/v1/admin/microbus/fares`
`{bands:[{min_km,max_km|null,fare_egp}]}` contiguous from 0, only the
last band open-ended; seeded defaults include 4-6km=10 EGP/person).
Distance is along the stop polyline between pickup and dropoff stops.

- `GET /api/v1/microbus/lines?lat&lng&radius_km` — active
  boarding/departed lines passing near the point, nearest first, with
  stops, `seats_left` + «فاضل كام كرسي», nearest stop, expected pickup.
- `GET /api/v1/microbus/lines/:id`, `GET .../:id/quote?pickup_stop_index&dropoff_stop_index`
  — line view / distance + fare-per-person quote.
- `POST /api/v1/microbus/lines` (captain own; admin + `captain_id`),
  `PUT|DELETE /api/v1/microbus/lines/:id` (owner/admin; route edits
  blocked while riders are booked, delete is soft + cancels bookings).
- `POST /api/v1/microbus/lines/:id/book {seats,pickup_stop_index,dropoff_stop_index}`
  (rider) — atomic seat booking (BEGIN IMMEDIATE; concurrent requests
  can never overbook), one active booking per rider per run.
- `POST /api/v1/microbus/bookings/:id/cancel`, `GET /api/v1/microbus/bookings/mine`
  (rider; cancel only before departure).
- `GET /api/v1/microbus/lines/mine` (captain, with rider names, no
  phones), `GET /api/v1/admin/microbus/lines` (admin, all + fare bands).
- `POST /api/v1/microbus/lines/:id/depart|arrive|reopen|cancel-run`
  (owner/admin), `POST /api/v1/microbus/lines/:id/location {lat,lng}`
  (owning captain only).

## What is NOT real yet (honest stubs)

- **SMS/OTP**: `src/otp.js` logs only. No SMS is sent. Dev code `000000` works
  only with `ALLOW_DEV_OTP=true` (local pilot). A real provider is required
  before any real registration.
- **Push (FCM)**: `src/fcm.js` is a real FCM HTTP v1 sender, but it is a
  no-op until `FCM_*` env credentials exist AND the APKs carry
  `google-services.json` + `@capacitor/push-notifications`. Until then
  notifications are recorded in `notifications_log` (channel `stub`) and
  nothing reaches a closed app — never claimed otherwise.
- **Drivers**: real registration only — no demo/seeded drivers exist. Phone
  ownership is not yet verified by SMS (see OTP stub above); the verified
  badge is an admin decision. Documents are metadata only (no file upload).
- **Payments**: none. Cash only, by design.
- **Fares**: placeholders until the admin app sets them.
- **Ticket-price auto-update**: not connected — no stable official
  machine-readable source exists (see Ticket prices above); the admin
  edits metro/train prices manually and apps sync via WebSocket.
- **Travel offices / train prices**: empty until the admin adds real,
  documented entries. Nothing is seeded or invented.
