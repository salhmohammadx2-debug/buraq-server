// App-config: the admin's FIXED, SAFE remote controls over the rider and
// captain apps (Saleh's order: more options/controls from the admin app).
// There is NO arbitrary code/command execution here — only the known fields
// below, each validated per-field. Unknown keys are rejected, never stored.
//
// Storage: one row per top-level section in app_config (key + JSON value),
// merged over the code defaults, so a partial PUT updates only what it names
// and an old database with no rows behaves exactly as before this feature.
// Every admin update is written to admin_audit (who/action/payload/ts).
import { randomUUID } from 'node:crypto';
import { row, all, run, nowIso } from './db.js';
import { config } from './config.js';

export const MAINTENANCE_DEFAULT_MESSAGE =
  'التطبيق في صيانة دلوقتي، حاول تاني بعد شوية.';

// Defaults preserve current behavior exactly: every section on, no
// announcement, no maintenance, no support contacts invented (empty until
// the admin enters real ones), voice order on, unverified captains may be
// dispatched, subscription amount unset (null = «يُحدد عند الإطلاق»).
// offer_timeout_seconds defaults to the server's OFFER_TIMEOUT_MS (30s
// unless the deployment env says otherwise); once the admin sets it here,
// this value is what dispatch actually uses.
export function defaultAppConfig() {
  return {
    rider_sections: {
      rides: true, shipping: true, orders: true, shared: true,
      travel: true, metro: true, voice_order: true, chat: true,
      favorites: true,
    },
    captain_sections: { chat: true, vehicle_change: true, earnings: true },
    announcement: {
      rider: { enabled: false, text: '' },
      captain: { enabled: false, text: '' },
    },
    maintenance: {
      rider: { enabled: false, message: MAINTENANCE_DEFAULT_MESSAGE },
      captain: { enabled: false, message: MAINTENANCE_DEFAULT_MESSAGE },
    },
    support: { whatsapp_number: '201103036912', whatsapp_numbers: ['201103036912', '201275919311'], email: 'Salh.mohammadx2@gmail.com', emails: ['Salh.mohammadx2@gmail.com', 'salh.mohammed.x7@gmail.com'], website_url: '' }, // Saleh official support: 01103036912 + 01275919311
    texts: {
      greeting: 'أهلاً بيك في بُراق',
      about_short: 'بُراق — مشاوير محافظة قنا، بداية من مركز قوص. الدفع كاش فقط.',
      cash_notice: 'الدفع كاش فقط',
    },
    min_version: {
      rider: '', captain: '',
      update_message: 'في نسخة أحدث من التطبيق، حدّث عشان تكمل.',
    },
    captain: {
      offer_timeout_seconds: Math.round(config.offerTimeoutMs / 1000),
      subscription_amount_egp: null,
      verified_only_dispatch: false,
    },
    rider: { voice_order_enabled: true },
    // Full admin control over app UI features/theme (Saleh): every
    // feature on by default, Egypt-flag red accent + gold, normal font.
    ui: {
      rider: {
        quick_chips: true, fare_estimate: true, free_trip_toggle: true,
        discount_code: true, scheduled: true, sos: true, rating: true,
        search_mic: true,
      },
      captain: {
        weekly_report: true, peak_alerts: true, battery_saver: true,
        mode_rides: true, mode_orders: true, mode_shipping: true,
        mode_shared: true,
      },
      theme: { accent_color: '#d8232a', gold_color: '#c9a227', font_scale: 1 },
    },
    // Admin-announced server migration (Saleh: control stays with admin
    // only — no manual address field in rider/captain). Empty = no move.
    // Apps probe the new address and switch only if it answers as a
    // Buraq server; admin switches last via its own address setting.
    server_migration: { new_address: '' },
    // Saleh's pricing rules (2026-12-13): shared microbus total is
    // split among the passengers; shipping (tricycle/quarter-truck) is
    // priced by the vehicle owner quoting on cargo type/weight/distance,
    // never a fixed meter; orders: 20 EGP up to 1500 m, «كل كيلو زياده
    // فوق الكيلو ونص بـ 10» — price = base + max(0, meters-included)*0.01,
    // rounded to the nearest pound. Admin tunes base + included distance
    // + extra-per-km rate; extra-per-meter is derived.
    pricing: {
      orders: {
        base_egp: 20,
        included_distance_m: 1500,
        extra_per_km_egp: 10,
        round_to_egp: 1,
        description: 'الأوردرات: ٢٠ جنيه في حدود كيلو ونص (١٥٠٠ متر)، وكل كيلو زيادة فوق الكيلو ونص بـ١٠ جنيه، والتقريب لأقرب جنيه. أمثلة: ١٥٠٠ متر = ٢٠ جنيه، ٢٥٠٠ متر = ٣٠ جنيه، ٣٠٠٠ متر = ٣٥ جنيه، ٣٥٠٠ متر = ٤٠ جنيه.',
      },
      shared: {
        description: 'الميكروباص: سعر المركبة الكلي بيتوزع على الركاب، ومحدش يدفع السعر كله لوحده؛ نصيب الراكب بيقل كل ما المقاعد تتملى.',
      },
      shipping: {
        description: 'التروسيكل والربع نقل: التسعير لصاحب المركبة حسب نوع الحمولة ووزنها والمسافة؛ الكابتن يبعت عرضه والعميل يقبل أو يرفض، ومفيش سعر عدّاد ثابت نهائي.',
      },
    },
  };
}

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
function deepMerge(base, overlay) {
  const out = { ...base };
  for (const [k, v] of Object.entries(overlay || {})) {
    if (DANGEROUS_KEYS.has(k)) continue; // never merge prototype keys
    out[k] = isPlainObject(v) && isPlainObject(base[k])
      ? deepMerge(base[k], v) : v;
  }
  return out;
}

