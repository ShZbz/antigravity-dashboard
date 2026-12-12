import type { ProjectKind } from '../../../contracts/usage.ts';
import type { LedgerProjectFileSummary } from '../../../platform/native-bridge.ts';
import { HASH_RE, type LedgerDocument } from '../types.ts';

export interface SummaryMetaEntry {
  cid: string;
  title: string;
  preview: string;
  lastModifiedTime: number;
  workspaceUris: string[];
  projectId: string;
  parentConversationId: string;
  source: string;
  agentName: string;
}

export interface ResolvedProject {
  projectKey: string;
  name: string;
  kind: ProjectKind;
  workspacePath?: string;
}

const MAX_PARENT_HOPS = 16;
const WORKTREE_RE =
  /(?:^|\/)(?:\.gemini\/antigravity|\.antigravity|\.git)\/worktrees\/([^/]+)(?:\/|$)/i;
const GENERIC_WORKTREE_RE = /\/worktrees\/([^/]+)\//i;

export function cleanText(raw: string | undefined | null): string {
  return typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
}

export function truncateLabel(text: string, maxLen = 64): string {
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

export function normalizeUriPath(uri: string): string {
  let out = uri.trim();
  if (!out || out === 'outside-of-project' || out === 'default-cli-project') return '';
  if (out.startsWith('file://')) {
    out = out.slice('file://'.length);
    if (out.startsWith('/') && /^\/[a-zA-Z](?:%3A|:)/.test(out)) {
      out = out.slice(1);
    }
    try {
      out = decodeURIComponent(out);
    } catch {
      // Keep original string if URI percent-encoding is malformed.
    }
  }
  out = out.replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^[a-zA-Z]:/.test(out)) {
    out = `${out[0].toLowerCase()}${out.slice(1)}`;
  }
  return out;
}

export function extractWorktreeRepo(normalizedPath: string): string {
  const m1 = WORKTREE_RE.exec(normalizedPath);
  if (m1?.[1]) return m1[1];
  const m2 = GENERIC_WORKTREE_RE.exec(normalizedPath);
  return m2?.[1] || '';
}

