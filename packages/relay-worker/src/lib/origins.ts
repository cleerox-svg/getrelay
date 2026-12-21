import type { Env } from '../env';

// Origins allowed to make credentialed CORS requests to the API. APP_URL is
// the deployed PWA (and the origin of both Capacitor shells in production,
// which load it via server.url); the localhost entries are the Vite and
// wrangler dev servers. Outside production (no AUTH_COOKIE_DOMAIN) LAN IPs
// are allowed too, for on-device testing.
export function isAllowedCorsOrigin(env: Env, origin: string | null | undefined): boolean {
  if (!origin) return false;
  const allowed = new Set([env.APP_URL, 'http://localhost:5173', 'http://localhost:8787']);
  if (allowed.has(origin)) return true;
  return (
    !env.AUTH_COOKIE_DOMAIN &&
    DEV_LAN_ORIGIN.test(origin)
  );
}

// A private (RFC 1918) IPv4 origin with an optional port, anchored at both
// ends so a lookalike host such as `https://10.evil.com` does not match.
const DEV_LAN_ORIGIN =
  /^https?:\/\/(?:192\.168\.\d{1,3}\.\d{1,3}|10(?:\.\d{1,3}){3}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})(?::\d+)?$/;

// Origins a Capacitor 6 WebView uses when it serves the bundled web assets
// instead of a remote server.url: Android `https://localhost` (androidScheme
// default), iOS `capacitor://localhost` (iosScheme default).
const NATIVE_APP_ORIGINS = new Set(['capacitor://localhost', 'https://localhost']);

// Origins allowed to open the /ws WebSocket. Browsers do not apply CORS to
// WebSocket upgrades but always send Origin, so this check is what stops a
// third-party page from riding the session cookie into a live socket
// (cross-site WebSocket hijacking). A request with no Origin is refused:
// every client of /ws is a browser or WebView.
export function isAllowedWsOrigin(env: Env, origin: string | null | undefined): boolean {
  if (!origin) return false;
  return isAllowedCorsOrigin(env, origin) || NATIVE_APP_ORIGINS.has(origin);
}

// Guard for POST routes that set (or clear) the session cookie. Returns null
// when the request may proceed, else the status + error code to answer with.
//
// Login CSRF: a cross-site `<form enctype="text/plain">` can POST a
// JSON-shaped body without a preflight, and a top-level form navigation
// accepts the Set-Cookie in the response. Requiring the exact
// `application/json` media type means a browser can only send this request
// through fetch/XHR, which forces a CORS preflight; requiring an allowlisted
// Origin rejects it outright even if a preflight were somehow skipped.
// Every legitimate caller is the PWA or a Capacitor WebView using fetch
// against the separate API origin, so Origin is always sent; a request
// without one is refused.
export function cookieAuthPostRejection(
  env: Env,
  request: Request,
): { status: 403 | 415; error: string } | null {
  if (!isAllowedWsOrigin(env, request.headers.get('Origin'))) {
    return { status: 403, error: 'forbidden_origin' };
  }
  const mediaType = (request.headers.get('Content-Type') ?? '').split(';')[0]?.trim().toLowerCase();
  if (mediaType !== 'application/json') {
    return { status: 415, error: 'unsupported_media_type' };
  }
  return null;
}
