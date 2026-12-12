import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PulseAccelAddon } from './types.ts';

let cachedAddon: PulseAccelAddon | null = null;
let cachedEnvPath: string | null = null;
const failedPaths = new Set<string>();

function isDisabled(): boolean {
  return process.env.PULSE_DISABLE_NATIVE_ACCEL === '1';
}

function resolveImportMetaUrl(): string | undefined {
  try {
    const metaUrl = typeof import.meta === 'object' ? import.meta.url : undefined;
    return typeof metaUrl === 'string' && metaUrl.length > 0 ? metaUrl : undefined;
  } catch {
    return undefined;
  }
}

function getAddonRequire(): ((id: string) => unknown) | null {
  const metaUrl = resolveImportMetaUrl();
  if (metaUrl) {
    try {
      return createRequire(metaUrl);
    } catch {
      // Fall through to cwd-anchored createRequire.
    }
  }
  try {
    return createRequire(join(process.cwd(), 'package.json'));
  } catch {
    return null;
  }
}

export function platformAddonFilename(
  platform: string = process.platform,
  arch: string = process.arch,
): string {
  return `pulse-accel.${platform}-${arch}.node`;
}

function addonSearchBases(dir: string): string[] {
  return [join(dir, platformAddonFilename()), join(dir, 'pulse-accel.node')];
}

function candidateAddonPaths(): string[] {
  const envPath = process.env.PULSE_ACCEL_PATH?.trim();
  if (envPath) {
    return [resolve(envPath)];
  }
  const candidates: string[] = [];
  const metaUrl = resolveImportMetaUrl();
  if (metaUrl) {
    try {
      const here = dirname(fileURLToPath(metaUrl));
      candidates.push(
        ...addonSearchBases(here),
        ...addonSearchBases(join(here, '..', 'sidecars', 'panel')),
        ...addonSearchBases(join(here, '..', '..', 'sidecars', 'panel')),
        ...addonSearchBases(join(here, '..', '..', '..', 'sidecars', 'panel')),
      );
    } catch {
      // Ignore URL resolution failures in synthetic VM contexts.
    }
  }
  try {
    candidates.push(...addonSearchBases(join(process.cwd(), 'sidecars', 'panel')));
  } catch {
    // Ignore cwd errors.
  }
  return [...new Set(candidates)];
}

export function getAddon(): PulseAccelAddon | null {
  if (isDisabled()) return null;
  const rawEnvPath = process.env.PULSE_ACCEL_PATH?.trim();
  const envPath = rawEnvPath ? resolve(rawEnvPath) : null;
  if (cachedAddon && cachedEnvPath === envPath) {
    return cachedAddon;
  }
  const req = getAddonRequire();
  if (!req) return null;
  for (const candidate of candidateAddonPaths()) {
    if (failedPaths.has(candidate)) continue;
    if (!existsSync(candidate)) continue;
    try {
      const loaded = req(candidate) as Partial<PulseAccelAddon> | null;
      if (
        loaded &&
        typeof loaded.extractSqliteUsageRecordsJson === 'function' &&
        typeof loaded.readSqliteTrajectoryJson === 'function' &&
        typeof loaded.readSqliteConversationMetaJson === 'function'
      ) {
        cachedAddon = loaded as PulseAccelAddon;
        cachedEnvPath = envPath;
        return cachedAddon;
      }
      failedPaths.add(candidate);
    } catch {
      failedPaths.add(candidate);
    }
  }
  cachedAddon = null;
  cachedEnvPath = null;
  return null;
}

/**
 * Returns true when the Rust `pulse-accel` N-API addon is loaded and enabled.
 */
export function isNativeAccelAvailable(): boolean {
  return getAddon() !== null;
}

export type SingleJsonAddonMethod =
  | 'diffSessionSnapshotsJson'
  | 'queryUsageLedgerSummaryJson'
  | 'readLedgerSharedProjectSummariesJson'
  | 'auditOpenSourcePrivacyJson'
  | 'syncAndAuditOpenSourceJson';

export function callSingleJsonAddon<T>(
  methodName: SingleJsonAddonMethod,
  payload: unknown,
  validate?: (parsed: Record<string, unknown>) => boolean,
): T | null {
  const addon = getAddon();
  const fn = addon?.[methodName];
  if (typeof fn !== 'function') return null;
  try {
    const json = fn(JSON.stringify(payload));
    if (typeof json !== 'string' || !json) return null;
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (validate && !validate(parsed as Record<string, unknown>)) return null;
    return parsed as T;
  } catch {
    return null;
  }
}

export type RawStringAddonMethod = 'coalesceSwimlanesJson' | 'scanTranscriptFileJson';

export function callRawSingleStringAddon(
  methodName: RawStringAddonMethod,
  inputJson: string,
): string | null {
  if (!inputJson) return null;
  const addon = getAddon();
  const fn = addon?.[methodName];
  if (typeof fn !== 'function') return null;
  try {
    const out = fn(inputJson);
    return typeof out === 'string' && out.length > 0 ? out : null;
  } catch {
    return null;
  }
}