// Stored rows only (top-level key -> parsed JSON). Corrupt rows are ignored
// (defaults win) rather than crashing dispatch.
function storedSections() {
  const out = {};
  for (const r of all('SELECT key, value FROM app_config')) {
    try {
      const v = JSON.parse(r.value);
      if (isPlainObject(v) && !DANGEROUS_KEYS.has(r.key)) out[r.key] = v;
    } catch { /* ignore corrupt row */ }
  }
  return out;
}

export function getAppConfig() {
  const cfg = deepMerge(defaultAppConfig(), storedSections());
  // Keep primary/list in sync whichever the admin edited last.
  const stored = storedSections().support || {};
  if (Array.isArray(stored.whatsapp_numbers)) {
    cfg.support.whatsapp_number = stored.whatsapp_numbers[0] || '';
  } else if (typeof stored.whatsapp_number === 'string') {
    cfg.support.whatsapp_numbers = stored.whatsapp_number ? [stored.whatsapp_number] : [];
  }
  if (Array.isArray(stored.emails)) cfg.support.email = stored.emails[0] || '';
  else if (typeof stored.email === 'string') cfg.support.emails = stored.email ? [stored.email] : [];
  // Derived order fields, recomputed on every read so an admin edit can
  // never leave stale values: extra-per-meter from the extra-per-km rate.
  const ord = cfg.pricing.orders;
  const includedM = Number(ord.included_distance_m) > 0 ? Number(ord.included_distance_m) : 1500;
  const baseEgp = Number.isFinite(Number(ord.base_egp)) ? Number(ord.base_egp) : 20;
  const extraPerKm = Number.isFinite(Number(ord.extra_per_km_egp))
    && Number(ord.extra_per_km_egp) >= 0
    ? Number(ord.extra_per_km_egp) : 10;
  ord.included_distance_m = includedM;
  ord.base_egp = baseEgp;
  ord.extra_per_km_egp = +extraPerKm.toFixed(4);
  ord.per_km_egp = ord.extra_per_km_egp;
  ord.included_distance_km = +(includedM / 1000).toFixed(4);
  ord.base_distance_km = ord.included_distance_km;
  ord.extra_per_meter_egp = +(extraPerKm / 1000).toFixed(6);
  ord.per_meter_egp = ord.extra_per_meter_egp;
  return cfg;
}