export function pathBasename(pathStr: string): string {
  const cleaned = pathStr.replace(/\/+$/, '');
  const idx = cleaned.lastIndexOf('/');
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

export function buildProjectResolver(metaByCid: Map<string, SummaryMetaEntry>) {
  const canonicalPathByProjectId = new Map<string, string>();
  const canonicalPathByBasename = new Map<string, string>();
  const resolvedCache = new Map<string, ResolvedProject>();

  for (const meta of metaByCid.values()) {
    for (const uri of meta.workspaceUris) {
      const normalized = normalizeUriPath(uri);
      if (!normalized || extractWorktreeRepo(normalized)) continue;
      const base = pathBasename(normalized).toLowerCase();
      if (base && !canonicalPathByBasename.has(base)) {
        canonicalPathByBasename.set(base, normalized);
      }
      if (
        meta.projectId &&
        meta.projectId !== 'outside-of-project' &&
        meta.projectId !== 'default-cli-project' &&
        !canonicalPathByProjectId.has(meta.projectId)
      ) {
        canonicalPathByProjectId.set(meta.projectId, normalized);
      }
    }
  }

  function resolve(cid: string, doc?: LedgerDocument | null): ResolvedProject {
    const key = cid.toLowerCase();
    const cached = resolvedCache.get(key);
    if (cached && !doc) return cached;

    if (doc?.metadata?.source === 'remote-manual') {
      const name = cleanText(doc.metadata.projectName) || 'remote';
      return { projectKey: `remote:${name.toLowerCase()}`, name, kind: 'remote' };
    }

    const chosenMeta: SummaryMetaEntry | undefined = metaByCid.get(key);
    let projectId = chosenMeta?.projectId || '';
    let source = chosenMeta?.source || '';
    let uris = chosenMeta?.workspaceUris || [];

    // Inherit workspace/project from parent chain when a subagent omits them.
    let cursor = chosenMeta?.parentConversationId;
    const seen = new Set<string>([key]);
    let hops = 0;
    while (cursor && hops < MAX_PARENT_HOPS) {
      const pKey = cursor.toLowerCase();
      if (seen.has(pKey)) break;
      seen.add(pKey);
      const pMeta = metaByCid.get(pKey);
      if (!pMeta) break;
      if (!uris.length && pMeta.workspaceUris.length) uris = pMeta.workspaceUris;
      if (!projectId && pMeta.projectId) projectId = pMeta.projectId;
      if (!source && pMeta.source) source = pMeta.source;
      if (uris.length && projectId) break;
      cursor = pMeta.parentConversationId;
      hops += 1;
    }

    const isRemote = cid.includes('/');
    let out: ResolvedProject;
    if (
      projectId === 'default-cli-project' ||
      source === 'CORTEX_TRAJECTORY_SOURCE_CLI' ||
      uris.some((u) => u.trim() === 'default-cli-project')
    ) {
      out = { projectKey: 'cli', name: 'cli', kind: 'cli' };
    } else {
      const normalizedList = uris.map(normalizeUriPath).filter(Boolean);
      const primaryNonWorktree = normalizedList.find((p) => !extractWorktreeRepo(p));
      const mappedFromProjectId = projectId ? canonicalPathByProjectId.get(projectId) : undefined;
      const resolvedPath = primaryNonWorktree || mappedFromProjectId;

      if (resolvedPath) {
        out = {
          projectKey: `project:${resolvedPath.toLowerCase()}`,
          name: pathBasename(resolvedPath) || resolvedPath,
          kind: isRemote ? 'remote' : 'project',
          workspacePath: resolvedPath,
        };
      } else {
        const worktreeRepo = normalizedList.map(extractWorktreeRepo).find(Boolean);
        if (worktreeRepo) {
          const matchedPath = canonicalPathByBasename.get(worktreeRepo.toLowerCase());
          if (matchedPath) {
            out = {
              projectKey: `project:${matchedPath.toLowerCase()}`,
              name: pathBasename(matchedPath) || worktreeRepo,
              kind: 'project',
              workspacePath: matchedPath,
            };
          } else {
            out = {
              projectKey: `project:worktree:${worktreeRepo.toLowerCase()}`,
              name: worktreeRepo,
              kind: 'project',
            };
          }
        } else if (isRemote) {
          const prefix = cid.slice(0, cid.indexOf('/'));
          const cleanPid = projectId && projectId !== 'outside-of-project' ? projectId : '';
          out = {
            projectKey: `remote:${(cleanPid || prefix).toLowerCase()}`,
            name: cleanPid || `remote (${prefix})`,
            kind: 'remote',
          };
        } else {
          out = { projectKey: 'conversations', name: 'conversations', kind: 'conversations' };
        }
      }
    }

    if (!doc) resolvedCache.set(key, out);
    return out;
  }

  return { resolve };
}

export type ProjectResolver = ReturnType<typeof buildProjectResolver>;

export function resolveProjectForSummary(
  resolver: ProjectResolver,
  cid: string,
  file: LedgerProjectFileSummary,
): ResolvedProject {
  if (file.source === 'remote-manual') {
    const name = cleanText(file.projectName) || 'remote';
    return { projectKey: `remote:${name.toLowerCase()}`, name, kind: 'remote' };
  }
  return resolver.resolve(cid);
}

export function resolveRootAncestor(
  cid: string,
  metaByCid: Map<string, SummaryMetaEntry>,
): { rootId: string | null; rootTitle: string | null } {
  const meta = metaByCid.get(cid.toLowerCase());
  if (!meta?.parentConversationId) return { rootId: null, rootTitle: null };

  let current = meta.parentConversationId;
  let rootKey = current.toLowerCase();
  const seen = new Set<string>([cid.toLowerCase()]);
  for (let i = 0; i < MAX_PARENT_HOPS && current; i++) {
    const key = current.toLowerCase();
    if (seen.has(key)) break;
    seen.add(key);
    rootKey = key;
    const pMeta = metaByCid.get(key);
    if (!pMeta?.parentConversationId) break;
    current = pMeta.parentConversationId;
  }

  const rootMeta = metaByCid.get(rootKey);
  const rootId = rootMeta?.cid || current || rootKey;
  const rootTitle = rootMeta
    ? rootMeta.title || (rootMeta.preview ? truncateLabel(rootMeta.preview, 64) : null)
    : null;
  return { rootId, rootTitle };
}

export function resolveConversationTitle(
  cid: string,
  metaByCid: Map<string, SummaryMetaEntry>,
  file?: Pick<LedgerProjectFileSummary, 'note' | 'projectName'> | null,
): string {
  const meta = metaByCid.get(cid.toLowerCase());
  if (meta?.title) return meta.title;
  if (meta?.preview) return truncateLabel(meta.preview, 64);

  if (meta?.parentConversationId) {
    let cursor: string | undefined = meta.parentConversationId;
    const seen = new Set<string>([cid.toLowerCase()]);
    for (let i = 0; i < MAX_PARENT_HOPS && cursor; i++) {
      const pKey = cursor.toLowerCase();
      if (seen.has(pKey)) break;
      seen.add(pKey);
      const pMeta = metaByCid.get(pKey);
      if (!pMeta) break;
      const pTitle = pMeta.title || (pMeta.preview ? truncateLabel(pMeta.preview, 40) : '');
      if (pTitle) {
        return meta.agentName ? `${pTitle} · ${meta.agentName}` : `${pTitle} · subagent`;
      }
      cursor = pMeta.parentConversationId;
    }
    if (meta.agentName) return `${meta.agentName} (${cid.slice(0, 8)})`;
  }

  const docNote = cleanText(file?.note);
  if (docNote && !HASH_RE.test(docNote)) return truncateLabel(docNote, 64);
  const docProj = cleanText(file?.projectName);
  if (docProj && !HASH_RE.test(docProj)) return truncateLabel(docProj, 64);

  if (meta?.projectId === 'default-cli-project' || meta?.source === 'CORTEX_TRAJECTORY_SOURCE_CLI') {
    return `cli · ${cid.slice(0, 8)}`;
  }
  if (cid.includes('/')) {
    const slash = cid.indexOf('/');
    const prefix = cid.slice(0, slash);
    const tail = cid.slice(slash + 1);
    return `${prefix} · ${tail.slice(0, 8)}`;
  }
  return `Session ${cid.slice(0, 8)}`;
}
