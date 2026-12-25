import { closeSync, existsSync, openSync, readSync } from 'node:fs';

const MAX_ASAR_HEADER_BYTES = 16 * 1024 * 1024;
const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;

interface AsarHeaderNode {
  offset?: string;
  size?: number;
  files?: Record<string, AsarHeaderNode>;
}

/**
 * Reads the host application's `package.json` version directly from `app.asar`
 * without loading the entire archive into memory or pulling in lifecycle modules.
 */
export function resolveHostAppVersion(appAsarPath: string): string | null {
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
    const header = JSON.parse(headerBuf.toString('utf8')) as AsarHeaderNode;
    const entry = header?.files?.['package.json'];
    if (
      !entry ||
      entry.offset === undefined ||
      typeof entry.size !== 'number' ||
      entry.size < 0 ||
      entry.size > MAX_PACKAGE_JSON_BYTES
    ) {
      return null;
    }
    const pkgBuf = Buffer.alloc(entry.size);
    if (readSync(fd, pkgBuf, 0, entry.size, 8 + size1 + Number(entry.offset)) < entry.size) {
      return null;
    }
    const pkg = JSON.parse(pkgBuf.toString('utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : null;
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
