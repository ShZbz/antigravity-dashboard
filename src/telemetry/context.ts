import type {
  ContextBreakdown,
  ContextBreakdownSection,
  ContextBreakdownSectionKey,
  ContextConversationBreakdown,
  ContextMetrics,
} from '../contracts/metrics.ts';

// The current request's host-reported capacity is the occupancy denominator.
// Provider specifications are separately sourced references, never overrides.

export interface ModelContextReference {
  tokens: number | null;
  label: string;
  kind: string;
  source: string;
  checkedAt: string;
}

export interface ContextMetricsOptions {
  model?: unknown;
  sampledAt?: unknown;
}

const count = (value: unknown): number | null =>
  (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value))) &&
  Number.isSafeInteger(Number(value)) &&
  Number(value) >= 0
    ? Number(value)
    : null;

const aliases = new Map<string, string>([
  ['model_placeholder_m668', 'Orchestrator (Argon)'],
  ['model_placeholder_m669', 'Gemini Flash'],
  ['model_placeholder_m670', 'Gemini Carbon'],
  ['model_placeholder_m417', 'Gemini Argon (High)'],
  ['model_placeholder_m418', 'Gemini Argon (Medium)'],
  ['model_placeholder_m419', 'Gemini Argon (Low)'],
  ['model_placeholder_m461', 'Gemini Hydrogen (High)'],
  ['model_placeholder_m463', 'Gemini Hydrogen (Low)'],
  ['model_placeholder_m525', 'Gemini Hydrogen (High)'],
  ['model_placeholder_m526', 'Gemini Hydrogen (Medium)'],
  ['model_placeholder_m527', 'Gemini Hydrogen (Low)'],
  ['model_placeholder_m528', 'Gemini Hydrogen (XHigh)'],
  ['model_placeholder_m530', 'Gemini Hydrogen (High)'],
  ['model_placeholder_m532', 'Gemini Neon (High)'],
  ['model_placeholder_m533', 'Gemini Neon (Medium)'],
  ['model_placeholder_m535', 'Gemini Neon (XHigh)'],
  ['model_placeholder_m537', 'Orchestrator (Neon)'],
  ['model_placeholder_m427', 'Gemini Carbon (High)'],
  ['model_placeholder_m437', 'Gemini Carbon (Medium)'],
  ['model_placeholder_m400', 'Claude Opus 5.5 (Low)'],
  ['model_placeholder_m401', 'Claude Opus 5.5 (Medium)'],
  ['model_placeholder_m402', 'Claude Opus 5.5 (High)'],
  ['model_placeholder_m403', 'Claude Sonnet 5.5 (Low)'],
  ['model_placeholder_m404', 'Claude Sonnet 5.5 (Medium)'],
  ['model_placeholder_m405', 'Claude Sonnet 5.5 (High)'],
  ['model_placeholder_m198', 'Gemini 3.5 Flash Lite'],
  ['model_placeholder_m299', 'Gemini 3.7 Flash (Medium)'],
  ['model_placeholder_m318', 'Gemini 3.8 Flash (High)'],
  ['model_placeholder_m319', 'Gemini 3.8 Flash (Medium)'],
  ['model_placeholder_m320', 'Gemini 3.8 Flash (Low)'],
  ['model_placeholder_m322', 'Gemini 3.8 Flash'],
  ['model_placeholder_m35', 'Claude Sonnet 4.6 (Thinking)'],
  ['model_placeholder_m26', 'Claude Opus 4.6 (Thinking)'],
  ['model_openai_gpt_oss_120b_medium', 'GPT-OSS 120B (Medium)'],
  ['gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'],
  ['gemini-pro-orchestrator-g1-pro', 'Orchestrator (Argon)'],
  ['gemini-flash-worker-agy', 'Gemini Flash'],
]);

const tierLabels: Record<string, string> = {
  thinking: 'Thinking',
  xhigh: 'XHigh',
  'extra-high': 'Extra High',
  extra: 'Extra',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
  minimal: 'Minimal',
};

