// FCM (Firebase Cloud Messaging) sender — env-configured scaffold.
//
// Honest by construction:
//  - With no FCM_* env configured this is a NO-OP: it logs that the push
//    was NOT sent and returns { configured:false, sent:0, ... }.
//    It never pretends a notification reached a closed app.
//  - With credentials configured it really sends through the FCM HTTP v1
//    API (OAuth2 service-account JWT -> access token -> messages:send),
//    one message per device token, and reports per-token results.
//
// Configuration (environment only — never commit credentials):
//   FCM_PROJECT_ID              Firebase project id (e.g. buraq-12345)
//   FCM_SERVICE_ACCOUNT_JSON    the service-account JSON itself, OR
//   FCM_SERVICE_ACCOUNT_PATH    path to the service-account JSON file, OR
//   FCM_CLIENT_EMAIL + FCM_PRIVATE_KEY   (private key with \n escapes ok)
// The Android apps additionally need google-services.json in the APK and
// the @capacitor/push-notifications plugin before a token can exist at all.
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';

export function fcmConfigFromEnv(env = process.env) {
  let sa = null;
  if (env.FCM_SERVICE_ACCOUNT_JSON) {
    try { sa = JSON.parse(env.FCM_SERVICE_ACCOUNT_JSON); } catch { sa = null; }
  } else if (env.FCM_SERVICE_ACCOUNT_PATH) {
    try { sa = JSON.parse(readFileSync(env.FCM_SERVICE_ACCOUNT_PATH, 'utf8')); } catch { sa = null; }
  }
  const projectId = env.FCM_PROJECT_ID || (sa && sa.project_id) || '';
  const clientEmail = env.FCM_CLIENT_EMAIL || (sa && sa.client_email) || '';
  let privateKey = env.FCM_PRIVATE_KEY || (sa && sa.private_key) || '';
  if (privateKey && privateKey.includes('\\n')) privateKey = privateKey.replace(/\\n/g, '\n');
  const configured = !!(projectId && clientEmail && privateKey);
  return { configured, projectId, clientEmail, privateKey };
}

export function fcmConfigured(env = process.env) {
  return fcmConfigFromEnv(env).configured;
}

// Admin-facing honest status: exactly which server-side pieces exist and
// which are missing. Never includes the private key or client email.
// Note: the server cannot see inside the installed APKs, so whether the
// apps carry google-services.json is reported as a requirement, not a fact.
export function fcmStatus(env = process.env) {
  const cfg = fcmConfigFromEnv(env);
  const missing = [];
  if (!cfg.projectId) missing.push('firebase_project_id');
  if (!cfg.clientEmail || !cfg.privateKey) missing.push('service_account');
  return {
    configured: cfg.configured,
    project_id: cfg.projectId || '',
    service_account_set: !!(cfg.clientEmail && cfg.privateKey),
    missing,
    app_requirements: [
      'google-services.json (com.saleh.buraq) inside the rider APK',
      'google-services.json (com.saleh.buraq.captain) inside the captain APK',
      'google-services.json (com.saleh.buraq.admin) inside the admin APK',
      '@capacitor/push-notifications plugin (already in all three APK projects)',
    ],
  };
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Service-account JWT for the Google OAuth2 token exchange (RS256).
export function buildServiceAccountJwt(cfg, nowSec = Math.floor(Date.now() / 1000)) {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(JSON.stringify({
    iss: cfg.clientEmail,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: nowSec,
    exp: nowSec + 3600,
  }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${claims}`);
  const signature = b64url(signer.sign(cfg.privateKey));
  return `${header}.${claims}.${signature}`;
}

let cachedToken = null; // { value, expiresAt }
async function accessToken(cfg, fetchImpl) {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60000) return cachedToken.value;
  const res = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: buildServiceAccountJwt(cfg),
    }).toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`fcm_oauth_failed_${res.status}`);
  }
  cachedToken = { value: data.access_token, expiresAt: Date.now() + (data.expires_in || 3600) * 1000 };
  return cachedToken.value;
}

export function buildFcmMessage(token, { title, body, data = {} }) {
  const strData = {};
  for (const [k, v] of Object.entries(data || {})) {
    if (v !== undefined && v !== null) strData[k] = String(v);
  }
  return {
    message: {
      token,
      notification: { title: String(title || ''), body: String(body || '') },
      data: strData,
      android: {
        priority: 'high',
        notification: { sound: 'default', channel_id: 'buraq_trips' },
      },
    },
  };
}

// Send to device tokens. deps.fetch / deps.env are injectable for tests.
// Returns { configured, sent, failed, skipped, results:[{token, ok, error?}] }.
export async function sendFcmToTokens(tokens, payload, deps = {}) {
  const list = [...new Set((tokens || []).filter(Boolean))];
  const cfg = deps.config || fcmConfigFromEnv(deps.env || process.env);
  if (!cfg.configured) {
    console.log(`[fcm] NOT SENT (${list.length} token(s)) — FCM not configured ` +
      '(set FCM_PROJECT_ID + FCM_SERVICE_ACCOUNT_JSON/PATH). Closed-app push is off.');
    return { configured: false, sent: 0, failed: 0, skipped: list.length,
      reason: 'fcm_not_configured', results: [] };
  }
  if (!list.length) {
    return { configured: true, sent: 0, failed: 0, skipped: 0, reason: 'no_tokens', results: [] };
  }
  const fetchImpl = deps.fetch || fetch;
  let token;
  try {
    token = await accessToken(cfg, fetchImpl);
  } catch (e) {
    console.log(`[fcm] NOT SENT — OAuth failed: ${e.message}`);
    return { configured: true, sent: 0, failed: list.length, skipped: 0,
      reason: e.message, results: list.map((t) => ({ token: t, ok: false, error: e.message })) };
  }
  const url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(cfg.projectId)}/messages:send`;
  const results = [];
  for (const deviceToken of list) {
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(buildFcmMessage(deviceToken, payload)),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) results.push({ token: deviceToken, ok: true, name: data.name || '' });
      else results.push({ token: deviceToken, ok: false,
        error: (data.error && (data.error.status || data.error.message)) || `http_${res.status}` });
    } catch (e) {
      results.push({ token: deviceToken, ok: false, error: e.message });
    }
  }
  const sent = results.filter((r) => r.ok).length;
  console.log(`[fcm] sent ${sent}/${list.length} — ${payload.title}`);
  return { configured: true, sent, failed: list.length - sent, skipped: 0, results };
}