export function appConfigUpdatedAt() {
  const r = row('SELECT MAX(updated_at) AS m FROM app_config');
  return r && r.m ? r.m : null;
}

export function appConfigPayload() {
  return { config: getAppConfig(), updated_at: appConfigUpdatedAt() };
}

// Dispatch offer window: the admin-set seconds once stored, otherwise the
// deployment env (OFFER_TIMEOUT_MS) exactly as before this feature.
export function offerTimeoutMs() {
  const stored = storedSections().captain;
  const secs = stored && stored.offer_timeout_seconds;
  if (Number.isInteger(secs) && secs >= 10 && secs <= 120) return secs * 1000;
  return config.offerTimeoutMs;
}

// ---------- validation ----------
// Schema of fixed controls. Leaf kinds: bool, text(max), whatsapp, https_url,
// version, offer_timeout, money_or_null, hex_color, number(min,max,error).
const SCHEMA = {
  rider_sections: { rides: 'bool', shipping: 'bool', orders: 'bool',
    shared: 'bool', travel: 'bool', metro: 'bool', voice_order: 'bool',
    chat: 'bool', favorites: 'bool' },
  captain_sections: { chat: 'bool', vehicle_change: 'bool', earnings: 'bool' },
  announcement: {
    rider: { enabled: 'bool', text: ['text', 500] },
    captain: { enabled: 'bool', text: ['text', 500] },
  },
  maintenance: {
    rider: { enabled: 'bool', message: ['text', 500] },
    captain: { enabled: 'bool', message: ['text', 500] },
  },
  support: { whatsapp_number: 'whatsapp', whatsapp_numbers: 'whatsapp_list', email: 'email', emails: 'email_list', website_url: 'https_url' },
  texts: { greeting: ['text', 200], about_short: ['text', 1000],
    cash_notice: ['text', 200] },
  min_version: { rider: 'version', captain: 'version',
    update_message: ['text', 500] },
  captain: { offer_timeout_seconds: 'offer_timeout',
    subscription_amount_egp: 'money_or_null',
    verified_only_dispatch: 'bool' },
  rider: { voice_order_enabled: 'bool' },
  ui: {
    rider: { quick_chips: 'bool', fare_estimate: 'bool',
      free_trip_toggle: 'bool', discount_code: 'bool', scheduled: 'bool',
      sos: 'bool', rating: 'bool', search_mic: 'bool' },
    captain: { weekly_report: 'bool', peak_alerts: 'bool',
      battery_saver: 'bool', mode_rides: 'bool', mode_orders: 'bool',
      mode_shipping: 'bool', mode_shared: 'bool' },
    theme: { accent_color: 'hex_color', gold_color: 'hex_color',
      font_scale: ['number', 0.85, 1.3, 'invalid_font_scale'] },
  },
  server_migration: { new_address: 'server_address' },
  pricing: {
    orders: {
      base_egp: ['number', 0, 100000, 'invalid_order_base_egp'],
      included_distance_m: ['number', 1, 100000, 'invalid_order_included_distance_m'],
      extra_per_km_egp: ['number', 0, 10000, 'invalid_order_extra_per_km_egp'],
      round_to_egp: ['number', 0.01, 100, 'invalid_order_round_to_egp'],
      description: ['text', 1000],
    },
    shared: { description: ['text', 1000] },
    shipping: { description: ['text', 1000] },
  },
};

function arabicDigitsToLatin(s) {
  return s.replace(/[٠-٩]/g, (c) => '٠١٢٣٤٥٦٧٨٩'.indexOf(c))
    .replace(/[۰-۹]/g, (c) => '۰۱۲۳۴۵۶۷۸۹'.indexOf(c));
}

