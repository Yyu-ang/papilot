import { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { browserStorage, storageKey } from './storage.ts';
import { APPEARANCE_KEY, appearanceVariables, parseAppearance, stepInterfaceSize, type Appearance } from './appearance.ts';
import { CUSTOM_THEMES_KEY, loadCustomThemes, useCustomThemes } from './custom-themes.ts';

export type Theme = 'system' | 'light' | 'dark';
const key = 'papilot:theme';
function preference(value: string | null): Theme {
  return value === 'light' || value === 'dark' ? value : 'system';
}

// The workspace keeps one theme preference and resolves "system" from the
// operating system, live, in this tab and in other tabs.
export function useTheme() {
  const customThemes = useCustomThemes();
  const [theme, setTheme] = useState(() => preference(browserStorage.getItem(key)));
  const [appearance, setAppearance] = useState(() => parseAppearance(browserStorage.getItem(APPEARANCE_KEY), loadCustomThemes()));
  const [systemDark, setSystemDark] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches);
  const resolved = theme === 'system' ? (systemDark ? 'dark' : 'light') : theme;
  const saveAppearance = useCallback((value: Appearance) => {
    browserStorage.setItem(APPEARANCE_KEY, JSON.stringify(value));
    setAppearance(value);
  }, []);
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const change = () => setSystemDark(media.matches);
    const sync = (event: StorageEvent) => {
      if (event.key === storageKey(key) || event.key === null) setTheme(preference(browserStorage.getItem(key)));
      if (event.key === storageKey(APPEARANCE_KEY) || event.key === storageKey(CUSTOM_THEMES_KEY) || event.key === null) {
        setAppearance(parseAppearance(browserStorage.getItem(APPEARANCE_KEY), loadCustomThemes()));
      }
    };
    change();
    media.addEventListener('change', change);
    window.addEventListener('storage', sync);
    return () => { media.removeEventListener('change', change); window.removeEventListener('storage', sync); };
  }, []);
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = resolved;
    const variables = appearanceVariables(appearance, resolved, customThemes);
    for (const [name, value] of Object.entries(variables)) document.documentElement.style.setProperty(name, value);
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', variables['--bg']);
  }, [resolved, appearance, customThemes]);
  // The desktop app zooms the whole window, including the review frame.
  useLayoutEffect(() => { window.papilotDesktop?.setZoom?.(appearance.size); }, [appearance.size]);
  // View › Zoom In/Out/Actual Size step the saved size rather than a separate
  // zoom. Repeated steps build on each other even before a render.
  useEffect(() => window.papilotDesktop?.onZoom?.(direction => {
    const current = parseAppearance(browserStorage.getItem(APPEARANCE_KEY), loadCustomThemes());
    saveAppearance({ ...current, size: stepInterfaceSize(current.size, direction) });
  }), [saveAppearance]);
  return { theme, resolved, appearance,
    setTheme: (value: Theme) => { browserStorage.setItem(key, value); setTheme(value); },
    setAppearance: saveAppearance,
  };
}
