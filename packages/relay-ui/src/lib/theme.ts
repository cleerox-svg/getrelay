export type ThemeMode = 'auto' | 'light' | 'dark';

/** Colour theme. `classic` is the original iOS look and keeps the
 *  Auto/Light/Dark mode switch; every other palette is built from the
 *  Averrow design system and implies its own mode. */
export type Palette = 'classic' | 'graphite' | 'navy' | 'violet' | 'lime' | 'daylight';

export interface PaletteInfo {
  id: Palette;
  name: string;
  /** Mode the palette forces; null = follow the user's ThemeMode (classic). */
  mode: 'light' | 'dark' | null;
  /** Page background (swatch + meta theme-color). Classic: null. */
  pageBg: string | null;
  /** Accent fill (swatch dot). */
  accent: string;
}

const CLASSIC: PaletteInfo = {
  id: 'classic',
  name: 'Default',
  mode: null,
  pageBg: null,
  accent: '#007AFF',
};

export const PALETTES: readonly PaletteInfo[] = [
  CLASSIC,
  { id: 'graphite', name: 'Graphite Indigo', mode: 'dark', pageBg: '#0a0b0e', accent: '#4c5cf8' },
  { id: 'navy', name: 'Navy Ops', mode: 'dark', pageBg: '#040915', accent: '#4c5cf8' },
  { id: 'violet', name: 'Violet Signal', mode: 'dark', pageBg: '#0b0b0e', accent: '#8f43f8' },
  { id: 'lime', name: 'Mono Lime', mode: 'dark', pageBg: '#0b0b09', accent: '#a0f814' },
  { id: 'daylight', name: 'Daylight', mode: 'light', pageBg: '#f0f2f8', accent: '#3250f0' },
];

const KEY = 'relay.theme';
const PALETTE_KEY = 'relay.palette';

function paletteInfo(p: Palette): PaletteInfo {
  return PALETTES.find((x) => x.id === p) ?? CLASSIC;
}

function isPalette(v: unknown): v is Palette {
  return typeof v === 'string' && PALETTES.some((p) => p.id === v);
}

export function getTheme(): ThemeMode {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : 'auto';
  } catch {
    return 'auto';
  }
}

export function setTheme(mode: ThemeMode): void {
  try {
    if (mode === 'auto') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, mode);
  } catch {
    /* ignore */
  }
  applyAll();
}

export function getPalette(): Palette {
  try {
    const v = localStorage.getItem(PALETTE_KEY);
    return isPalette(v) ? v : 'classic';
  } catch {
    return 'classic';
  }
}

export function setPalette(p: Palette): void {
  try {
    if (p === 'classic') localStorage.removeItem(PALETTE_KEY);
    else localStorage.setItem(PALETTE_KEY, p);
  } catch {
    /* ignore */
  }
  applyAll();
}

/** Applies palette + mode to <html>. A named palette sets data-theme to
 *  its own mode so Konsta's dark variants and every [data-theme] rule
 *  follow; classic falls back to the user's Auto/Light/Dark choice.
 *  Mirrored by the inline bootstrap in index.html — keep them in sync. */
function applyAll(): void {
  const html = document.documentElement;
  const info = paletteInfo(getPalette());
  if (info.id === 'classic') html.removeAttribute('data-palette');
  else html.setAttribute('data-palette', info.id);
  const mode = info.mode ?? getTheme();
  if (mode === 'auto') html.removeAttribute('data-theme');
  else html.setAttribute('data-theme', mode);
  syncMetaThemeColor();
}

function isDarkActive(): boolean {
  const explicit = document.documentElement.getAttribute('data-theme');
  if (explicit === 'dark') return true;
  if (explicit === 'light') return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function syncMetaThemeColor(): void {
  // Remove any media-scoped theme-color metas and replace with a single
  // unscoped one whose content matches the resolved theme. This keeps the
  // iOS PWA status bar and Android nav bar tinted correctly regardless of
  // whether the user picked auto/light/dark or a named palette.
  Array.from(document.head.querySelectorAll('meta[name="theme-color"]')).forEach((el) =>
    el.remove(),
  );
  const meta = document.createElement('meta');
  meta.name = 'theme-color';
  const info = paletteInfo(getPalette());
  meta.content = info.pageBg ?? (isDarkActive() ? '#000000' : '#FFFFFF');
  document.head.appendChild(meta);
}

export function initTheme(): void {
  applyAll();
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (getPalette() === 'classic' && getTheme() === 'auto') syncMetaThemeColor();
  });
}
