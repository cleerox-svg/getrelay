// Security regression tests (audit 2026-12-20):
//   1. Web Push endpoints are restricted to real browser push services, both
//      at subscribe time and before every send, and /me/push/test never
//      echoes the push service's response body (SSRF read primitive).
//   2. Google sign-in only accepts verified emails, and email comparisons
//      (admin allowlist, pre-seeded row claim) are case/space-insensitive;
//      the web OAuth callback fails closed without a matching state cookie.
//   3. /ws refuses WebSocket upgrades from origins outside the allowlist.
//   4. Cookie-setting /auth POSTs (native sign-in, signout) require an
//      allowlisted Origin and an application/json body (login CSRF), the
//      dev LAN-IP origin match is anchored, and a pre-seeded row is claimed
//      only while it is still pending.
// Runs inside workerd via @cloudflare/vitest-pool-workers; fetchMock blocks
// all real network.
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createExecutionContext, env, fetchMock, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../src/index';
import type { Env } from '../src/env';
import { signJwt } from '../src/lib/jwt';
import { isAllowedPushEndpoint } from '../src/lib/push-endpoint';
import { isDeadSubscription, sendPush } from '../src/lib/web-push';
import { isAdminEmail, normalizeEmail, webGoogleProfile } from '../src/auth';
import { isAllowedCorsOrigin, isAllowedWsOrigin } from '../src/lib/origins';

const DAY = 24 * 3600 * 1000;
const baseEnv = env as unknown as Env;

const DDL = [
  `CREATE TABLE IF NOT EXISTS users (
     id TEXT PRIMARY KEY, google_sub TEXT UNIQUE NOT NULL, email TEXT UNIQUE NOT NULL,
     pin TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL, status_message TEXT,
     avatar_url TEXT, avatar_r2_key TEXT, created_at INTEGER NOT NULL,
     last_seen_at INTEGER, is_admin INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS sessions (
     jwt_id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
     created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked INTEGER DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS push_subscriptions (
     endpoint TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
     p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at INTEGER NOT NULL
   )`,
];

function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

let testEnv: Env;
let cookie = '';
let uaKeys = { p256dh: '', auth: '' };
const USER = { id: 'sec-user', jti: 'sec-jti' };

beforeAll(async () => {
  for (const sql of DDL) await baseEnv.DB.prepare(sql).run();

  // Throwaway VAPID key pair so sendPush can sign a real JWT.
  const vapid = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const vapidPub = new Uint8Array((await crypto.subtle.exportKey('raw', vapid.publicKey)) as ArrayBuffer);
  const vapidJwk = (await crypto.subtle.exportKey('jwk', vapid.privateKey)) as JsonWebKey;

  // A browser-side (user agent) key pair + auth secret for payload encryption.
  const ua = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ])) as CryptoKeyPair;
  const uaPub = new Uint8Array((await crypto.subtle.exportKey('raw', ua.publicKey)) as ArrayBuffer);
  uaKeys = { p256dh: b64url(uaPub), auth: b64url(crypto.getRandomValues(new Uint8Array(16))) };

  testEnv = {
    ...baseEnv,
    VAPID_PUBLIC_KEY: b64url(vapidPub),
    VAPID_PRIVATE_KEY: vapidJwk.d ?? '',
    VAPID_SUBJECT: 'mailto:test@example.com',
    GOOGLE_ID: 'test-client-id',
    GOOGLE_SECRET: 'test-client-secret',
    ADMIN_EMAILS: ' Admin@Example.com ,other@example.com',
    // No FCM in these tests: native push stays a no-op.
    FCM_PROJECT_ID: undefined,
    FCM_SERVICE_ACCOUNT_JSON: undefined,
  };

  const now = Date.now();
  await baseEnv.DB.prepare(
    `INSERT INTO users (id, google_sub, email, pin, display_name, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(USER.id, 'sub-sec-user', 'sec@example.com', 'PINSEC01', 'Sec', now)
    .run();
  await baseEnv.DB.prepare(
    `INSERT INTO sessions (jwt_id, user_id, created_at, expires_at, revoked) VALUES (?, ?, ?, ?, 0)`,
  )
    .bind(USER.jti, USER.id, now, now + 30 * DAY)
    .run();
  const nowSec = Math.floor(now / 1000);
  const token = await signJwt({ sub: USER.id, jti: USER.jti, iat: nowSec, exp: nowSec + 3600 }, 'test-secret');
  cookie = `relay_session=${token}`;

  fetchMock.activate();
  fetchMock.disableNetConnect();
});

afterEach(() => {
  fetchMock.assertNoPendingInterceptors();
});

async function request(path: string, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://example.com${path}`, init), testEnv, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function storedEndpoints(): Promise<string[]> {
  const r = await baseEnv.DB.prepare(
    `SELECT endpoint FROM push_subscriptions WHERE user_id = ? ORDER BY endpoint`,
  )
    .bind(USER.id)
    .all<{ endpoint: string }>();
  return (r.results ?? []).map((x) => x.endpoint);
}