// WhatsApp number, stored digits-only international (wa.me-ready):
// Egyptian mobile 01012345678 / +20 101 234 5678 -> "201012345678";
// other countries must carry their country code (+44…, 0044…).
// Empty string clears it. Landlines are rejected (no WhatsApp on them).
function normalizeWhatsapp(raw) {
  if (typeof raw !== 'string') return null;
  let v = arabicDigitsToLatin(raw).replace(/[\s\-()]/g, '');
  if (v === '') return '';
  if (v.startsWith('00')) v = '+' + v.slice(2);
  if (/^01[0125]\d{8}$/.test(v)) return '20' + v.slice(1);
  if (/^201[0125]\d{8}$/.test(v)) return v;
  if (/^\+[1-9]\d{6,14}$/.test(v)) return v.slice(1);
  return null;
}

// SSRF guard for admin-announced addresses / support URL: loopback,
// link-local (cloud metadata 169.254.169.254), CGNAT, reserved and
// internal-suffix hosts must never be announced to every phone (apps
// probe the migration address and then send it their tokens). RFC1918
// LAN stays allowed: the pilot server lives on Saleh's LAN and a LAN
// migration target is the intended use — but only the OWNER may announce
// one (enforced in server.js), never a helper.
export function isBlockedHost(hostname) {
  // Trailing-dot FQDNs resolve identically (localhost. == localhost) —
  // strip them before every suffix check or they bypass the guard.
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') ||
      h.endsWith('.local') || h.endsWith('.internal') ||
      h === 'metadata.google.internal' || h === 'instance-data' ||
      h.startsWith('metadata.') || h.startsWith('instance-data.')) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 0 || a === 127 || a >= 240) return true; // unspecified/loopback/reserved
    if (a === 169 && b === 254) return true; // link-local + cloud metadata
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT (incl. metadata)
    if (a === 192 && b === 0) return true;
    if (a === 198 && (b === 18 || b === 19 || b === 51)) return true;
    if (a === 203 && b === 0) return true; // TEST-NET-3
    return false; // RFC1918 + public allowed
  }
  if (h.includes(':')) { // IPv6 literal
    if (h === '::1' || h === '::') return true;
    if (/^fe[89ab]/.test(h)) return true; // link-local fe80::/10
    if (/^f[cd]/.test(h)) return true; // unique-local fc00::/7
    if (h.startsWith('ff')) return true; // multicast
    if (h.startsWith('2001:db8')) return true;
    // IPv4-mapped/compatible forms: URL normalises ::ffff:127.0.0.1 to
    // ::ffff:7f00:1, so decode the hex groups back to dotted IPv4 and
    // apply the IPv4 rules (::ffff:a9fe:a9fe == 169.254.169.254).
    const mapped = /^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
    if (mapped) {
      const hi = parseInt(mapped[1], 16), lo = parseInt(mapped[2], 16);
      return isBlockedHost(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    if (h.startsWith('::ffff:')) return isBlockedHost(h.slice(7));
    return false;
  }
  return false;
}
function validateLeaf(kind, value, path) {
  const bad = (error) => ({ error, field: path });
  if (Array.isArray(kind) && kind[0] === 'number') {
    // ['number', min, max, errorCode] — JSON number or Arabic-Indic digit
    // string, finite and inside [min, max]; stored rounded to 6 decimals
    // (the order extra-per-meter rate needs that precision).
    const n = typeof value === 'number' ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(arabicDigitsToLatin(value.trim())) : NaN;
    return Number.isFinite(n) && n >= kind[1] && n <= kind[2]
      ? { value: +n.toFixed(6) } : bad(kind[3]);
  }
  if (Array.isArray(kind)) { // ['text', max]
    if (typeof value !== 'string') return bad('invalid_text');
    const t = value.trim();
    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/.test(t)) {
      return bad('invalid_text');
    }
    if (t.length > kind[1]) return bad('text_too_long');
    return { value: t };
  }
  switch (kind) {
    case 'bool':
      return typeof value === 'boolean' ? { value } : bad('invalid_boolean');
    case 'hex_color':
      // #rrggbb only (no shorthand, alpha, names or rgb()); stored lowercase.
      return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value)
        ? { value: value.toLowerCase() } : bad('invalid_color');
    case 'whatsapp': {
      const n = normalizeWhatsapp(value);
      return n === null ? bad('invalid_whatsapp_number') : { value: n };
    }
    case 'whatsapp_list': {
      if (!Array.isArray(value) || value.length > 4) return bad('invalid_whatsapp_number');
      const out = [];
      for (const item of value) {
        const n = normalizeWhatsapp(item);
        if (!n) return bad('invalid_whatsapp_number');
        if (!out.includes(n)) out.push(n);
      }
      return { value: out };
    }
    case 'email': {
      if (typeof value !== 'string') return bad('invalid_email');
      const t = value.trim();
      if (t === '') return { value: '' };
      return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(t) && t.length <= 254
        ? { value: t } : bad('invalid_email');
    }
    case 'email_list': {
      if (!Array.isArray(value) || value.length > 4) return bad('invalid_email');
      const out = [];
      for (const item of value) {
        if (typeof item !== 'string') return bad('invalid_email');
        const t = item.trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(t) || t.length > 254) return bad('invalid_email');
        if (!out.includes(t)) out.push(t);
      }
      return { value: out };
    }
    case 'https_url': {
      if (typeof value !== 'string') return bad('invalid_website_url');
      const t = value.trim();
      if (t === '') return { value: '' };
      if (t.length > 500) return bad('invalid_website_url');
      let u;
      try { u = new URL(t); } catch { return bad('invalid_website_url'); }
      if (u.protocol !== 'https:' || u.username || u.password ||
          isBlockedHost(u.hostname) || !u.hostname.includes('.')) {
        return bad('invalid_website_url');
      }
      return { value: t };
    }
    case 'server_address': {
      // Origin only (http/https://host[:port]); empty clears. No
      // credentials, path, query or fragment — apps append /health etc.
      if (typeof value !== 'string') return bad('invalid_server_address');
      const t = value.trim().replace(/\/+$/, '');
      if (t === '') return { value: '' };
      if (t.length > 200) return bad('invalid_server_address');
      let u;
      try { u = new URL(t); } catch { return bad('invalid_server_address'); }
      if (!['http:', 'https:'].includes(u.protocol) || u.username ||
          u.password || u.pathname !== '/' || u.search || u.hash ||
          isBlockedHost(u.hostname) ||
          !(u.hostname.includes('.') ||
            /^\d{1,3}(\.\d{1,3}){3}$/.test(u.hostname) ||
            u.hostname.includes(':'))) {
        return bad('invalid_server_address');
      }
      return { value: u.origin };
    }
    case 'version': {
      if (typeof value !== 'string') return bad('invalid_version');
      const t = arabicDigitsToLatin(value.trim());
      if (t === '') return { value: '' };
      return /^\d+(\.\d+){1,3}$/.test(t) ? { value: t } : bad('invalid_version');
    }
    case 'offer_timeout':
      return Number.isInteger(value) && value >= 10 && value <= 120
        ? { value } : bad('invalid_offer_timeout_seconds');
    case 'money_or_null': {
      if (value === null || value === '') return { value: null };
      const n = typeof value === 'number' ? value
        : typeof value === 'string' ? Number(arabicDigitsToLatin(value.trim())) : NaN;
      return Number.isFinite(n) && n >= 0 && n <= 100000
        ? { value: +n.toFixed(2) } : bad('invalid_subscription_amount_egp');
    }
    default:
      return bad('unknown_config_key');
  }
}

