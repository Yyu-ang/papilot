const APP_TOKENS = /\s(?:Electron|Papilot|papilot)\/\S+/g;
const CHROME_VERSION = /\bChrome\/(\d+(?:\.\d+){0,3})/;
const APP_BRAND = /\b(?:Electron|Papilot)\b/i;

/**
 * Removes Electron and Papilot tokens from Chromium's default User-Agent so
 * Google OAuth, institutional SSO (Shibboleth/SAML), and academic publishers
 * accept sign-in flows as a standard Chromium browser.
 */
export function stripElectronUserAgent(rawUserAgent: string): string {
  return rawUserAgent.replace(APP_TOKENS, '').replace(/\s{2,}/g, ' ').trim();
}

export function chromeVersionFromUserAgent(userAgent: string): string | null {
  return CHROME_VERSION.exec(userAgent)?.[1] ?? null;
}

function buildSecChUa(chromeVersion: string, full: boolean): string {
  const parts = chromeVersion.split('.');
  while (parts.length < 4) parts.push('0');
  const major = parts[0] || '130';
  const version = full ? parts.slice(0, 4).join('.') : major;
  const greaseVersion = full ? '99.0.0.0' : '99';
  return `"Not)A;Brand";v="${greaseVersion}", "Chromium";v="${version}", "Google Chrome";v="${version}"`;
}

/**
 * Rewrites outbound `User-Agent` and `Sec-CH-UA*` request headers when they
 * leak Electron or Papilot identity tokens. Returns null when unchanged.
 */
export function rewriteBrowserHeaders(
  headers: Record<string, string>,
  rawUserAgent: string,
): Record<string, string> | null {
  const cleanUa = stripElectronUserAgent(rawUserAgent);
  const chromeVersion = chromeVersionFromUserAgent(cleanUa);
  let changed = false;
  const next: Record<string, string> = { ...headers };

  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === 'user-agent' && APP_TOKENS.test(value)) {
      APP_TOKENS.lastIndex = 0;
      next[key] = stripElectronUserAgent(value);
      changed = true;
    } else if (lower === 'sec-ch-ua' && chromeVersion && APP_BRAND.test(value)) {
      next[key] = buildSecChUa(chromeVersion, false);
      changed = true;
    } else if (lower === 'sec-ch-ua-full-version-list' && chromeVersion && APP_BRAND.test(value)) {
      next[key] = buildSecChUa(chromeVersion, true);
      changed = true;
    }
    APP_TOKENS.lastIndex = 0;
  }

  return changed ? next : null;
}
