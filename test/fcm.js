// FCM scaffold test: env-configured sender + device-token registration.
//  - Unconfigured FCM is an honest no-op (sent:0, never faked).
//  - Configured FCM really calls OAuth + messages:send (fetch is mocked
//    here; the JWT is really signed and verified with a throwaway key).
//  - POST /api/v1/push/tokens requires the captain's/rider's own token;
//    the subject comes from auth, a body mismatch is refused, a token
//    moves between accounts, and DELETE unregisters it.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, createVerify } from 'node:crypto';
import {
  fcmConfigFromEnv, fcmConfigured, buildFcmMessage,
  buildServiceAccountJwt, sendFcmToTokens,
} from '../src/fcm.js';

let pass = 0, fail = 0;
function check(name, ok, extra = '') {
  if (ok) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function unit() {
  console.log('FCM unit checks');
  check('unconfigured env -> not configured', fcmConfigured({}) === false);
  check('partial env -> not configured',
    fcmConfigured({ FCM_PROJECT_ID: 'x' }) === false);
  const sa = { project_id: 'buraq-test', client_email: 'svc@buraq-test.iam.gserviceaccount.com',
    private_key: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n' };
  const cfg = fcmConfigFromEnv({ FCM_SERVICE_ACCOUNT_JSON: JSON.stringify(sa) });
  check('service-account JSON configures FCM', cfg.configured && cfg.projectId === 'buraq-test');
  const cfg2 = fcmConfigFromEnv({ FCM_PROJECT_ID: 'p', FCM_CLIENT_EMAIL: 'e@x',
    FCM_PRIVATE_KEY: 'line1\\nline2' });
  check('email+key env configures FCM, \\n unescaped',
    cfg2.configured && cfg2.privateKey === 'line1\nline2');
  check('bad JSON env -> not configured (no crash)',
    fcmConfigured({ FCM_SERVICE_ACCOUNT_JSON: '{nope' }) === false);

  const noop = await sendFcmToTokens(['tok1', 'tok2'], { title: 't', body: 'b' }, { env: {} });
  check('unconfigured send is honest no-op',
    noop.configured === false && noop.sent === 0 && noop.skipped === 2 &&
    noop.reason === 'fcm_not_configured', JSON.stringify(noop));

  const msg = buildFcmMessage('tok', { title: 'طلب جديد', body: 'في منطقتك',
    data: { trip_id: 'abc', n: 3, skip: null } });
  check('message shape: token+notification+string data+high priority',
    msg.message.token === 'tok' && msg.message.notification.title === 'طلب جديد' &&
    msg.message.data.trip_id === 'abc' && msg.message.data.n === '3' &&
    !('skip' in msg.message.data) && msg.message.android.priority === 'high');

  // Real RS256 JWT, verified against the public half.
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const fullCfg = { configured: true, projectId: 'buraq-test',
    clientEmail: 'svc@buraq-test.iam.gserviceaccount.com', privateKey: pem };
  const jwt = buildServiceAccountJwt(fullCfg, 1700000000);
  const [h, c, sig] = jwt.split('.');
  const verifier = createVerify('RSA-SHA256');
  verifier.update(`${h}.${c}`);
  const sigOk = verifier.verify(publicKey,
    Buffer.from(sig.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
  const claims = JSON.parse(Buffer.from(c.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString());
  check('service-account JWT is really RS256-signed', sigOk);
  check('JWT claims: iss/scope/aud/exp',
    claims.iss === fullCfg.clientEmail &&
    claims.scope.includes('firebase.messaging') &&
    claims.aud === 'https://oauth2.googleapis.com/token' &&
    claims.exp - claims.iat === 3600);

  // Configured send with mocked fetch: OAuth then one messages:send per token.
  const calls = [];
  const mockFetch = async (url, opts) => {
    calls.push({ url, opts });
    if (url.includes('oauth2.googleapis.com')) {
      return { ok: true, status: 200, json: async () => ({ access_token: 'ya29.test', expires_in: 3600 }) };
    }
    const body = JSON.parse(opts.body);
    if (body.message.token === 'bad-token') {
      return { ok: false, status: 404,
        json: async () => ({ error: { status: 'UNREGISTERED', message: 'gone' } }) };
    }
    return { ok: true, status: 200, json: async () => ({ name: 'projects/buraq-test/messages/1' }) };
  };
  const sent = await sendFcmToTokens(['good-token', 'bad-token', 'good-token'],
    { title: 'طلب جديد', body: 'ب' }, { config: fullCfg, fetch: mockFetch });
  check('configured send: dedupe + per-token results, failures honest',
    sent.configured === true && sent.sent === 1 && sent.failed === 1 &&
    sent.results.some((r) => !r.ok && r.error === 'UNREGISTERED'), JSON.stringify(sent));
  check('send hit the FCM v1 endpoint for the project',
    calls.some((x) => x.url === 'https://fcm.googleapis.com/v1/projects/buraq-test/messages:send' &&
      x.opts.headers.Authorization === 'Bearer ya29.test'));
}

async function integration() {
  console.log('FCM token-endpoint checks (real server, REQUIRE_AUTH=true)');
  const PORT = 34573;
  const BASE = `http://127.0.0.1:${PORT}`;
  const tmp = mkdtempSync(join(tmpdir(), 'buraq-fcm-test-'));
  const env = { ...process.env, PORT: String(PORT), DB_PATH: join(tmp, 'test.db'),
    REQUIRE_AUTH: 'true', ALLOW_DEV_OTP: 'false', REQUIRE_PASSWORD: 'false', ADMIN_TOKEN: 'test-admin-token' };
  delete env.FCM_PROJECT_ID; delete env.FCM_SERVICE_ACCOUNT_JSON;
  delete env.FCM_SERVICE_ACCOUNT_PATH; delete env.FCM_CLIENT_EMAIL; delete env.FCM_PRIVATE_KEY;
  const child = spawn('node', ['src/server.js'],
    { env, cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  const j = async (method, path, body, headers = {}) => {
    const r = await fetch(BASE + path, { method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = { _raw: text }; }
    return { status: r.status, data };
  };
  const bearer = (t) => ({ Authorization: `Bearer ${t}` });
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { up = (await fetch(BASE + '/health')).ok; } catch { /* not up yet */ }
      if (!up) await sleep(200);
    }
    check('server starts', up, logs.slice(-300));

    const rider = await j('POST', '/api/v1/auth/register', { name: 'راكب إشعارات', phone: '01022220001', password: 'rider-pass-123' });
    const riderH = bearer(rider.data.token);
    const cap = await j('POST', '/api/v1/drivers/register',
      { name: 'كابتن إشعارات', phone: '01022220002', password: 'captain-pass-123', vehicle_type: 'tuk-tuk', tier: 'unverified', documents: {} });
    const capH = bearer(cap.data.token);

    const noAuth = await j('POST', '/api/v1/push/tokens', { token: 'dev-1' });
    check('no token auth -> refused (401)', noAuth.status === 401, JSON.stringify(noAuth));
    const noTok = await j('POST', '/api/v1/push/tokens', {}, riderH);
    check('missing device token -> 400', noTok.status === 400 && noTok.data.error === 'token_required');
    const mismatch = await j('POST', '/api/v1/push/tokens',
      { token: 'dev-1', subject_id: cap.data.driver.id }, riderH);
    check('body subject mismatch -> 403', mismatch.status === 403 &&
      mismatch.data.error === 'push_token_subject_mismatch', JSON.stringify(mismatch));

    const reg1 = await j('POST', '/api/v1/push/tokens',
      { token: 'dev-1', platform: 'android' }, riderH);
    check('rider registers device token, fcm_configured=false honestly',
      reg1.status === 201 && reg1.data.stored === true && reg1.data.fcm_configured === false,
      JSON.stringify(reg1));
    const reg2 = await j('POST', '/api/v1/push/tokens', { token: 'dev-1' }, capH);
    check('same device token moves to the captain account', reg2.status === 201);
    const reg3 = await j('POST', '/api/v1/push/tokens', { token: 'dev-2' }, capH);
    check('captain registers a second device', reg3.status === 201);

    const del = await j('DELETE', '/api/v1/push/tokens', { token: 'dev-2' }, capH);
    check('captain unregisters one device', del.status === 200 && del.data.deleted === true);
    const delAll = await j('DELETE', '/api/v1/push/tokens', {}, capH);
    check('captain unregisters all devices', delAll.status === 200 && delAll.data.deleted === true);
  } finally {
    child.kill();
  }
}

await unit();
await integration();
console.log(`\nResult: ${pass} passed, ${fail} failed.`);
process.exitCode = fail ? 1 : 0;