// Validate a partial update against the schema; returns the cleaned partial
// (only known keys, normalised values) or { error, field }.
function validatePartial(schema, body, path) {
  const out = {};
  for (const [k, v] of Object.entries(body)) {
    const p = path ? `${path}.${k}` : k;
    if (!Object.prototype.hasOwnProperty.call(schema, k)) return { error: 'unknown_config_key', field: p };
    const spec = schema[k];
    if (isPlainObject(spec)) {
      if (!isPlainObject(v)) return { error: 'invalid_section', field: p };
      const sub = validatePartial(spec, v, p);
      if (sub.error) return sub;
      out[k] = sub.value;
    } else {
      const leaf = validateLeaf(spec, v, p);
      if (leaf.error) return leaf;
      out[k] = leaf.value;
    }
  }
  return { value: out };
}

// Leaf-level diff summary for the audit log (strings truncated).
function diffSummary(before, after, path = '', out = {}) {
  for (const [k, v] of Object.entries(after)) {
    const p = path ? `${path}.${k}` : k;
    if (isPlainObject(v)) diffSummary(before?.[k] || {}, v, p, out);
    else if (JSON.stringify(before?.[k]) !== JSON.stringify(v)) {
      const trunc = (x) => typeof x === 'string' && x.length > 200
        ? x.slice(0, 200) + '…' : x;
      out[p] = { from: trunc(before?.[k] ?? null), to: trunc(v) };
    }
  }
  return out;
}

