// Read only whitelisted host UI settings (theme seeds and privacy toggle); never expose unrelated config.
import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { HostPrivacyConfig, HostThemeConfig, HostThemeMode } from '../../contracts/ipc.ts';
import { platformPaths } from '../../platform/paths.ts';
import { normalizeHostTheme } from '../../shared/color.ts';

export interface ReadHostThemeOptions {
  file?: string;
  read?: (path: string, encoding: BufferEncoding) => Promise<string>;
}

interface HostThemeCacheEntry {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
  value: HostThemeConfig;
}

const MAX_CACHE_ENTRIES = 32;
const hostThemeCache = new Map<string, HostThemeCacheEntry>();

function cloneHostTheme(value: HostThemeConfig): HostThemeConfig {
  const out: HostThemeConfig = {};
  if (value.mode) out.mode = value.mode;
  if (value.dark) out.dark = { ...value.dark };
  if (value.light) out.light = { ...value.light };
  return out;
}

const THEME_MODES: Record<string, HostThemeMode> = {
  THEME_MODE_DARK: 'dark',
  THEME_MODE_LIGHT: 'light',
  THEME_MODE_SYSTEM: 'system',
  dark: 'dark',
  light: 'light',
  system: 'system',
};

interface RawConfig {
  userSettings?: {
    themeMode?: string;
    customThemeSeedsDark?: unknown;
    customThemeSeedsLight?: unknown;
  };
}

function parseHostThemeText(text: string): HostThemeConfig {
  if (text.length > 1048576) return {};
  const settings = (JSON.parse(text.replace(/^\uFEFF/, '')) as RawConfig | null)?.userSettings;
  const mode = settings?.themeMode ? THEME_MODES[settings.themeMode] : undefined;
  return normalizeHostTheme({
    mode,
    dark: settings?.customThemeSeedsDark,
    light: settings?.customThemeSeedsLight,
  });
}

/**
 * Read and sanitize host theme seeds from `config.json` without exposing unrelated settings.
 */
export async function readHostTheme({
  file = platformPaths().pluginConfig,
  read = readFile,
}: ReadHostThemeOptions = {}): Promise<HostThemeConfig> {
  if (read !== readFile) {
    try {
      return parseHostThemeText(await read(file, 'utf8'));
    } catch {
      return {};
    }
  }
  const key = resolve(file);
  try {
    const info = await stat(key);
    const cached = hostThemeCache.get(key);
    if (
      cached &&
      cached.mtimeMs === info.mtimeMs &&
      cached.ctimeMs === info.ctimeMs &&
      cached.size === info.size &&
      cached.ino === info.ino
    ) {
      return cloneHostTheme(cached.value);
    }
    const text = await readFile(key, 'utf8');
    const parsed = parseHostThemeText(text);
    if (hostThemeCache.size >= MAX_CACHE_ENTRIES) hostThemeCache.clear();
    hostThemeCache.set(key, {
      mtimeMs: info.mtimeMs,
      ctimeMs: info.ctimeMs,
      size: info.size,
      ino: info.ino,
      value: parsed,
    });
    return cloneHostTheme(parsed);
  } catch {
    hostThemeCache.delete(key);
    return {};
  }
}

export interface ReadHostPrivacyOptions {
  file?: string;
  read?: (path: string, encoding: BufferEncoding) => Promise<string>;
}

interface HostPrivacyCacheEntry {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
  value: HostPrivacyConfig;
}

const MAX_APP_STORAGE_BYTES = 16 * 1024 * 1024;
const hostPrivacyCache = new Map<string, HostPrivacyCacheEntry>();

function parseHostPrivacyText(text: string): HostPrivacyConfig {
  if (Buffer.byteLength(text, 'utf8') > MAX_APP_STORAGE_BYTES) {
    return { hideAccountInfo: false };
  }
  const raw = JSON.parse(text.replace(/^\uFEFF/, '')) as Record<string, unknown> | null;
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw.hideAccountInfo : undefined;
  return { hideAccountInfo: value === true || value === 'true' };
}

/**
 * Read only the `hideAccountInfo` flag from `<profile>/app_storage.json` without exposing other keys.
 */
export async function readHostPrivacy({
  file = join(platformPaths().profile, 'app_storage.json'),
  read = readFile,
}: ReadHostPrivacyOptions = {}): Promise<HostPrivacyConfig> {
  if (read !== readFile) {
    try {
      return parseHostPrivacyText(await read(file, 'utf8'));
    } catch {
      return { hideAccountInfo: false };
    }
  }
  const key = resolve(file);
  try {
    const info = await stat(key);
    if (info.size > MAX_APP_STORAGE_BYTES) {
      hostPrivacyCache.delete(key);
      return { hideAccountInfo: false };
    }
    const cached = hostPrivacyCache.get(key);
    if (
      cached &&
      cached.mtimeMs === info.mtimeMs &&
      cached.ctimeMs === info.ctimeMs &&
      cached.size === info.size &&
      cached.ino === info.ino
    ) {
      return { hideAccountInfo: cached.value.hideAccountInfo };
    }
    const text = await readFile(key, 'utf8');
    const parsed = parseHostPrivacyText(text);
    if (hostPrivacyCache.size >= MAX_CACHE_ENTRIES) hostPrivacyCache.clear();
    hostPrivacyCache.set(key, {
      mtimeMs: info.mtimeMs,
      ctimeMs: info.ctimeMs,
      size: info.size,
      ino: info.ino,
      value: parsed,
    });
    return { hideAccountInfo: parsed.hideAccountInfo };
  } catch {
    hostPrivacyCache.delete(key);
    return { hideAccountInfo: false };
  }
}
