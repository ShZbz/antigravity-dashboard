import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import {
  bindWindowFactory,
  invokeCjsFactory,
  makeEsmExportFromCjs,
  makeRendererSource,
} from '../../ui/runtime-ui/index.ts';

const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

export const STATIC_FILES: Record<string, [string, string]> = {
  '/': ['index.html', 'text/html'],
  '/styles.css': ['styles.css', 'text/css'],
  '/logo.svg': ['../../assets/logo.svg', 'image/svg+xml'],
};

export function staticCacheControl(path: string, data: unknown): string {
  if (path === '/') return 'no-store';
  const version =
    data && typeof data === 'object' && 'v' in data
      ? (data as { v?: unknown }).v
      : undefined;
  return typeof version === 'string' && version.length > 0
    ? IMMUTABLE_CACHE_CONTROL
    : 'no-cache';
}

export function lazyAsset(loader: () => string): () => string {
  let cached: string | null = null;
  return () => {
    if (cached === null) cached = loader();
    return cached;
  };
}

export interface CompatAssetsOptions {
  ttlMs?: number;
}

export interface CompatAssets {
  readonly compatCache: Map<string, string>;
  getCached: (key: string, loader: () => string, cache?: Map<string, string> | null) => string;
  readCompat: (name: string, cache?: Map<string, string> | null) => string;
  buildExtras: (cache?: Map<string, string> | null) => string;
  buildRendererSource: (
    token: string | null | undefined,
    startedAt: number | undefined,
    cache?: Map<string, string> | null,
  ) => string;
  usageUiModule: (cache?: Map<string, string> | null) => string;
  inlineSource: (cache?: Map<string, string> | null) => string;
  i18nModule: (cache?: Map<string, string> | null) => string;
  themeModule: (cache?: Map<string, string> | null) => string;
  themeCss: (cache?: Map<string, string> | null) => string;
  clearCache: () => void;
  dispose: () => void;
}

const DEFAULT_ASSET_CACHE_TTL_MS = 30_000;
const USAGE_UI_CACHE_KEY = '__derived__:usage-ui.js';
const THEME_CSS_CACHE_KEY = '__derived__:theme.css';

export function createCompatAssets(here: string, options: CompatAssetsOptions = {}): CompatAssets {
  const compatDir = join(here, '..', '..', 'compat');
  const ttlMs =
    typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs > 0
      ? options.ttlMs
      : DEFAULT_ASSET_CACHE_TTL_MS;
  const compatCache = new Map<string, string>();
  let compatCacheTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleCompatCacheClear = (): void => {
    if (compatCacheTimer !== null) clearTimeout(compatCacheTimer);
    compatCacheTimer = setTimeout(() => {
      compatCache.clear();
      compatCacheTimer = null;
    }, ttlMs);
    (compatCacheTimer as unknown as { unref?: () => void }).unref?.();
  };

  const getCached = (
    key: string,
    loader: () => string,
    cache: Map<string, string> | null = compatCache,
  ): string => {
    if (cache?.has(key)) return cache.get(key)!;
    const text = loader();
    if (cache) {
      cache.set(key, text);
      if (cache === compatCache) scheduleCompatCacheClear();
    }
    return text;
  };

  const readCompat = (name: string, cache: Map<string, string> | null = compatCache): string =>
    getCached(name, () => readFileSync(join(compatDir, name), 'utf8'), cache);

  const buildExtras = (cache: Map<string, string> | null = compatCache): string =>
    bindWindowFactory('__agPulseUpdateFactory', readCompat('update-ui.cjs', cache), 'update-ui');

  const buildRendererSource = (
    token: string | null | undefined,
    startedAt: number | undefined,
    cache: Map<string, string> | null = compatCache,
  ): string =>
    makeRendererSource(
      readCompat('i18n.cjs', cache),
      readCompat('inline-widget.cjs', cache),
      readCompat('theme.cjs', cache),
      token ?? null,
      startedAt ?? 0,
      buildExtras(cache),
    );

  const usageUiModule = (cache: Map<string, string> | null = compatCache): string =>
    getCached(
      USAGE_UI_CACHE_KEY,
      () => bindWindowFactory('__agPulseUsageFactory', readCompat('usage-ui.cjs', null), 'usage-ui'),
      cache,
    );

  const inlineSource = (cache: Map<string, string> | null = null): string => {
    const file = readCompat('inline-widget.cjs', cache);
    const i18n = readCompat('i18n.cjs', cache);
    const theme = readCompat('theme.cjs', cache);
    return (
      buildExtras(cache) +
      usageUiModule(cache) +
      bindWindowFactory('__agPulseI18nFactory', i18n, 'i18n') +
      bindWindowFactory('__agPulseThemeFactory', theme, 'theme') +
      invokeCjsFactory(file, 'inline-widget')
    );
  };

  const i18nModule = (cache: Map<string, string> | null = null): string =>
    makeEsmExportFromCjs('createI18n', readCompat('i18n.cjs', cache), 'i18n');

  const themeModule = (cache: Map<string, string> | null = null): string =>
    makeEsmExportFromCjs('createTheme', readCompat('theme.cjs', cache), 'theme');

  const themeCss = (cache: Map<string, string> | null = compatCache): string =>
    getCached(
      THEME_CSS_CACHE_KEY,
      () => {
        const req = createRequire(import.meta.url) as ReturnType<typeof createRequire> & {
          cache?: Record<string, unknown>;
        };
        const resolved = req.resolve(join(compatDir, 'theme.cjs'));
        try {
          const createTheme = req(resolved) as () => { css(selector: string): string };
          return createTheme().css(':root');
        } finally {
          if (req.cache) delete req.cache[resolved];
        }
      },
      cache,
    );

  const clearCache = (): void => {
    if (compatCacheTimer !== null) {
      clearTimeout(compatCacheTimer);
      compatCacheTimer = null;
    }
    compatCache.clear();
  };

  const dispose = (): void => {
    clearCache();
  };

  return {
    compatCache,
    getCached,
    readCompat,
    buildExtras,
    buildRendererSource,
    usageUiModule,
    inlineSource,
    i18nModule,
    themeModule,
    themeCss,
    clearCache,
    dispose,
  };
}
