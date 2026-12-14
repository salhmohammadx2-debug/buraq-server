// SMS provider (generic HTTP gateway) — owner-configured, honest by design.
//
// No provider is bundled and no SMS is ever faked: until the owner enters
// a real gateway (endpoint + API key + sender id) in the admin app — or
// sets SMS_ENDPOINT/SMS_API_KEY/SMS_SENDER in the server environment —
// smsStatus().active is false and OTP requests are refused with
// otp_provider_not_connected (dev OTP is a separate explicit switch).
//
// Generic HTTP contract (fits most Egyptian SMS gateways):
//   POST <endpoint>
//   Header: <key_header>: <key_prefix><api_key>   (default Authorization: Bearer …)
//   Body JSON: { "to": "+2010…", "sender": "BURAQ", "text": "…" }
//   A 2xx answer counts as sent, unless its JSON body says success:false
//   or carries an `error`. Gateways with a different body shape can use
//   body_template: a JSON string with {{to}} {{sender}} {{text}} {{code}}.
//   to_format: 'intl' (+20…) | 'intl_no_plus' (20…) | 'local' (01…).
//
// The API key is stored server-side only (admin_settings, owner-only
// endpoints, filtered out of the generic settings dump) and is only ever
// returned masked. It is never logged.
import { row, run, nowIso } from './db.js';
import { isBlockedHost } from './app-config.js';

const SETTINGS_KEY = 'sms_provider';

function envConfig(env = process.env) {
  if (!env.SMS_ENDPOINT && !env.SMS_API_KEY && !env.SMS_SENDER) return null;
  return {
    enabled: String(env.SMS_ENABLED ?? 'true').toLowerCase() !== 'false',
    endpoint: env.SMS_ENDPOINT || '',
    api_key: env.SMS_API_KEY || '',
    sender: env.SMS_SENDER || '',
    key_header: env.SMS_KEY_HEADER || 'Authorization',
    key_prefix: env.SMS_KEY_PREFIX ?? 'Bearer ',
    body_template: env.SMS_BODY_TEMPLATE || '',
    to_format: env.SMS_TO_FORMAT || 'intl',
    source: 'env',
  };
}

function storedConfig() {
  const r = row('SELECT value FROM admin_settings WHERE key=?', SETTINGS_KEY);
  if (!r) return null;
  try {
    const c = JSON.parse(r.value);
    return c && typeof c === 'object' ? { ...c, source: 'admin' } : null;
  } catch { return null; }
}

export function getSmsConfig(env = process.env) {
  const c = storedConfig() || envConfig(env);
  if (!c) return null;
  return {
    enabled: c.enabled !== false,
    endpoint: String(c.endpoint || ''),
    api_key: String(c.api_key || ''),
    sender: String(c.sender || ''),
    key_header: String(c.key_header || 'Authorization'),
    key_prefix: c.key_prefix === undefined ? 'Bearer ' : String(c.key_prefix),
    body_template: String(c.body_template || ''),
    to_format: ['intl', 'intl_no_plus', 'local'].includes(c.to_format) ? c.to_format : 'intl',
    source: c.source || 'admin',
  };
}

function missingOf(c) {
  if (!c) return ['endpoint', 'api_key', 'sender'];
  const m = [];
  if (!c.endpoint) m.push('endpoint');
  if (!c.api_key) m.push('api_key');
  if (!c.sender) m.push('sender');
  if (!c.enabled) m.push('enabled');
  return m;
}

export function maskKey(key) {
  if (!key) return '';
  return key.length <= 4 ? '••••' : `••••${key.slice(-4)}`;
}

// Public status: everything the admin UI needs, never the key itself.
export function smsStatus(env = process.env) {
  const c = getSmsConfig(env);
  const missing = missingOf(c);
  return {
    configured: !!c && !missing.filter((x) => x !== 'enabled').length,
    enabled: !!c && c.enabled,
    active: !!c && missing.length === 0,
    source: c ? c.source : null,
    endpoint: c ? c.endpoint : '',
    sender: c ? c.sender : '',
    key_set: !!(c && c.api_key),
    key_masked: c ? maskKey(c.api_key) : '',
    key_header: c ? c.key_header : 'Authorization',
    to_format: c ? c.to_format : 'intl',
    has_body_template: !!(c && c.body_template),
    missing,
  };
}

function validateEndpoint(endpoint) {
  let u;
  try { u = new URL(endpoint); } catch { return 'sms_endpoint_invalid'; }
  // An explicit loopback gateway (local pilot / fixture) stays allowed;
  // every other blocked host (metadata, link-local, internal suffixes,
  // trailing-dot and IPv4-mapped forms) is refused — the server POSTs
  // the API key to this URL, so it must never be an internal service.
  const local = ['127.0.0.1', 'localhost', '::1', '[::1]']
    .includes(u.hostname.toLowerCase());
  if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) {
    return 'sms_endpoint_must_be_https';
  }
  if (!local && isBlockedHost(u.hostname)) return 'sms_endpoint_invalid';
  if (u.username || u.password) return 'sms_endpoint_invalid';
  return null;
}