const titleCase = (word: string): string =>
  tierLabels[word] || (word ? word[0].toUpperCase() + word.slice(1) : '');

// Placeholder aliases above were checked against the installed host's model
// catalog on 2026-11-14 (m198, m299, m322, m427, m461, m463, m533, m537
// verified against local Pro/Vertex/CLI host DBs on 2026-12-07). Unknown
// placeholders stay unknown, not a family guess.
function identify(model: unknown): { key: string | null; display: string } | null {
  if (typeof model !== 'string') return null;
  let name = model.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 256);
  if (!name) return null;
  name = aliases.get(name.toLowerCase()) || name;
  const normalized = name
    .toLowerCase()
    .replace(/(\d)[._-](\d)/g, '$1.$2')
    .replace(/[\s()_]+/g, '-')
    .replace(/-+$/, '');
  let match = normalized.match(
    /^(?:orchestrator|gemini-pro-orchestrator)-(argon|hydrogen|helium|carbon|neon)$/,
  );
  if (match) {
    return {
      key: `orchestrator-${match[1]}`,
      display: `Orchestrator (${titleCase(match[1])})`,
    };
  }
  if (normalized === 'gemini-pro-orchestrator') {
    return { key: 'gemini-pro-orchestrator', display: 'Orchestrator' };
  }
  if (normalized === 'gemini-flash') {
    return { key: 'gemini-flash', display: 'Gemini Flash' };
  }
  match = normalized.match(
    /^gemini-(?:4-)?(argon|hydrogen|helium|carbon|neon)(?:-(?:s|c|trial|tiered))?(?:-(xhigh|extra-high|extra|high|medium|low|minimal))?$/,
  );
  if (match) {
    return {
      key: `gemini-${match[1]}`,
      display: `Gemini ${titleCase(match[1])}` + (match[2] ? ` (${titleCase(match[2])})` : ''),
    };
  }
  match = normalized.match(/^gemini-(3\.7|3\.8)-flash(?:-(?:n|tiered))?(?:-(high|medium|low))?$/);
  if (match) {
    return {
      key: `gemini-${match[1]}-flash`,
      display: `Gemini ${match[1]} Flash` + (match[2] ? ` (${titleCase(match[2])})` : ''),
    };
  }
  match = normalized.match(/^gemini-3\.5-flash-lite(?:-(high|medium|low))?$/);
  if (match) {
    return {
      key: 'gemini-3.5-flash-lite',
      display: 'Gemini 3.5 Flash Lite' + (match[1] ? ` (${titleCase(match[1])})` : ''),
    };
  }
  match = normalized.match(/^claude-(sonnet|opus)-(4\.6|5\.5)(?:-(thinking|high|medium|low))?(?:-\d{8})?$/);
  if (match) {
    return {
      key: `claude-${match[1]}-${match[2]}`,
      display: `Claude ${titleCase(match[1])} ${match[2]}` + (match[3] ? ` (${titleCase(match[3])})` : ''),
    };
  }
  match = normalized.match(/^gpt-oss-120b(?:-(high|medium|low))?$/);
  if (match) {
    return {
      key: 'gpt-oss-120b',
      display: 'GPT-OSS 120B' + (match[1] ? ` (${titleCase(match[1])})` : ''),
    };
  }
  return { key: null, display: name };
}

export function formatModelName(model: unknown): string | null {
  return identify(model)?.display || null;
}

export function normalizeModelId(model: unknown): string | null {
  const display = formatModelName(model);
  if (!display) return null;
  return (
    display
      .toLowerCase()
      .replace(/[^a-z0-9.]+/g, '-')
      .replace(/^-+|-+$/g, '') || display.toLowerCase()
  );
}

export function isOrchestratorModel(model: unknown): boolean {
  const info = identify(model);
  return (
    Boolean(info?.key?.startsWith('orchestrator-')) ||
    info?.key === 'gemini-pro-orchestrator' ||
    /\borchestrator\b/i.test(info?.display || '')
  );
}