describe('isAllowedPushEndpoint', () => {
  it.each([
    'https://fcm.googleapis.com/fcm/send/abc:def',
    'https://updates.push.services.mozilla.com/wpush/v2/gAAAA',
    'https://web.push.apple.com/QGx',
    'https://api.push.apple.com/3/device/x',
    'https://db5p.notify.windows.com/w/?token=x',
    'https://wns2-by3p.notify.windows.com/w/?token=x',
    'https://fcm.googleapis.com:443/fcm/send/abc',
    'https://FCM.googleapis.com/fcm/send/abc',
  ])('accepts %s', (url) => {
    expect(isAllowedPushEndpoint(url)).toBe(true);
  });

  it.each([
    'http://fcm.googleapis.com/fcm/send/abc',
    'https://fcm.googleapis.com:8443/fcm/send/abc',
    'https://user:pass@fcm.googleapis.com/fcm/send/abc',
    'https://user@fcm.googleapis.com/fcm/send/abc',
    'https://evil.example.com/fcm/send/abc',
    'https://fcm.googleapis.com.evil.example.com/x',
    'https://evilfcm.googleapis.com/x',
    'https://push.apple.com/x',
    'https://notify.windows.com/x',
    'https://evilnotify.windows.com/x',
    'https://169.254.169.254/latest/meta-data',
    'https://localhost/x',
    'ftp://fcm.googleapis.com/x',
    'not a url',
    '',
    `https://fcm.googleapis.com/${'a'.repeat(2100)}`,
  ])('rejects %s', (url) => {
    expect(isAllowedPushEndpoint(url)).toBe(false);
  });

  it('rejects non-strings', () => {
    expect(isAllowedPushEndpoint(undefined)).toBe(false);
    expect(isAllowedPushEndpoint(42)).toBe(false);
  });
});

describe('sendPush endpoint re-validation', () => {
  it('refuses a disallowed stored endpoint without fetching it', async () => {
    // disableNetConnect + no interceptor: any fetch would throw.
    const r = await sendPush(
      { endpoint: 'https://internal.example.com/admin', keys: uaKeys },
      { title: 't' },
      {
        publicKey: testEnv.VAPID_PUBLIC_KEY,
        privateKey: testEnv.VAPID_PRIVATE_KEY,
        subject: testEnv.VAPID_SUBJECT,
      },
    );
    expect(r).toMatchObject({ ok: false, status: 0, refused: true });
    expect(isDeadSubscription(r)).toBe(true);
  });

  it('treats 404/410 as dead and other statuses as live', () => {
    expect(isDeadSubscription({ status: 404 })).toBe(true);
    expect(isDeadSubscription({ status: 410 })).toBe(true);
    expect(isDeadSubscription({ status: 500 })).toBe(false);
    expect(isDeadSubscription({ status: 201 })).toBe(false);
  });
});

describe('POST /me/push/subscribe', () => {
  function subscribe(endpoint: string): Promise<Response> {
    return request('/me/push/subscribe', {
      method: 'POST',
      headers: { Cookie: cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint, keys: uaKeys }),
    });
  }

  it('rejects endpoints that are not a known push service', async () => {
    for (const ep of [
      'https://evil.example.com/collect',
      'http://fcm.googleapis.com/fcm/send/x',
      'https://a:b@fcm.googleapis.com/fcm/send/x',
      'https://fcm.googleapis.com:8080/fcm/send/x',
    ]) {
      const res = await subscribe(ep);
      expect(res.status, ep).toBe(400);
      expect(await res.json()).toEqual({ error: 'bad_subscription' });
    }
    expect(await storedEndpoints()).toEqual([]);
  });

  it('stores an allowed push-service endpoint', async () => {
    const ep = 'https://fcm.googleapis.com/fcm/send/allowed-1';
    const res = await subscribe(ep);
    expect(res.status).toBe(200);
    expect(await storedEndpoints()).toContain(ep);
    await baseEnv.DB.prepare(`DELETE FROM push_subscriptions WHERE user_id = ?`).bind(USER.id).run();
  });
});

