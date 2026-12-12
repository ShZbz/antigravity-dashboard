import { callRawSingleStringAddon, callSingleJsonAddon, getAddon } from './loader.ts';
import type {
  AuditOpenSourcePrivacyOptions,
  AuditOpenSourcePrivacyResult,
  SessionDescriptorInput,
  SnapshotDiffOutput,
  SyncAndAuditOpenSourceOptions,
  SyncAndAuditOpenSourceResult,
} from './types.ts';

/**
 * Batch-computes 64-bit FNV-1a session fingerprints, status classifications,
 * transitions, and dirty/running/newly-settled IDs in native Rust.
 * Returns `null` if the native addon or entrypoint is unavailable or disabled.
 */
export function diffSessionSnapshots(
  inputs: readonly SessionDescriptorInput[],
): SnapshotDiffOutput | null {
  if (!Array.isArray(inputs)) return null;
  return callSingleJsonAddon<SnapshotDiffOutput>('diffSessionSnapshotsJson', inputs);
}

/**
 * Runs parallel file-tree walk and privacy regex audit in Rust `pulse-accel`
 * (available when compiled with the `dev-sanitizer` feature; otherwise returns `null` for TS fallback).
 */
export function auditOpenSourcePrivacy(
  options: AuditOpenSourcePrivacyOptions,
): AuditOpenSourcePrivacyResult | null {
  if (!options?.rootDir) return null;
  return callSingleJsonAddon<AuditOpenSourcePrivacyResult>(
    'auditOpenSourcePrivacyJson',
    options,
    (parsed) => Array.isArray(parsed.findings),
  );
}

/**
 * Syncs open-source safe files, applies sanitizer transforms, prunes stale entries,
 * and audits the destination tree in Rust `pulse-accel` (requires `dev-sanitizer` feature).
 */
export function syncAndAuditOpenSource(
  options: SyncAndAuditOpenSourceOptions,
): SyncAndAuditOpenSourceResult | null {
  if (!options?.sourceDir || !options?.destDir) return null;
  return callSingleJsonAddon<SyncAndAuditOpenSourceResult>(
    'syncAndAuditOpenSourceJson',
    options,
    (parsed) => Array.isArray(parsed.findings),
  );
}

/**
 * Truncates `logPath` to at most the last `keepLines` lines whenever its byte size
 * exceeds `maxBytes`. Returns `null` if the native addon or entrypoint is unavailable.
 */
export function rotateLogTailNative(
  logPath: string,
  maxBytes: number,
  keepLines: number,
): boolean | null {
  if (
    !logPath ||
    !Number.isFinite(maxBytes) ||
    maxBytes < 0 ||
    !Number.isFinite(keepLines) ||
    keepLines < 0
  ) {
    return null;
  }
  const addon = getAddon();
  if (!addon || typeof addon.rotateLogTailJson !== 'function') return null;
  try {
    const json = addon.rotateLogTailJson(
      logPath,
      Math.floor(maxBytes),
      Math.floor(keepLines),
    );
    if (typeof json !== 'string' || !json) return null;
    const parsed = JSON.parse(json) as { rotated?: unknown };
    return typeof parsed?.rotated === 'boolean' ? parsed.rotated : null;
  } catch {
    return null;
  }
}

/** Coalesces timeline swimlanes in Rust `pulse-accel`, returning raw JSON or `null`. */
export function tryCoalesceSwimlanesJson(inputJson: string): string | null {
  return callRawSingleStringAddon('coalesceSwimlanesJson', inputJson);
}

/** Scans a JSONL transcript file directly in Rust `pulse-accel`, returning raw JSON or `null`. */
export function tryScanTranscriptFileJson(inputJson: string): string | null {
  return callRawSingleStringAddon('scanTranscriptFileJson', inputJson);
}

/** Discovers Win32 Antigravity `language_server` processes and listening TCP ports in Rust. */
export function tryDiscoverWin32ProcessesJson(): string | null {
  const addon = getAddon();
  const fn = addon?.discoverWin32ProcessesJson;
  if (typeof fn !== 'function') return null;
  try {
    const out = fn();
    return typeof out === 'string' && out.length > 0 ? out : null;
  } catch {
    return null;
  }
}