export function modelContextReference(model: unknown): ModelContextReference | null {
  const key = identify(model)?.key;
  if (
    key === 'gemini-carbon' ||
    key === 'gemini-argon' ||
    key === 'gemini-neon' ||
    key === 'gemini-helium' ||
    key === 'gemini-hydrogen'
  ) {
    return {
      tokens: 1048576,
      label: '1,048,576',
      kind: 'provider-input-limit',
      source: `https://ai.google.dev/gemini-api/docs/models/${key}`,
      checkedAt: '2026-12-21',
    };
  }
  if (key === 'gemini-3.8-flash') {
    return {
      tokens: 1048576,
      label: '1,048,576',
      kind: 'provider-input-limit',
      source: 'https://ai.google.dev/gemini-api/docs/models/gemini-3.8-flash',
      checkedAt: '2026-10-14',
    };
  }
  if (key === 'gpt-oss-120b') {
    return {
      tokens: 131072,
      label: '131,072',
      kind: 'provider-context-window',
      source: 'https://developers.openai.com/api/docs/models/gpt-oss-120b',
      checkedAt: '2026-10-14',
    };
  }
  if (/^claude-(sonnet|opus)-(4\.6|5\.5)$/.test(key || '')) {
    return {
      tokens: null,
      label: '1M',
      kind: 'provider-context-window',
      source: `https://platform.claude.com/docs/en/models/${key!.slice(7).replace('.', '-')}/overview`,
      checkedAt: '2026-10-14',
    };
  }
  // Claude's inspected pages state "1M"; preserve that label rather than
  // inventing a precise 1,048,576-token limit or applying it to this host.
  return null;
}

export function modelContextCapacity(model: unknown): number | null {
  return modelContextReference(model)?.tokens ?? null;
}

export function modelCompressionLimit(_model?: unknown): number | null {
  // The inspected host schema has no compaction-threshold field. Neither the
  // provider's capacity nor the host's maxContextTokens proves a trigger value.
  return null;
}

const ALLOWED_BREAKDOWN_SECTION_KEYS = new Set<ContextBreakdownSectionKey>([
  'system_prompt',
  'tools',
  'rules',
  'mcp_tools',
  'skills',
  'subagents',
  'plugins',
  'other',
]);