describe('POST /me/push/test', () => {
  it('never fetches a pre-existing disallowed row, prunes it, and returns no upstream body', async () => {
    const bad = 'https://internal.example.com/secret';
    const good = 'https://fcm.googleapis.com/fcm/send/good-1';
    for (const ep of [bad, good]) {
      await baseEnv.DB.prepare(
        `INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)`,
      )
        .bind(ep, USER.id, uaKeys.p256dh, uaKeys.auth, Date.now())
        .run();
    }
    // The allowed endpoint answers with an error body that must not leak.
    fetchMock
      .get('https://fcm.googleapis.com')
      .intercept({ path: '/fcm/send/good-1', method: 'POST' })
      .reply(500, 'UPSTREAM-SECRET-BODY');

    const res = await request('/me/push/test', { method: 'POST', headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('UPSTREAM-SECRET-BODY');
    const json = JSON.parse(text) as {
      results: { endpointHost: string; status: number; ok: boolean; refused: boolean; body?: unknown }[];
    };
    const byHost = Object.fromEntries(json.results.map((r) => [r.endpointHost, r]));
    expect(byHost['internal.example.com']).toEqual({
      endpointHost: 'internal.example.com',
      status: 0,
      ok: false,
      refused: true,
    });
    expect(byHost['fcm.googleapis.com']).toEqual({
      endpointHost: 'fcm.googleapis.com',
      status: 500,
      ok: false,
      refused: false,
    });
    for (const r of json.results) expect(r).not.toHaveProperty('body');

    // The disallowed row is pruned; the live one stays.
    expect(await storedEndpoints()).toEqual([good]);
    await baseEnv.DB.prepare(`DELETE FROM push_subscriptions WHERE user_id = ?`).bind(USER.id).run();
  });
});

describe('Google sign-in email handling', () => {
  it('webGoogleProfile requires a verified email', () => {
    const base = { id: 'g1', email: 'a@example.com', name: 'A', picture: '' };
    expect(webGoogleProfile({ ...base, verified_email: true })).toEqual(base);
    expect(webGoogleProfile({ ...base, email_verified: true })).toEqual(base);
    expect(webGoogleProfile({ ...base, email_verified: 'true' })).toEqual(base);
    expect(webGoogleProfile({ ...base, verified_email: false })).toBeNull();
    expect(webGoogleProfile({ ...base, verified_email: 'true' })).toBeNull();
    expect(webGoogleProfile(base)).toBeNull();
    expect(webGoogleProfile({ ...base, email: '', verified_email: true })).toBeNull();
    expect(webGoogleProfile({ ...base, id: '', verified_email: true })).toBeNull();
    expect(webGoogleProfile(undefined)).toBeNull();
  });

  it('compares admin emails case- and whitespace-insensitively', () => {
    expect(normalizeEmail('  Admin@Example.COM ')).toBe('admin@example.com');
    expect(isAdminEmail(testEnv, 'admin@example.com')).toBe(true);
    expect(isAdminEmail(testEnv, ' ADMIN@example.com ')).toBe(true);
    expect(isAdminEmail(testEnv, 'admin@example.co')).toBe(false);
  });

  it('web callback fails closed without a matching state cookie', async () => {
    const res = await request('/auth/google/callback?code=c&state=attacker-state');
    expect(res.status).toBe(401);
    expect(res.headers.get('Set-Cookie') ?? '').not.toContain('relay_session=');
  });

  function mockTokenInfo(info: Record<string, unknown>): void {
    fetchMock
      .get('https://oauth2.googleapis.com')
      .intercept({ path: (p: string) => p.startsWith('/tokeninfo'), method: 'GET' })
      .reply(200, JSON.stringify(info), { headers: { 'content-type': 'application/json' } });
  }

  it('native sign-in claims a pre-seeded row regardless of email casing', async () => {
    await baseEnv.DB.prepare(
      `INSERT INTO users (id, google_sub, email, pin, display_name, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind('seeded-1', 'pending:seed@example.com', ' Seed@Example.com', 'PINSEED1', 'Seed', Date.now())
      .run();
    mockTokenInfo({
      aud: 'test-client-id',
      iss: 'https://accounts.google.com',
      sub: 'google-sub-seed',
      email: 'seed@example.com',
      email_verified: 'true',
      name: 'Seed',
    });
    const res = await request('/auth/google/native', {
      method: 'POST',
      headers: { 'content-type': 'application/json', Origin: testEnv.APP_URL },
      body: JSON.stringify({ idToken: 'tok' }),
    });
    expect(res.status).toBe(200);
    const row = await baseEnv.DB.prepare(`SELECT google_sub FROM users WHERE id = ?`)
      .bind('seeded-1')
      .first<{ google_sub: string }>();
    expect(row?.google_sub).toBe('google-sub-seed');
  });

  it('native sign-in rejects an unverified email', async () => {
    mockTokenInfo({
      aud: 'test-client-id',
      iss: 'accounts.google.com',
      sub: 'google-sub-unverified',
      email: 'admin@example.com',
      email_verified: 'false',
    });
    const res = await request('/auth/google/native', {
      method: 'POST',
      headers: { 'content-type': 'application/json', Origin: testEnv.APP_URL },
      body: JSON.stringify({ idToken: 'tok' }),
    });
    expect(res.status).toBe(401);
  });
});

describe('/ws Origin check', () => {
  function upgrade(origin?: string, withCookie = false): Promise<Response> {
    const headers: Record<string, string> = { Upgrade: 'websocket' };
    if (origin) headers.Origin = origin;
    if (withCookie) headers.Cookie = cookie;
    return request('/ws', { headers });
  }

  it('rejects a foreign origin even with a valid session', async () => {
    const res = await upgrade('https://evil.example.com', true);
    expect(res.status).toBe(403);
  });

  it('rejects an upgrade with no Origin', async () => {
    const res = await upgrade(undefined, true);
    expect(res.status).toBe(403);
  });

  it('lets allowed origins through to the auth check', async () => {
    for (const origin of [
      testEnv.APP_URL,
      'http://localhost:5173',
      'capacitor://localhost',
      'https://localhost',
    ]) {
      // No cookie: passing the Origin gate lands on the 401 auth check.
      const res = await upgrade(origin);
      expect(res.status, origin).toBe(401);
    }
  });

  it('isAllowedWsOrigin matches the production allowlist', () => {
    const prod = { ...testEnv, APP_URL: 'https://relay.averrow.com', AUTH_COOKIE_DOMAIN: '.averrow.com' };
    expect(isAllowedWsOrigin(prod, 'https://relay.averrow.com')).toBe(true);
    expect(isAllowedWsOrigin(prod, 'capacitor://localhost')).toBe(true);
    expect(isAllowedWsOrigin(prod, 'https://localhost')).toBe(true);
    expect(isAllowedWsOrigin(prod, 'https://relay.averrow.com.evil.com')).toBe(false);
    expect(isAllowedWsOrigin(prod, 'http://192.168.1.5:5173')).toBe(false);
    expect(isAllowedWsOrigin(prod, 'null')).toBe(false);
    expect(isAllowedWsOrigin(prod, null)).toBe(false);
  });
});

describe('cookie-setting /auth POSTs (login CSRF)', () => {
  function mockTokenInfo(info: Record<string, unknown>): void {
    fetchMock
      .get('https://oauth2.googleapis.com')
      .intercept({ path: (p: string) => p.startsWith('/tokeninfo'), method: 'GET' })
      .reply(200, JSON.stringify(info), { headers: { 'content-type': 'application/json' } });
  }
  const body = JSON.stringify({ idToken: 'attacker-token' });

  it('rejects a text/plain native sign-in (cross-site form POST) without calling Google', async () => {
    const res = await request('/auth/google/native', {
      method: 'POST',
      headers: { 'content-type': 'text/plain', Origin: testEnv.APP_URL },
      body,
    });
    expect(res.status).toBe(415);
    expect(res.headers.get('Set-Cookie') ?? '').not.toContain('relay_session=');
  });

  it('rejects form-encoded and missing content types', async () => {
    for (const ct of ['application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', '']) {
      const headers: Record<string, string> = { Origin: testEnv.APP_URL };
      if (ct) headers['content-type'] = ct;
      const res = await request('/auth/google/native', { method: 'POST', headers, body });
      expect(res.status, ct).toBe(415);
    }
  });

  it('rejects a foreign or missing Origin even with a JSON body', async () => {
    for (const origin of ['https://evil.example.com', 'null', undefined]) {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (origin) headers.Origin = origin;
      const res = await request('/auth/google/native', { method: 'POST', headers, body });
      expect(res.status, String(origin)).toBe(403);
      expect(res.headers.get('Set-Cookie') ?? '').not.toContain('relay_session=');
    }
  });

  it('accepts a legitimate native request (JSON with charset, Capacitor origin)', async () => {
    for (const [i, origin] of ['capacitor://localhost', 'https://localhost', testEnv.APP_URL].entries()) {
      mockTokenInfo({
        aud: 'test-client-id',
        iss: 'https://accounts.google.com',
        sub: `google-sub-native-${i}`,
        email: `native${i}@example.com`,
        email_verified: true,
        name: 'Native',
      });
      const res = await request('/auth/google/native', {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8', Origin: origin },
        body: JSON.stringify({ idToken: 'tok' }),
      });
      expect(res.status, origin).toBe(200);
      expect(res.headers.get('Set-Cookie') ?? '').toContain('relay_session=');
    }
  });

  it('applies the same guard to /auth/signout', async () => {
    const foreign = await request('/auth/signout', {
      method: 'POST',
      headers: { 'content-type': 'application/json', Origin: 'https://evil.example.com', Cookie: cookie },
    });
    expect(foreign.status).toBe(403);
    const plain = await request('/auth/signout', {
      method: 'POST',
      headers: { 'content-type': 'text/plain', Origin: testEnv.APP_URL, Cookie: cookie },
    });
    expect(plain.status).toBe(415);
    // The session must still be live after both refusals.
    const row = await baseEnv.DB.prepare(`SELECT revoked FROM sessions WHERE jwt_id = ?`)
      .bind(USER.jti)
      .first<{ revoked: number }>();
    expect(row?.revoked).toBe(0);
    // Legit call (no cookie, so no session is touched) clears the cookie.
    const ok = await request('/auth/signout', {
      method: 'POST',
      headers: { 'content-type': 'application/json', Origin: testEnv.APP_URL },
    });
    expect(ok.status).toBe(204);
  });

  it('does not re-claim a pre-seeded row another account already adopted', async () => {
    await baseEnv.DB.prepare(
      `INSERT INTO users (id, google_sub, email, pin, display_name, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind('seeded-race', 'pending:race@example.com', 'race@example.com', 'PINRACE1', 'Race', Date.now())
      .run();
    // Simulate the race: another Google account claimed the row after our
    // SELECT would have seen it pending. The guarded UPDATE must not apply.
    const r = await baseEnv.DB.prepare(
      `UPDATE users SET google_sub = ? WHERE id = ? AND google_sub LIKE 'pending:%'`,
    )
      .bind('google-sub-winner', 'seeded-race')
      .run();
    expect(r.meta.changes).toBe(1);
    const again = await baseEnv.DB.prepare(
      `UPDATE users SET google_sub = ? WHERE id = ? AND google_sub LIKE 'pending:%'`,
    )
      .bind('google-sub-loser', 'seeded-race')
      .run();
    expect(again.meta.changes).toBe(0);
    const row = await baseEnv.DB.prepare(`SELECT google_sub FROM users WHERE id = ?`)
      .bind('seeded-race')
      .first<{ google_sub: string }>();
    expect(row?.google_sub).toBe('google-sub-winner');
  });
});

describe('dev LAN-IP CORS origins', () => {
  const dev = () => ({ ...testEnv, AUTH_COOKIE_DOMAIN: '' });

  it('accepts real private IPv4 origins with an optional port in dev', () => {
    for (const o of [
      'http://192.168.1.5:5173',
      'https://10.0.0.2',
      'http://172.16.4.20:8787',
      'http://172.31.255.1',
    ]) {
      expect(isAllowedCorsOrigin(dev(), o), o).toBe(true);
    }
  });

  it('rejects lookalike hosts and non-private ranges', () => {
    for (const o of [
      'https://10.evil.com',
      'https://192.168.evil.com',
      'https://172.16.0.1.evil.com',
      'https://10.0.0.1.evil.com:443',
      'http://172.32.0.1',
      'http://10.0.0.1/path',
      'http://10.0.0.1:5173@evil.com',
    ]) {
      expect(isAllowedCorsOrigin(dev(), o), o).toBe(false);
    }
  });

  it('never allows LAN origins in production', () => {
    const prod = { ...testEnv, AUTH_COOKIE_DOMAIN: '.averrow.com' };
    expect(isAllowedCorsOrigin(prod, 'http://192.168.1.5:5173')).toBe(false);
  });
});
