import type {
  ContextBreakdown,
  ContextBreakdownSectionKey,
  ContextMetrics,
} from '../../contracts/index.ts';
import type { I18nKey } from '../i18n/dictionary-en.ts';
import { clampRatio } from '../shared/interactive-donut.ts';
import type { PanelDomContext } from './types.ts';

export interface ContextDonutSlice {
  id: string;
  label: string;
  tokens: number;
  share: number;
  color: string;
  isFree: boolean;
}

export interface ContextConversationBreakdownItem {
  label: string;
  meta?: string;
  tokens: number;
  color: string;
}

export const SECTION_LABEL_KEYS: Record<ContextBreakdownSectionKey, I18nKey> = {
  system_prompt: 'ctxSecSystemPrompt',
  tools: 'ctxSecTools',
  rules: 'ctxSecRules',
  mcp_tools: 'ctxSecMcpTools',
  skills: 'ctxSecSkills',
  subagents: 'ctxSecSubagents',
  plugins: 'ctxSecPlugins',
  other: 'ctxSecOther',
};

export function contextBreakdownSignature(b: ContextBreakdown): string {
  let out = `${b.instructionsAndToolsTokens}|${b.conversationTokens}|${b.totalTokens}`;
  const sections = b.overheadSections;
  if (sections && sections.length) {
    out += '|S:';
    for (let i = 0; i < sections.length; i++) {
      const s = sections[i];
      if (i > 0) out += ',';
      out += `${s.key}:${s.tokens}:${s.itemCount ?? ''}`;
    }
  }
  const c = b.conversation;
  if (c) {
    out += `|C:${c.userTokens},${c.assistantTokens},${c.toolTokens},${c.systemTokens},${c.checkpointTokens},${c.errorTokens},${c.messageCount},${c.checkpointCount}`;
  }
  return out;
}

export function formatSharePct(share: number, tokens: number): string {
  const pct = share * 100;
  if (tokens > 0 && pct > 0 && pct < 1) return '<1%';
  return `${Math.round(pct)}%`;
}

export function buildContextSlices(
  ctx: PanelDomContext,
  context: ContextMetrics,
  breakdown: ContextBreakdown,
): { slices: ContextDonutSlice[]; denom: number } {
  const t = ctx.language.t;
  const hasCapacity = typeof context.maxTokens === 'number' && context.maxTokens > 0;
  const denom = hasCapacity
    ? Math.max(context.maxTokens!, context.usedTokens, breakdown.totalTokens, 1)
    : Math.max(context.usedTokens, breakdown.totalTokens, 1);

  const slices: ContextDonutSlice[] = [];
  if (breakdown.instructionsAndToolsTokens > 0) {
    slices.push({
      id: 'overhead',
      label: t('contextInstructionsAndTools'),
      tokens: breakdown.instructionsAndToolsTokens,
      share: clampRatio(breakdown.instructionsAndToolsTokens / denom),
      color: 'var(--ctx-slice-overhead)',
      isFree: false,
    });
  }

  const conv = breakdown.conversation;
  const convTokens = breakdown.conversationTokens;
  if (convTokens > 0) {
    const bucketSum = conv
      ? conv.toolTokens +
        conv.assistantTokens +
        conv.userTokens +
        conv.checkpointTokens +
        conv.systemTokens +
        conv.errorTokens
      : 0;
    if (conv && bucketSum > 0) {
      const scale = convTokens / bucketSum;
      const sysCpRaw = conv.checkpointTokens + conv.systemTokens + conv.errorTokens;
      const sysCpLabel =
        conv.checkpointTokens > 0 && conv.systemTokens === 0 && conv.errorTokens === 0
          ? t('ctxConvCheckpoint')
          : t('ctxConvSystemAndCheckpoint');
      const parts: Array<{ id: string; label: string; raw: number; color: string }> = [
        { id: 'conv_tool', label: t('ctxConvTool'), raw: conv.toolTokens, color: 'var(--ctx-slice-tool)' },
        { id: 'conv_assistant', label: t('ctxConvAssistant'), raw: conv.assistantTokens, color: 'var(--ctx-slice-assistant)' },
        { id: 'conv_user', label: t('ctxConvUser'), raw: conv.userTokens, color: 'var(--ctx-slice-user)' },
        { id: 'conv_sys', label: sysCpLabel, raw: sysCpRaw, color: 'var(--ctx-slice-system)' },
      ];
      for (const p of parts) {
        if (p.raw <= 0) continue;
        const scaled = Math.round(p.raw * scale);
        slices.push({
          id: p.id,
          label: p.label,
          tokens: scaled,
          share: clampRatio(scaled / denom),
          color: p.color,
          isFree: false,
        });
      }
    } else {
      slices.push({
        id: 'conversation',
        label: t('contextConversation'),
        tokens: convTokens,
        share: clampRatio(convTokens / denom),
        color: 'var(--ctx-slice-conv)',
        isFree: false,
      });
    }
  }

  const usedShareSum = slices.reduce((acc, s) => acc + s.share, 0);
  if (usedShareSum > 1) {
    for (const s of slices) s.share = s.share / usedShareSum;
  }

  if (hasCapacity) {
    const freeTokens =
      context.remainingTokens !== null
        ? context.remainingTokens
        : Math.max(0, context.maxTokens! - context.usedTokens);
    slices.push({
      id: 'free',
      label: t('contextFree'),
      tokens: freeTokens,
      share: clampRatio(freeTokens / denom),
      color: 'var(--ctx-slice-free)',
      isFree: true,
    });
  }

  return { slices, denom };
}

export function buildConversationBreakdownItems(
  t: PanelDomContext['language']['t'],
  conv: ContextBreakdown['conversation'],
): ContextConversationBreakdownItem[] {
  if (!conv) return [];
  const rawBuckets: ContextConversationBreakdownItem[] = [
    { label: t('ctxConvTool'), tokens: conv.toolTokens, color: 'var(--ctx-slice-tool)' },
    { label: t('ctxConvAssistant'), tokens: conv.assistantTokens, color: 'var(--ctx-slice-assistant)' },
    { label: t('ctxConvUser'), tokens: conv.userTokens, color: 'var(--ctx-slice-user)' },
    {
      label: t('ctxConvCheckpoint'),
      meta: conv.checkpointCount > 0 ? `×${conv.checkpointCount}` : undefined,
      tokens: conv.checkpointTokens,
      color: 'var(--ctx-slice-system)',
    },
    { label: t('ctxConvSystem'), tokens: conv.systemTokens, color: 'var(--ctx-slice-system)' },
    { label: t('ctxConvError'), tokens: conv.errorTokens, color: 'var(--pulse-danger)' },
  ];
  return rawBuckets.filter((item) => item.tokens > 0).sort((a, b) => b.tokens - a.tokens);
}