export function safeContextBreakdown(value: unknown): ContextBreakdown | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const rawOverhead = count(raw.instructionsAndToolsTokens);
  const rawConv = count(raw.conversationTokens);
  if (rawOverhead === null && rawConv === null) return null;
  const instructionsAndToolsTokens = rawOverhead ?? 0;
  const conversationTokens = rawConv ?? 0;
  const sum = instructionsAndToolsTokens + conversationTokens;
  const rawTotal = count(raw.totalTokens);
  const totalTokens = rawTotal !== null && rawTotal > 0 ? rawTotal : sum;
  if (totalTokens <= 0 && instructionsAndToolsTokens <= 0 && conversationTokens <= 0) return null;

  let overheadSections: ContextBreakdownSection[] | undefined;
  if (Array.isArray(raw.overheadSections)) {
    const merged = new Map<ContextBreakdownSectionKey, { tokens: number; itemCount: number }>();
    for (const item of raw.overheadSections.slice(0, 16)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const key = typeof rec.key === 'string' ? (rec.key as ContextBreakdownSectionKey) : null;
      if (!key || !ALLOWED_BREAKDOWN_SECTION_KEYS.has(key)) continue;
      const tokens = count(rec.tokens);
      if (tokens === null || tokens <= 0) continue;
      const itemCount = count(rec.itemCount) ?? 0;
      const prev = merged.get(key);
      if (prev) {
        prev.tokens = Math.min(Number.MAX_SAFE_INTEGER, prev.tokens + tokens);
        prev.itemCount = Math.min(Number.MAX_SAFE_INTEGER, prev.itemCount + itemCount);
      } else {
        merged.set(key, { tokens, itemCount });
      }
    }
    if (merged.size > 0) {
      overheadSections = [...merged.entries()]
        .map(([key, val]) =>
          val.itemCount > 0
            ? { key, tokens: val.tokens, itemCount: val.itemCount }
            : { key, tokens: val.tokens },
        )
        .sort((a, b) => b.tokens - a.tokens || a.key.localeCompare(b.key));
    }
  }

  let conversation: ContextConversationBreakdown | undefined;
  if (raw.conversation && typeof raw.conversation === 'object' && !Array.isArray(raw.conversation)) {
    const c = raw.conversation as Record<string, unknown>;
    const userTokens = count(c.userTokens) ?? 0;
    const assistantTokens = count(c.assistantTokens) ?? 0;
    const toolTokens = count(c.toolTokens) ?? 0;
    const systemTokens = count(c.systemTokens) ?? 0;
    const checkpointTokens = count(c.checkpointTokens) ?? 0;
    const errorTokens = count(c.errorTokens) ?? 0;
    const messageCount = count(c.messageCount) ?? 0;
    const checkpointCount = count(c.checkpointCount) ?? 0;
    const convSum =
      userTokens + assistantTokens + toolTokens + systemTokens + checkpointTokens + errorTokens;
    if (messageCount > 0 || convSum > 0) {
      conversation = {
        userTokens,
        assistantTokens,
        toolTokens,
        systemTokens,
        checkpointTokens,
        errorTokens,
        messageCount,
        checkpointCount,
      };
    }
  }

  return {
    instructionsAndToolsTokens,
    conversationTokens,
    totalTokens,
    ...(overheadSections ? { overheadSections } : {}),
    ...(conversation ? { conversation } : {}),
  };
}

export function contextMetrics(
  metadata: unknown,
  { model = null, sampledAt = null }: ContextMetricsOptions = {},
): ContextMetrics | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const meta = metadata as Record<string, unknown>;
  const usedTokens = count(meta.estimatedTokensUsed);
  const rawMax = count(meta.maxContextTokens);
  if (usedTokens === null) return null;
  const maxTokens = rawMax !== null && rawMax > 0 ? rawMax : null;
  const reference = modelContextReference(model);
  const breakdown = safeContextBreakdown(meta.breakdown);
  return {
    usedTokens,
    maxTokens,
    remainingTokens: maxTokens === null ? null : Math.max(0, maxTokens - usedTokens),
    usedFraction: maxTokens === null ? null : usedTokens / maxTokens,
    remainingFraction: maxTokens === null ? null : Math.max(0, 1 - usedTokens / maxTokens),
    capacitySource: maxTokens === null ? null : 'host-reported',
    providerMaxTokens: reference?.tokens ?? null,
    providerCapacityLabel: reference?.label ?? null,
    providerCapacitySource: reference?.source ?? null,
    providerCapacityKind: reference?.kind ?? null,
    providerCapacityCheckedAt: reference?.checkedAt ?? null,
    compressionLimit: null,
    compressionFraction: null,
    compressionSource: null,
    model: formatModelName(model),
    sampledAt:
      typeof sampledAt === 'string' && Number.isFinite(Date.parse(sampledAt))
        ? new Date(sampledAt).toISOString()
        : null,
    source: 'Antigravity context window metadata',
    estimated: true,
    ...(breakdown ? { breakdown } : {}),
  };
}

export function safeContext(value: unknown): ContextMetrics | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  // Recalculate all derived fields and provider references. Never trust ratios,
  // arbitrary source URLs, unsupported limits or additional saved properties.
  return contextMetrics(
    {
      estimatedTokensUsed: raw.usedTokens,
      maxContextTokens: raw.maxTokens,
      breakdown: raw.breakdown,
    },
    { model: raw.model, sampledAt: raw.sampledAt },
  );
}
