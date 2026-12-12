// Discover IDs and local SQLite paths; SQLite bodies are read on demand via native-bridge.
import { existsSync } from 'node:fs';
import { lstat, opendir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { isErrnoCode, sha256Hex, STRICT_GUID_RE } from '../../shared/runtime-utils.ts';

export const conversationId = STRICT_GUID_RE;

export type ConversationHost = 'app' | 'ide';

export interface LocalConversationEntry {
  id: string;
  signature: string;
  readSignature: () => Promise<string | null>;
  dbPath?: string;
}

/**
 * Returns the default local `conversations/` directory for an Antigravity host (`app` or `ide`).
 */
export function defaultConversationsDir(
  host: ConversationHost = 'app',
  home: string = homedir(),
): string {
  return join(home, '.gemini', host === 'ide' ? 'antigravity-ide' : 'antigravity', 'conversations');
}

/**
 * Resolves the absolute `.db` file path for a conversation ID if it exists on disk.
 */
export function resolveLocalConversationDbPath(
  id: string,
  conversationsDir: string | null | undefined = defaultConversationsDir(),
): string | null {
  if (typeof id !== 'string' || !conversationId.test(id)) return null;
  if (!conversationsDir || typeof conversationsDir !== 'string') return null;
  const candidate = join(conversationsDir, `${id.toLowerCase()}.db`);
  if (existsSync(candidate)) return candidate;
  if (id !== id.toLowerCase()) {
    const exactCandidate = join(conversationsDir, `${id}.db`);
    if (existsSync(exactCandidate)) return exactCandidate;
  }
  return null;
}

/**
 * Resolve the host's local `.gemini/antigravity` root directory from a client instance.
 * Returns `null` for synthetic mock clients (`Object.hasOwn(client, 'call')`) unless an explicit
 * `conversationsDir` was provided, preventing tests from ever touching the developer's home directory.
 */
export function resolveLocalAntigravityDir(
  client: unknown,
  explicitDirOverride?: string | null,
): { rootDir: string; conversationsDir: string } | null {
  if (typeof explicitDirOverride === 'string' && explicitDirOverride.length > 0) {
    return { rootDir: dirname(explicitDirOverride), conversationsDir: explicitDirOverride };
  }
  if (!client || typeof client !== 'object') return null;
  const c = client as {
    conversationsDir?: string | null;
    reader?: { conversationsDir?: string | null } | null;
    paths?: () => { home?: string; conversationsDir?: string };
    profile?: unknown;
  };
  const explicitDir = c.conversationsDir ?? c.reader?.conversationsDir ?? null;
  if (typeof explicitDir === 'string' && explicitDir.length > 0) {
    return { rootDir: dirname(explicitDir), conversationsDir: explicitDir };
  }
  if (Object.hasOwn(c, 'call') || typeof c.paths !== 'function') {
    return null;
  }
  try {
    const p = c.paths();
    if (typeof p?.conversationsDir === 'string' && p.conversationsDir.length > 0) {
      return { rootDir: dirname(p.conversationsDir), conversationsDir: p.conversationsDir };
    }
    if (typeof p?.home === 'string' && p.home.length > 0) {
      const host: ConversationHost = typeof c.profile === 'string' && c.profile.length > 0 ? 'ide' : 'app';
      const conversationsDir = defaultConversationsDir(host, p.home);
      return { rootDir: dirname(conversationsDir), conversationsDir };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Resolves a conversation's local `.db` path from a client instance (optionally delegating to
 * `client.reader.resolveDbPath` when `delegateReader` is set), preserving mock client isolation.
 */
export function resolveClientConversationDbPath(
  client: unknown,
  id: string,
  options?: { explicitDir?: string | null; delegateReader?: boolean },
): string | null {
  if (options?.delegateReader) {
    const reader = (
      client as { reader?: { resolveDbPath?: (cid: string) => string | null } | null } | null
    )?.reader;
    if (typeof reader?.resolveDbPath === 'function') {
      return reader.resolveDbPath(id);
    }
  }
  const resolved = resolveLocalAntigravityDir(client, options?.explicitDir);
  return resolved ? resolveLocalConversationDbPath(id, resolved.conversationsDir) : null;
}

export interface DiscoverLocalConversationsOptions {
  host?: string;
  home?: string;
  limit?: number;
}

export interface DiscoverLocalConversationsResult {
  conversations: LocalConversationEntry[];
  errors: number;
}

interface ConversationPart {
  file: string;
  directory: boolean;
}

interface BigIntStatLike {
  size: bigint | number;
  mtimeNs?: bigint;
  ctimeNs?: bigint;
  mtimeMs?: number;
  ctimeMs?: number;
  ino: bigint | number;
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
  isFile(): boolean;
}

const isMissingCode = (error: unknown): boolean => isErrnoCode(error, 'ENOENT', 'ENOTDIR');

async function stamp(file: string, directory = false): Promise<string | null> {
  try {
    const s = (await (lstat as (p: string, opts: { bigint: true }) => Promise<BigIntStatLike>)(
      file,
      { bigint: true },
    ));
    if (s.isSymbolicLink() || !(directory ? s.isDirectory() : s.isFile())) return null;
    return [s.size, s.mtimeNs ?? s.mtimeMs ?? 0, s.ctimeNs ?? s.ctimeMs ?? 0, s.ino]
      .map(String)
      .join(':');
  } catch (error) {
    if (isMissingCode(error)) return null;
    throw error;
  }
}

/**
 * Discover local conversation IDs and metadata-only change signatures for a host installation.
 */
export async function discoverLocalConversations({
  host,
  home = homedir(),
  limit = 20000,
}: DiscoverLocalConversationsOptions = {}): Promise<DiscoverLocalConversationsResult> {
  if (host !== 'app' && host !== 'ide') {
    throw new Error('Explicit conversation host is required');
  }
  const base = join(home, '.gemini', host === 'ide' ? 'antigravity-ide' : 'antigravity');
  const files = new Map<string, ConversationPart[]>();
  let errors = 0;
  let visited = 0;
  let baseChecked = false;
  let baseOk = false;

  const roots: ReadonlyArray<readonly [string, boolean]> = [
    ['conversations', false],
    ['brain', true],
  ];

  for (const [name, directory] of roots) {
    const root = join(base, name);
    try {
      // Do not follow a redirected host root into another installation.
      if (!baseChecked) {
        baseOk = Boolean(await stamp(base, true));
        baseChecked = true;
      }
      if (!baseOk || !(await stamp(root, true))) continue;
      const dir = await opendir(root);
      for await (const entry of dir) {
        if (++visited > limit) throw new Error('Conversation discovery budget exceeded');
        if (entry.isSymbolicLink() || !(directory ? entry.isDirectory() : entry.isFile())) continue;
        const id = directory
          ? entry.name
          : entry.name.endsWith('.db')
            ? entry.name.slice(0, -3)
            : '';
        if (!conversationId.test(id)) continue;
        const key = id.toLowerCase();
        const parts = files.get(key) || [];
        parts.push({ file: join(root, entry.name), directory });
        files.set(key, parts);
      }
    } catch (error) {
      if (!isMissingCode(error)) errors++;
    }
    if (visited > limit) break;
  }

  const entries = [...files.entries()];
  const slots = new Array<LocalConversationEntry | undefined>(entries.length);
  let cursor = 0;

  const worker = async (): Promise<void> => {
    while (cursor < entries.length) {
      const index = cursor++;
      const [id, parts] = entries[index];
      const readSignature = async (): Promise<string | null> => {
        const rows = await Promise.all(
          parts.map(async ({ file, directory }): Promise<Array<[string, string | null]> | null> => {
            if (directory) {
              const value = await stamp(file, true);
              return value === null ? null : [['brain', value]];
            }
            const [value, wal] = await Promise.all([stamp(file, false), stamp(`${file}-wal`)]);
            return value === null ? null : [['db', value], ['wal', wal]];
          }),
        );
        const values: Array<[string, string | null]> = [];
        for (const row of rows) {
          if (row === null) return null;
          values.push(...row);
        }
        return sha256Hex(JSON.stringify(values));
      };
      try {
        const signature = await readSignature();
        if (signature) {
          const dbPart = parts.find((p) => !p.directory && p.file.toLowerCase().endsWith('.db'));
          slots[index] = dbPart
            ? { id, signature, readSignature, dbPath: dbPart.file }
            : { id, signature, readSignature };
        }
      } catch {
        errors++;
      }
    }
  };

  const poolSize = Math.min(16, entries.length);
  if (poolSize > 0) {
    await Promise.all(Array.from({ length: poolSize }, worker));
  }

  const conversations: LocalConversationEntry[] = [];
  for (const item of slots) {
    if (item) conversations.push(item);
  }
  return { conversations, errors };
}
