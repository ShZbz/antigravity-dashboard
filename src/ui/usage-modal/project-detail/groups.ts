import type { ProjectConversationItem } from '../../../contracts/usage.ts';

export interface MergedSessionGroup {
  id: string;
  title: string;
  uncached: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  total: number;
  requests: number;
  share: number;
  isRemote: boolean;
  selfTotal: number;
  selfRequests: number;
  selfUncached: number;
  selfCacheRead: number;
  selfOutput: number;
  subagents: ProjectConversationItem[];
}

export interface SubagentTipEntry {
  title: string;
  stats: {
    total: number;
    share: number;
    requests: number;
    uncached: number;
    cacheRead: number;
    output: number;
  };
}

export const INITIAL_VISIBLE_MAIN = 10;

export const DONUT_PALETTE = [
  '#5b8ff9',
  '#5ad8a6',
  '#5d7092',
  '#f6bd16',
  '#e86452',
  '#6dc8ec',
  '#945fb9',
  '#ff9845',
  '#1e9493',
  '#ff99c3',
  '#269a99',
  '#9270ca',
  '#52c41a',
  '#fa8c16',
  '#2f54eb',
] as const;

export function buildMergedGroups(
  items: ProjectConversationItem[],
  totalTokens: number,
): MergedSessionGroup[] {
  const mainByTitle = new Map<string, ProjectConversationItem>();
  for (const item of items) {
    if (!item.isSubagent) mainByTitle.set(item.title.toLowerCase(), item);
  }

  const groups = new Map<string, MergedSessionGroup>();
  for (const item of items) {
    const inferredRoot =
      item.isSubagent && !item.rootId && item.title.includes(' · ')
        ? mainByTitle.get(item.title.slice(0, item.title.lastIndexOf(' · ')).toLowerCase())
        : undefined;
    const rawRootId = item.isSubagent ? item.rootId || inferredRoot?.id || item.id : item.id;
    const key = rawRootId.toLowerCase();

    let group = groups.get(key);
    if (!group) {
      const rootTitle = item.isSubagent
        ? item.rootTitle || inferredRoot?.title || item.title.split(' · ')[0] || item.title
        : item.title;
      group = {
        id: rawRootId,
        title: rootTitle,
        uncached: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        total: 0,
        requests: 0,
        share: 0,
        isRemote: item.isRemote,
        selfTotal: 0,
        selfRequests: 0,
        selfUncached: 0,
        selfCacheRead: 0,
        selfOutput: 0,
        subagents: [],
      };
      groups.set(key, group);
    }

    group.uncached += item.uncached;
    group.cacheRead += item.cacheRead;
    group.cacheWrite += item.cacheWrite;
    group.output += item.output;
    group.total += item.total;
    group.requests += item.requests;
    if (item.isSubagent) {
      group.subagents.push(item);
    } else {
      group.title = item.title;
      group.isRemote = item.isRemote;
      group.selfTotal += item.total;
      group.selfRequests += item.requests;
      group.selfUncached += item.uncached;
      group.selfCacheRead += item.cacheRead;
      group.selfOutput += item.output;
    }
  }

  const result = Array.from(groups.values());
  for (const g of result) {
    g.share = totalTokens > 0 ? g.total / totalTokens : 0;
    g.subagents.sort((a, b) => b.total - a.total || a.title.localeCompare(b.title));
  }
  result.sort((a, b) => b.total - a.total || a.title.localeCompare(b.title));
  return result;
}

export function subagentDisplayLabel(sub: ProjectConversationItem, parentTitle: string): string {
  if (sub.agentName) return sub.agentName;
  const prefix = `${parentTitle} · `;
  if (sub.title.startsWith(prefix)) return sub.title.slice(prefix.length) || sub.title;
  const idx = sub.title.lastIndexOf(' · ');
  return idx >= 0 ? sub.title.slice(idx + 3) || sub.title : sub.title;
}