// Apply a validated partial update: merge, check whole-config invariants,
// persist changed top-level sections, audit. Returns
// { config, updated_at, updated: [top-level keys], changes } or { error, field }.
export function updateAppConfig(body, who = 'admin') {
  if (!isPlainObject(body) || Object.keys(body).length === 0) {
    return { error: 'empty_update' };
  }
  const v = validatePartial(SCHEMA, body, '');
  if (v.error) return v;
  const before = getAppConfig();
  const after = deepMerge(before, v.value);
  // Primary WhatsApp and list stay in sync whichever was edited.
  if (v.value.support) {
    if (Array.isArray(v.value.support.whatsapp_numbers)) {
      after.support.whatsapp_number = v.value.support.whatsapp_numbers[0] || '';
    } else if (typeof v.value.support.whatsapp_number === 'string') {
      const n = v.value.support.whatsapp_number;
      after.support.whatsapp_numbers = n
        ? [n, ...(before.support.whatsapp_numbers || []).filter((x) => x !== n)]
        : [];
    }
    if (Array.isArray(v.value.support.emails)) {
      after.support.email = v.value.support.emails[0] || '';
    } else if (typeof v.value.support.email === 'string') {
      const e = v.value.support.email;
      after.support.emails = e
        ? [e, ...(before.support.emails || []).filter((x) => x !== e)] : [];
    }
  }
  // An enabled announcement with no text is a broken banner — reject the
  // whole update (nothing is stored) instead of showing an empty strip.
  for (const app of ['rider', 'captain']) {
    if (after.announcement[app].enabled && !after.announcement[app].text) {
      return { error: 'announcement_text_required',
        field: `announcement.${app}.text` };
    }
  }
  const updatedKeys = Object.keys(v.value);
  const ts = nowIso();
  for (const key of updatedKeys) {
    const section = JSON.parse(JSON.stringify(after[key]));
    // Derived order fields are recomputed on read, never stored stale.
    if (key === 'pricing' && section.orders) {
      for (const derived of ['included_distance_km', 'base_distance_km',
        'extra_per_meter_egp', 'per_meter_egp', 'per_km_egp']) {
        delete section.orders[derived];
      }
    }
    run(`INSERT INTO app_config (key, value, updated_at) VALUES (?,?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value,
           updated_at=excluded.updated_at`,
      key, JSON.stringify(section), ts);
  }
  const final = getAppConfig();
  const changes = diffSummary(before, final);
  logAdminAudit(who, 'app_config.update',
    { keys: updatedKeys, changes });
  return { config: final, updated_at: ts, updated: updatedKeys, changes };
}

// ---------- admin audit log ----------
export function logAdminAudit(who, action, payload) {
  run('INSERT INTO admin_audit (id, who, action, payload, ts) VALUES (?,?,?,?,?)',
    randomUUID(), who || 'admin', action, JSON.stringify(payload ?? {}), nowIso());
}

export function listAdminAudit(limit = 50) {
  const n = Math.min(200, Math.max(1, Math.floor(Number(limit)) || 50));
  return all('SELECT * FROM admin_audit ORDER BY ts DESC, rowid DESC LIMIT ?', n)
    .map((r) => {
      let payload = {};
      try { payload = JSON.parse(r.payload || '{}'); } catch { payload = {}; }
      return { id: r.id, who: r.who, action: r.action, payload, ts: r.ts };
    });
}
