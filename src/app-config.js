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
  };
}

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function deepMerge(base, overlay) {
  const out = { ...base };
  for (const [k, v] of Object.entries(overlay || {})) {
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
      if (isPlainObject(v)) out[r.key] = v;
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
// version, offer_timeout, money_or_null.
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

function validateLeaf(kind, value, path) {
  const bad = (error) => ({ error, field: path });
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
          !(u.hostname.includes('.') || u.hostname === 'localhost')) {
        return bad('invalid_website_url');
      }
      return { value: t };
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
  const changes = diffSummary(before, after);
  const updatedKeys = Object.keys(v.value);
  const ts = nowIso();
  for (const key of updatedKeys) {
    run(`INSERT INTO app_config (key, value, updated_at) VALUES (?,?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value,
           updated_at=excluded.updated_at`,
      key, JSON.stringify(after[key]), ts);
  }
  logAdminAudit(who, 'app_config.update',
    { keys: updatedKeys, changes });
  return { config: after, updated_at: ts, updated: updatedKeys, changes };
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