// Owner-only (enforced by the route). Merge semantics: an absent/empty
// api_key keeps the stored one (the UI only ever sees it masked);
// api_key:null clears it. Returns { status } or { error }.
export function setSmsConfig(patch = {}) {
  const cur = storedConfig() || {};
  const next = { ...cur };
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') return { error: 'sms_enabled_invalid' };
    next.enabled = patch.enabled;
  }
  for (const f of ['endpoint', 'sender', 'key_header', 'body_template']) {
    if (patch[f] !== undefined) {
      if (typeof patch[f] !== 'string' || patch[f].length > 2000) {
        return { error: `sms_${f}_invalid` };
      }
      next[f] = patch[f].trim();
    }
  }
  if (patch.key_prefix !== undefined) {
    if (typeof patch.key_prefix !== 'string' || patch.key_prefix.length > 50) {
      return { error: 'sms_key_prefix_invalid' };
    }
    next.key_prefix = patch.key_prefix;
  }
  if (patch.to_format !== undefined) {
    if (!['intl', 'intl_no_plus', 'local'].includes(patch.to_format)) {
      return { error: 'sms_to_format_invalid' };
    }
    next.to_format = patch.to_format;
  }
  if (patch.api_key === null) next.api_key = '';
  else if (patch.api_key !== undefined && patch.api_key !== '') {
    if (typeof patch.api_key !== 'string' || patch.api_key.length > 500) {
      return { error: 'sms_api_key_invalid' };
    }
    next.api_key = patch.api_key.trim();
  }
  if (next.endpoint) {
    const bad = validateEndpoint(next.endpoint);
    if (bad) return { error: bad };
  }
  if (next.sender && next.sender.length > 32) return { error: 'sms_sender_invalid' };
  if (next.key_header && !/^[A-Za-z0-9-]{1,64}$/.test(next.key_header)) {
    return { error: 'sms_key_header_invalid' };
  }
  if (next.body_template) {
    try { JSON.parse(next.body_template.replace(/\{\{\w+\}\}/g, 'x')); }
    catch { return { error: 'sms_body_template_invalid' }; }
  }
  delete next.source;
  run(`INSERT INTO admin_settings (key, value, updated_at) VALUES (?,?,?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
    SETTINGS_KEY, JSON.stringify(next), nowIso());
  return { status: smsStatus() };
}

export function formatPhoneForProvider(phone, toFormat) {
  const local = String(phone || ''); // normalised 01xxxxxxxxx
  if (toFormat === 'local') return local;
  const intl = `20${local.replace(/^0/, '')}`;
  return toFormat === 'intl_no_plus' ? intl : `+${intl}`;
}

export function buildSmsRequest(cfg, phone, text, code = '') {
  const to = formatPhoneForProvider(phone, cfg.to_format);
  let body;
  if (cfg.body_template) {
    const filled = cfg.body_template
      .replaceAll('{{to}}', JSON.stringify(to).slice(1, -1))
      .replaceAll('{{sender}}', JSON.stringify(cfg.sender).slice(1, -1))
      .replaceAll('{{text}}', JSON.stringify(text).slice(1, -1))
      .replaceAll('{{code}}', JSON.stringify(code).slice(1, -1));
    body = filled;
  } else {
    body = JSON.stringify({ to, sender: cfg.sender, text });
  }
  return {
    url: cfg.endpoint,
    options: {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [cfg.key_header || 'Authorization']: `${cfg.key_prefix ?? 'Bearer '}${cfg.api_key}`,
      },
      body,
    },
  };
}

// Send one SMS. Never throws, never claims success it did not see:
// { sent:true, provider_status } only on a 2xx without an error body.
export async function sendSms(phone, text, { code = '', fetch: fetchImpl, env } = {}) {
  const cfg = getSmsConfig(env);
  const missing = missingOf(cfg);
  if (!cfg || missing.length) {
    return { sent: false, reason: 'sms_not_configured', missing };
  }
  const bad = validateEndpoint(cfg.endpoint);
  if (bad) return { sent: false, reason: bad };
  const { url, options } = buildSmsRequest(cfg, phone, text, code);
  try {
    const res = await (fetchImpl || fetch)(url, {
      ...options,
      signal: AbortSignal.timeout(10000),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) return { sent: false, reason: `sms_provider_http_${res.status}` };
    if (data && (data.success === false || data.error)) {
      return { sent: false, reason: 'sms_provider_rejected' };
    }
    return { sent: true, provider_status: res.status };
  } catch (e) {
    return { sent: false, reason: e.name === 'TimeoutError' ? 'sms_provider_timeout' : 'sms_provider_unreachable' };
  }
}
