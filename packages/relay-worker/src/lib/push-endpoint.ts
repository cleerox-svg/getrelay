// Allowlist for Web Push subscription endpoints.
//
// A subscription endpoint is a URL the browser's push service hands the PWA,
// which the UI then POSTs to /me/push/subscribe. The worker later POSTs the
// encrypted payload to that URL, so an unchecked endpoint lets any signed-in
// user point the worker at an arbitrary host (SSRF). Only the push services
// real browsers use are accepted:
//   - fcm.googleapis.com                Chrome, Edge (Chromium), Opera, Samsung
//   - updates.push.services.mozilla.com Firefox
//   - web.push.apple.com / *.push.apple.com   Safari (macOS, iOS PWA)
//   - *.notify.windows.com              legacy Edge / Windows (WNS)
// The URL must be https, carry no userinfo and use the default port.

const EXACT_HOSTS = new Set([
  'fcm.googleapis.com',
  'updates.push.services.mozilla.com',
  'web.push.apple.com',
]);

const HOST_SUFFIXES = ['.push.apple.com', '.notify.windows.com'];

// Real endpoints are well under 1 KB; cap what we store and fetch.
export const MAX_PUSH_ENDPOINT_LENGTH = 2048;

export function isAllowedPushEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== 'string') return false;
  if (endpoint.length === 0 || endpoint.length > MAX_PUSH_ENDPOINT_LENGTH) return false;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.username !== '' || url.password !== '') return false;
  // URL normalizes an explicit :443 on https to '', so '' is the only
  // accepted value.
  if (url.port !== '') return false;
  const host = url.hostname.toLowerCase();
  if (EXACT_HOSTS.has(host)) return true;
  return HOST_SUFFIXES.some((suffix) => {
    if (!host.endsWith(suffix)) return false;
    const label = host.slice(0, -suffix.length);
    // One or more DNS labels before the suffix, nothing empty or odd.
    return /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(label);
  });
}
