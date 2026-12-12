export const DEBUG_PORT_FLAG = '--remote-debugging-port=0';
export const DEBUG_ADDR_FLAG = '--remote-debugging-address=127.0.0.1';
export const DEBUG_LAUNCH_FLAGS = [DEBUG_PORT_FLAG, DEBUG_ADDR_FLAG] as const;

/**
 * Splits a Windows/POSIX argument string into tokens while preserving quoted segments.
 */
export function tokenizeArgs(raw: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if ((ch === '"' || ch === "'") && quote === null) {
      quote = ch;
      cur += ch;
    } else if (ch === quote) {
      quote = null;
      cur += ch;
    } else if (/\s/.test(ch) && quote === null) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

export function hasDebugFlags(rawArgs: string): boolean {
  const tokens = tokenizeArgs(rawArgs);
  return tokens.some((tok) => tok === '--remote-debugging-port' || tok.startsWith('--remote-debugging-port='));
}

export function appendDebugFlags(rawArgs: string): { next: string; changed: boolean } {
  const tokens = tokenizeArgs(rawArgs);
  const hasPort = tokens.some((tok) => tok === '--remote-debugging-port' || tok.startsWith('--remote-debugging-port='));
  const hasAddr = tokens.some(
    (tok) => tok === '--remote-debugging-address' || tok.startsWith('--remote-debugging-address='),
  );
  const nextTokens = [...tokens];
  if (!hasPort) nextTokens.push(DEBUG_PORT_FLAG);
  if (!hasAddr) nextTokens.push(DEBUG_ADDR_FLAG);
  return {
    next: nextTokens.join(' '),
    changed: !hasPort || !hasAddr,
  };
}

export function stripDebugFlags(rawArgs: string): { next: string; changed: boolean } {
  const tokens = tokenizeArgs(rawArgs);
  const kept: string[] = [];
  let changed = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok === DEBUG_PORT_FLAG || tok === DEBUG_ADDR_FLAG) {
      changed = true;
      continue;
    }
    if (
      (tok === '--remote-debugging-port' && tokens[i + 1] === '0') ||
      (tok === '--remote-debugging-address' && tokens[i + 1] === '127.0.0.1')
    ) {
      changed = true;
      i += 1;
      continue;
    }
    kept.push(tok);
  }
  return { next: kept.join(' '), changed };
}

export function injectFlagsIntoDesktopExec(line: string): string {
  if (!line.startsWith('Exec=')) return line;
  const rawCmd = line.slice(5);
  if (hasDebugFlags(rawCmd)) return line;
  const placeholderRe = /(\s+%[uUfFiIcCk])+\s*$/;
  const match = rawCmd.match(placeholderRe);
  if (match && match.index !== undefined) {
    return `Exec=${rawCmd.slice(0, match.index)} ${DEBUG_PORT_FLAG} ${DEBUG_ADDR_FLAG}${match[0]}`;
  }
  return `Exec=${rawCmd.trimEnd()} ${DEBUG_PORT_FLAG} ${DEBUG_ADDR_FLAG}`;
}

export function stripFlagsFromDesktopExec(line: string): string {
  if (!line.startsWith('Exec=')) return line;
  const { next } = stripDebugFlags(line.slice(5));
  return `Exec=${next}`;
}
