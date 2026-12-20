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
    /^https?:\/\/(?:192\.168|10|172\.(?:1[6-9]|2\d|3[01]))\./.test(origin)
  );
}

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
