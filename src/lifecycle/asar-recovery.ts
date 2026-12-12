import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { readJsonObjectSync } from './fs-helpers.ts';

export const LEGACY_ADAPTER_MARKER = '// AG_PULSE_INLINE_V1';

const MAX_ASAR_HEADER_BYTES = 16 * 1024 * 1024;
const SMALL_NON_ASAR_SCAN_CAP = 1024 * 1024;

export interface AsarFileEntry {
  offset?: string;
  size?: number;
  unpacked?: boolean;
  files?: Record<string, AsarFileEntry>;
}

interface BackupPatchNote {
  patchedSha256?: string;
  originalSha256?: string;
}

function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Parses an Electron ASAR archive buffer and returns its JSON header and payload base offset.
 */
export function parseAsarArchive(data: Buffer): { header: AsarFileEntry; baseOffset: number } {
  if (data.length < 16) {
    throw new Error('Invalid ASAR archive: header too short');
  }
  const size1 = data.readUInt32LE(4);
  const headerLen = data.readUInt32LE(12);
  if (16 + headerLen > data.length) {
    throw new Error('Invalid ASAR archive: header out of bounds');
  }
  const header = JSON.parse(data.subarray(16, 16 + headerLen).toString('utf8')) as AsarFileEntry;
  return { header, baseOffset: 8 + size1 };
}

function lookupAsarEntry(header: AsarFileEntry, segments: readonly string[]): AsarFileEntry | null {
  let cursor: AsarFileEntry | undefined = header;
  for (const segment of segments) {
    cursor = cursor?.files?.[segment];
    if (!cursor) return null;
  }
  return cursor;
}

/**
 * Reads a single bounded file entry directly from an `app.asar` on disk without loading
 * the entire archive into memory.
 */
export function readAsarEntryFromFile(
  appAsarPath: string,
  entrySegments: readonly string[],
  maxEntryBytes = 2 * 1024 * 1024,
): Buffer | null {
  if (!appAsarPath || !existsSync(appAsarPath)) return null;
  let fd: number | null = null;
  try {
    fd = openSync(appAsarPath, 'r');
    const head = Buffer.alloc(16);
    if (readSync(fd, head, 0, 16, 0) < 16) return null;
    const size1 = head.readUInt32LE(4);
    const headerLen = head.readUInt32LE(12);
    if (headerLen <= 0 || headerLen > MAX_ASAR_HEADER_BYTES) return null;
    const headerBuf = Buffer.alloc(headerLen);
    if (readSync(fd, headerBuf, 0, headerLen, 16) < headerLen) return null;
    const header = JSON.parse(headerBuf.toString('utf8')) as AsarFileEntry;
    const entry = lookupAsarEntry(header, entrySegments);
    if (
      !entry ||
      entry.offset === undefined ||
      typeof entry.size !== 'number' ||
      entry.size < 0 ||
      entry.size > maxEntryBytes
    ) {
      return null;
    }
    const entryBuf = Buffer.alloc(entry.size);
    const offset = 8 + size1 + Number(entry.offset);
    if (readSync(fd, entryBuf, 0, entry.size, offset) < entry.size) return null;
    return entryBuf;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

/**
 * Checks whether an `app.asar` on disk carries the legacy preload marker without loading
 * multi-hundred-MB archives into memory.
 */
export function hasLegacyPreloadMarkerFromFile(appAsarPath: string): boolean {
  if (!appAsarPath || !existsSync(appAsarPath)) return false;
  const preload = readAsarEntryFromFile(appAsarPath, ['dist', 'preload.js'], 4 * 1024 * 1024);
  if (preload !== null) {
    return preload.includes(LEGACY_ADAPTER_MARKER);
  }
  try {
    const st = statSync(appAsarPath);
    if (st.isFile() && st.size > 0 && st.size <= SMALL_NON_ASAR_SCAN_CAP) {
      return readFileSync(appAsarPath).includes(LEGACY_ADAPTER_MARKER);
    }
  } catch {
    // Ignore unreadable archive.
  }
  return false;
}

/**
 * Locates a verified unpatched `app.asar` backup matching the current patched archive hash.
 */
export function findOriginalBackupForCurrent(current: Buffer, backupsDir: string): Buffer | null {
  if (!existsSync(backupsDir)) return null;
  const digest = sha256Hex(current);
  const entries = readdirSync(backupsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .reverse();

  for (const name of entries) {
    const dir = join(backupsDir, name);
    const notePath = join(dir, 'patch.json');
    if (!existsSync(notePath)) continue;
    const note = readJsonObjectSync<BackupPatchNote>(notePath);
    if (note.patchedSha256 !== digest) continue;
    const original = readFileSync(join(dir, 'app.asar'));
    if (sha256Hex(original) !== note.originalSha256) {
      throw new Error('Original application backup failed its integrity check.');
    }
    return original;
  }
  return null;
}

/**
 * Checks whether a patched ASAR archive still carries the legacy preload marker.
 */
export function hasLegacyPreloadMarker(current: Buffer): boolean {
  try {
    const { header, baseOffset } = parseAsarArchive(current);
    const preload = header.files?.dist?.files?.['preload.js'];
    if (!preload || preload.offset === undefined || typeof preload.size !== 'number') {
      return current.includes(LEGACY_ADAPTER_MARKER);
    }
    const start = baseOffset + Number(preload.offset);
    const end = start + preload.size;
    return current.subarray(start, end).includes(LEGACY_ADAPTER_MARKER);
  } catch {
    return current.includes(LEGACY_ADAPTER_MARKER);
  }
}

/**
 * Restores a verified legacy `app.asar` backup when present; throws if unknown patches remain.
 */
export function restoreVerifiedLegacyAdapter(
  appAsarPath: string,
  backupsDir: string,
  { onRestoreErrorMessage, onUnknownChangeMessage }: {
    onRestoreErrorMessage?: string;
    onUnknownChangeMessage?: string;
  } = {},
): boolean {
  if (!existsSync(appAsarPath)) return false;
  const current = readFileSync(appAsarPath);
  const original = findOriginalBackupForCurrent(current, backupsDir);
  if (original !== null) {
    writeFileSync(appAsarPath, original);
    if (!readFileSync(appAsarPath).equals(original)) {
      throw new Error(onRestoreErrorMessage ?? 'Legacy adapter restoration verification failed.');
    }
    return true;
  }
  if (current.includes(LEGACY_ADAPTER_MARKER) && hasLegacyPreloadMarker(current)) {
    throw new Error(
      onUnknownChangeMessage ??
        'The legacy adapter has unknown app changes; refusing to overwrite them. Inspect its backup first.',
    );
  }
  return false;
}
