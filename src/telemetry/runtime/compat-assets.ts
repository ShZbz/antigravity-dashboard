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
  if (path === '/') return 'no-cache';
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

export interface CompatAssets {
  readonly compatCache: Map<string, string>;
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
  themeCss: () => string;
  clearCache: () => void;
  dispose: () => void;
}

export function createCompatAssets(here: string): CompatAssets {
  const compatDir = join(here, '..', '..', 'compat');
  const compatCache = new Map<string, string>();
  let compatCacheTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleCompatCacheClear = (): void => {
    if (compatCacheTimer !== null) clearTimeout(compatCacheTimer);
    compatCacheTimer = setTimeout(() => {
      compatCache.clear();
      compatCacheTimer = null;
    }, 30_000);
    (compatCacheTimer as unknown as { unref?: () => void }).unref?.();
  };

  const readCompat = (name: string, cache: Map<string, string> | null = compatCache): string => {
    if (cache?.has(name)) return cache.get(name)!;
    const text = readFileSync(join(compatDir, name), 'utf8');
    if (cache) {
      cache.set(name, text);
      if (cache === compatCache) scheduleCompatCacheClear();
    }
    return text;
  };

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
    bindWindowFactory('__agPulseUsageFactory', readCompat('usage-ui.cjs', cache), 'usage-ui');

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

  const createTheme = createRequire(import.meta.url)(join(compatDir, 'theme.cjs')) as () => {
    css(selector: string): string;
  };
  const themeCss = (): string => createTheme().css(':root');

  const clearCache = (): void => {
    compatCache.clear();
  };

  const dispose = (): void => {
    if (compatCacheTimer !== null) {
      clearTimeout(compatCacheTimer);
      compatCacheTimer = null;
    }
    compatCache.clear();
  };

  return {
    compatCache,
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
