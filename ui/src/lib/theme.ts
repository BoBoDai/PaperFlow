export type ThemeMode = 'system' | 'light' | 'dark' | 'paper';

export const THEME_KEY = 'paperflow.theme.v1';

export const THEME_ORDER: readonly ThemeMode[] = [
  'system',
  'light',
  'dark',
  'paper',
];

export function loadTheme(): ThemeMode {
  try {
    const raw = localStorage.getItem(THEME_KEY);
    if (
      raw === 'system' ||
      raw === 'light' ||
      raw === 'dark' ||
      raw === 'paper'
    ) {
      return raw;
    }
  } catch {
    // Storage may be unavailable; fall back to system preference.
  }
  return 'system';
}

export function saveTheme(theme: ThemeMode): void {
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // Ignore storage failures.
  }
}

export function cycleTheme(current: ThemeMode): ThemeMode {
  const index = THEME_ORDER.indexOf(current);
  return THEME_ORDER[(index + 1) % THEME_ORDER.length] ?? 'system';
}

export function applyThemeToDocument(theme: ThemeMode): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (theme === 'system') {
    delete root.dataset.theme;
  } else {
    root.dataset.theme = theme;
  }
}
