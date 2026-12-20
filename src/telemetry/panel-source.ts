// Custom-scheme sidecars load a classic, self-contained script. Keep the
// editable modules as the single source, with explicit dependency boundaries.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LanguageCode, PreferencesSnapshot, ThemeStyle } from '../contracts/preferences.ts';
import { resolveFontScale, resolveThemeStyle } from '../contracts/preferences.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

export interface PanelPagePreferences {
  themeStyle?: ThemeStyle;
  language?: LanguageCode | null;
  sidebarFontScale?: number;
}

/**
 * Inject validated persisted UI preferences into the opening `<html>` tag so the
 * sidebar renders with the user's chosen theme style, language, and font scale from
 * first paint (even when `localStorage` is unavailable or on a fresh ephemeral port).
 */
export function injectPanelPagePreferences(
  html: string,
  prefs?: PreferencesSnapshot | PanelPagePreferences | null,
): string {
  if (!prefs || typeof prefs !== 'object' || 'error' in prefs) return html;
  const style: ThemeStyle | null =
    'themeStyle' in prefs && (prefs.themeStyle === 'spectrum' || prefs.themeStyle === 'native')
      ? resolveThemeStyle(prefs.themeStyle)
      : null;
  const lang: LanguageCode | null =
    'language' in prefs && (prefs.language === 'zh-CN' || prefs.language === 'en')
      ? prefs.language
      : null;
  const rawScale =
    'sidebarFontScale' in prefs &&
    typeof prefs.sidebarFontScale === 'number' &&
    Number.isFinite(prefs.sidebarFontScale)
      ? resolveFontScale(prefs.sidebarFontScale)
      : null;

  if (!style && !lang && (rawScale === null || rawScale === 1)) return html;

  return html.replace(/<html\b[^>]*>/i, (openTag) => {
    let next = openTag;
    if (lang) {
      if (/\slang="[^"]*"/i.test(next)) {
        next = next.replace(/(\s)lang="[^"]*"/i, `$1lang="${lang}"`);
      } else {
        next = next.replace(/>$/, ` lang="${lang}">`);
      }
      next = next.replace(/\s+data-pulse-lang="[^"]*"/gi, '');
      next = next.replace(/>$/, ` data-pulse-lang="${lang}">`);
    }
    if (style) {
      next = next.replace(/\s+data-pulse-style="[^"]*"/gi, '');
      next = next.replace(/>$/, ` data-pulse-style="${style}">`);
    }
    if (rawScale !== null && rawScale !== 1) {
      const decl = `--pulse-sidebar-font-scale:${rawScale}`;
      if (/\sstyle="([^"]*)"/i.test(next)) {
        next = next.replace(/(\s)style="([^"]*)"/i, (_match, space: string, existing: string) => {
          const cleaned = existing.replace(/--pulse-sidebar-font-scale\s*:[^;]*;?/gi, '').trim();
          const joined = cleaned ? `${cleaned.replace(/;?$/, ';')}${decl}` : decl;
          return `${space}style="${joined}"`;
        });
      } else {
        next = next.replace(/>$/, ` style="${decl}">`);
      }
    }
    return next;
  });
}

/**
 * Read the prebuilt self-contained classic `/app.js` script served to the sidecar panel webview.
 */
export function panelAppSource(): string {
  return readFileSync(join(HERE, 'app.js'), 'utf8');
}

/**
 * Render `index.html` with a content-addressed cache-busting query version across panel assets.
 */
export function panelPageSource(prefs?: PreferencesSnapshot | PanelPagePreferences | null): string {
  const assets = /(href|src)="\/(theme\.css|styles\.css|app\.js)(?:\?[^"]*)?"/g;
  const html = readFileSync(join(HERE, 'index.html'), 'utf8')
    .replace(/<meta name="ag-pulse-panel-assets"[^>]*>/g, '')
    .replace(assets, '$1="/$2"');
  const version = createHash('sha256')
    .update(html)
    .update(panelAppSource())
    .update(readFileSync(join(HERE, 'styles.css'), 'utf8'))
    .update(readFileSync(join(HERE, '../../compat/theme.cjs'), 'utf8'))
    .digest('hex')
    .slice(0, 16);
  const rendered = html
    .replace(assets, (_match, attribute: string, path: string) => `${attribute}="/${path}?v=${version}"`)
    .replace('</head>', `<meta name="ag-pulse-panel-assets" content="${version}"></head>`);
  return injectPanelPagePreferences(rendered, prefs);
}
