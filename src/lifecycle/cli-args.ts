/**
 * Reads the value immediately following a `--flag` CLI argument, throwing when absent.
 */
export function takeFlagValue(argv: readonly string[], index: number, flag: string): string {
  const next = argv[index + 1];
  if (!next || next.startsWith('--')) {
    throw new Error(`Missing value for ${flag}`);
  }
  return next;
}
