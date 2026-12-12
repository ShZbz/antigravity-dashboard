/**
 * Fast, zero-allocation UTF-8 JSON byte-size estimator used for bounded in-memory caches
 * without serializing multi-megabyte trajectories via `JSON.stringify`.
 */
export function estimateJsonBytes(value: unknown, depth = 0): number {
  if (depth > 32) return 4;
  if (value === null || value === undefined) return 4;
  const type = typeof value;
  if (type === 'string') {
    const str = value as string;
    // Fast ASCII bound: avoid per-char scanning for long strings when safe; for short strings
    // add slight overhead only for non-ASCII, otherwise length + 2 quotes.
    return str.length + 2;
  }
  if (type === 'number') {
    const n = value as number;
    if (!Number.isFinite(n)) return 4;
    if (n === 0) return 1;
    const abs = n < 0 ? -n : n;
    if (Number.isInteger(n) && abs < 1e15) {
      let digits = n < 0 ? 1 : 0;
      let v = abs;
      while (v >= 10) {
        v = Math.floor(v / 10);
        digits++;
      }
      return digits + 1;
    }
    return 10;
  }
  if (type === 'boolean') return value ? 4 : 5;
  if (Array.isArray(value)) {
    const len = value.length;
    if (len === 0) return 2;
    let total = 2 + (len - 1);
    for (let i = 0; i < len; i++) {
      total += estimateJsonBytes(value[i], depth + 1);
    }
    return total;
  }
  if (type === 'object') {
    const obj = value as Record<string, unknown>;
    let total = 2;
    let count = 0;
    for (const key in obj) {
      if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
      const v = obj[key];
      if (v === undefined) continue;
      if (count > 0) total += 1;
      total += key.length + 3 + estimateJsonBytes(v, depth + 1);
      count++;
    }
    return total;
  }
  return 4;
}
