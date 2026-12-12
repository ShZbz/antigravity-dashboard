import { createHash } from 'node:crypto';

/** Strict 36-char RFC 4122 UUID / conversation ID (no prefix). */
export const STRICT_GUID_RE =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

/** Scoped conversation ID accepting optional `<remote-prefix>/` segments before a UUID. */
export const SCOPED_GUID_RE =
  /^(?:[a-zA-Z0-9_.-]+\/)*[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Lowercase 64-char SHA-256 hex digest (used for account scopes and hashed IDs). */
export const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

/**
 * Type guard for plain non-array objects.
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/**
 * Checks whether an error object carries one of the given Node.js `ErrnoException` codes.
 */
export function isErrnoCode(error: unknown, ...codes: string[]): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === 'string' && codes.includes(code);
}

/** Alias for {@link isErrnoCode}. */
export const isErrno = isErrnoCode;

/**
 * Extracts a readable message string from any thrown value.
 */
export function errorMessage(error: unknown, fallback = ''): string {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return msg || fallback;
}

/**
 * Computes a lowercase hex SHA-256 digest of a UTF-8 string or byte buffer.
 */
export function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Normalizes a strict 36-character UUID to lowercase, returning `null` for non-matching inputs.
 */
export function normalizeStrictGuid(value: unknown): string | null {
  return typeof value === 'string' && STRICT_GUID_RE.test(value) ? value.toLowerCase() : null;
}

/**
 * Checks whether a process with `pid` is currently alive using `process.kill(pid, 0)`.
 * Treats `EPERM` as alive and non-positive / non-safe-integer PIDs as dead.
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isErrnoCode(error, 'EPERM');
  }
}

/**
 * Runs an async worker over `items` with bounded concurrency `limit`, preserving input order.
 */
export async function mapPool<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const run = async (): Promise<void> => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  };
  const count = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: count }, run));
  return results;
}
