#!/usr/bin/env node
/**
 * Zero-dependency official model & API pricing sync checker for Antigrative Dashboard.
 * Fetches official Antigravity, Gemini API, and Claude API Markdown docs, parses
 * standard-tier rates (including date-scheduled price changes), compares against
 * src/shared/pricing.ts and optional local usage ledgers, and emits compact JSON.
 */

import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const OFFICIAL_SOURCES = Object.freeze({
  antigravityModels: Object.freeze(['https://antigravity.google/docs/models.md']),
  geminiPricing: Object.freeze([
    'https://aistudio.google.com/docs/pricing.md',
    'https://ai.google.dev/gemini-api/docs/pricing.md.txt',
  ]),
  claudePricing: Object.freeze([
    'https://platform.claude.com/docs/en/about-claude/pricing.md',
    'https://docs.anthropic.com/en/docs/about-claude/pricing.md',
  ]),
});

const USER_AGENT = 'antigrative-dashboard-sync/1.0';
const DEFAULT_TIMEOUT_MS = 15_000;
const RATE_EPS = 1e-9;

const MONTHS = Object.freeze({
  january: 1, jan: 1,
  february: 2, feb: 2,
  march: 3, mar: 3,
  april: 4, apr: 4,
  may: 5,
  june: 6, jun: 6,
  july: 7, jul: 7,
  august: 8, aug: 8,
  september: 9, sep: 9, sept: 9,
  october: 10, oct: 10,
  november: 11, nov: 11,
  december: 12, dec: 12,
});

const GEMINI_SKIP_SECTION_RE =
  /\b(?:tts|image|live|audio|embedding|robotics|decision|lyria|genie|transcribe|translate|nano\s+banana|omni|veo|imagen|gemma|duplex)\b/i;

const PLACEHOLDER_MODEL_RE = /^MODEL_PLACEHOLDER_M\d+\b/i;

const DEFAULT_PAREN_SUFFIX_RE =
  /\s*\((?:orchestrator|xhigh|high|medium|low|minimal|extra|thinking|tiered|trial|preview(?:\b[^)]*)?|exp(?:erimental)?(?:\b[^)]*)?|fast|quality|\d{4}-\d{2}-\d{2})\)\s*$/i;

const DEFAULT_BARE_SUFFIX_RE =
  /(?:[\s-]+(?:orchestrator|xhigh|high|medium|low|minimal|extra|thinking|tiered|trial|preview(?:[\s-]+[a-z0-9]{1,10})*|exp(?:erimental)?(?:[\s-]+[a-z0-9]{1,10})*|latest|n|\d{4}-\d{2}-\d{2}|\d{8}))$/i;

const DEFAULT_HOST_SUFFIX_RE =
  /^(gemini(?:[\s-]+4)?[\s-]+(?:carbon|argon|neon|hydrogen|helium))-(?:s|c)$/i;

const DEFAULT_TOKEN_CASE = Object.freeze({
  claude: 'Claude',
  opus: 'Opus',
  sonnet: 'Sonnet',
  haiku: 'Haiku',
  gemini: 'Gemini',
  flash: 'Flash',
  lite: 'Lite',
  pro: 'Pro',
  argon: 'Argon',
  hydrogen: 'Hydrogen',
  carbon: 'Carbon',
  neon: 'Neon',
  helium: 'Helium',
  gpt: 'GPT',
  oss: 'OSS',
  orchestrator: 'Orchestrator',
});

function roundPrice(value) {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function formatLocalIsoDate(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function parseDateToIso(raw) {
  const text = String(raw ?? '').trim();
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) {
    const [, y, m, d] = iso;
    const mi = Number(m);
    const di = Number(d);
    if (mi >= 1 && mi <= 12 && di >= 1 && di <= 31) return `${y}-${m}-${d}`;
    return null;
  }
  const named = text.match(/^([A-Za-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})$/);
  if (!named) return null;
  const monthNum = MONTHS[named[1].toLowerCase()];
  const dayNum = Number(named[2]);
  const yearNum = Number(named[3]);
  if (!monthNum || dayNum < 1 || dayNum > 31 || yearNum < 2000 || yearNum > 2100) {
    return null;
  }
  return `${yearNum}-${String(monthNum).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
}

function decodeHtmlEntities(text) {
  return String(text ?? '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&le;/gi, '<=')
    .replace(/&ge;/gi, '>=')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function stripRealHtmlTags(html) {
  return decodeHtmlEntities(
    String(html ?? '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|li|tr)>/gi, '\n')
      .replace(/<sup[^>]*>[\s\S]*?<\/sup>/gi, '')
      .replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[^>]*)?>/g, ''),
  );
}

function splitMarkdownTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  return trimmed.split('|').map((cell) => cell.trim());
}

function isMarkdownSeparatorRow(cells) {
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c.trim()));
}

function normalizeGeminiSectionTitle(rawTitle) {
  let title = String(rawTitle ?? '')
    .replace(/\s*\{#[^}]+\}\s*$/, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\uFE0F]/gu, '')
    .replace(/[†‡*]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  title = title.replace(/\bFlash-Lite\b/gi, 'Flash Lite');
  title = title.replace(/\s+Preview$/i, '').trim();
  return title;
}

/**
 * Parse Antigravity's official `models.md` (`## Reasoning model` table).
 */
export function parseAntigravityModels(markdown) {
  const warnings = [];
  const models = [];
  const seen = new Set();
  const text = String(markdown ?? '');

  const headingMatch = text.match(/^##\s+Reasoning models?\b[^\r\n]*/im);
  if (!headingMatch || headingMatch.index === undefined) {
    warnings.push('antigravity-models: missing "## Reasoning model" section');
    return { models, warnings };
  }

  const afterHeading = text.slice(headingMatch.index + headingMatch[0].length);
  const nextHeading = afterHeading.search(/^##\s+/m);
  const section = nextHeading === -1 ? afterHeading : afterHeading.slice(0, nextHeading);

  const lines = section.split(/\r?\n/);
  let tableHeaderIdx = -1;
  for (let i = 0; i < lines.length - 1; i += 1) {
    if (!lines[i].includes('|')) continue;
    const headerCells = splitMarkdownTableRow(lines[i]);
    const sepCells = splitMarkdownTableRow(lines[i + 1]);
    if (
      headerCells.length >= 2 &&
      /^model$/i.test(headerCells[0]) &&
      isMarkdownSeparatorRow(sepCells)
    ) {
      tableHeaderIdx = i;
      break;
    }
  }

  if (tableHeaderIdx === -1) {
    warnings.push('antigravity-models: missing reasoning models Markdown table');
    return { models, warnings };
  }

  for (let i = tableHeaderIdx + 2; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || !line.includes('|')) break;
    const cells = splitMarkdownTableRow(line);
    if (!cells.length) continue;

    let name = stripRealHtmlTags(cells[0])
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/\\([*_`])/g, '$1')
      .replace(/\*\*/g, '')
      .replace(/[†‡*]+/g, '')
      .replace(/\s*\(thinking\)\s*$/i, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (!name) continue;
    if (/^orchestrator$/i.test(name)) continue;
    if (!seen.has(name)) {
      seen.add(name);
      models.push(name);
    }
  }

  if (models.length === 0) {
    warnings.push('antigravity-models: parsed 0 reasoning models');
  }
  return { models, warnings };
}

/**
 * Parse a Gemini HTML pricing cell supporting modality notes, prompt tiers (<=200k),
 * storage price filtering, and date-effective pricing schedules.
 */
export function parseScheduledPriceCell(rawCellHtml, asOfDate = formatLocalIsoDate()) {
  const warnings = [];
  const cleaned = stripRealHtmlTags(rawCellHtml)
    .replace(/\\\\/g, '\n')
    .replace(/\r/g, '');

  if (!cleaned.trim() || /^(?:not\s+available|not\s+applicable|n\/a|—|-)$/i.test(cleaned.trim())) {
    return { current: null, scheduled: [], warnings };
  }

  // Strip inline cache storage fees (per hour) before clause splitting.
  const withoutStorage = cleaned.replace(
    /\$\s*\d+(?:\.\d+)?\s*\/\s*1,000,000\s+tokens\s+per\s+hour(?:\s*\([^)]*\))?(?:\s+(?:through|until|before|starting|effective|beginning|from|on|after)\s+(?:[A-Za-z]+\.?\s+\d{1,2},?\s+\d{4}|\d{4}-\d{2}-\d{2}))?\.?/gi,
    ' ',
  );

  const rawClauses = [];
  for (const line of withoutStorage.split('\n')) {
    const parts = line.split(/(?<=\b20\d{2})\.\s+/);
    for (const part of parts) {
      const trimmed = part.replace(/\s+/g, ' ').trim();
      if (trimmed) rawClauses.push(trimmed);
    }
  }

  const candidateClauses = rawClauses.filter(
    (c) =>
      !/per\s+hour|storage\s+price/i.test(c) &&
      !/per\s+(?:image|song|request|second|min|1,000)\b/i.test(c) &&
      /\$\s*\d/.test(c),
  );

  const hasStandardPromptTier = candidateClauses.some((c) =>
    /prompts?\s*(?:<=|≤|up\s+to|under)/i.test(c),
  );
  const filteredClauses = hasStandardPromptTier
    ? candidateClauses.filter((c) => !/prompts?\s*(?:>|over|above)/i.test(c))
    : candidateClauses;

  const entries = [];
  const dateClauseRe =
    /\b(through|until|before|starting|effective|beginning|from|on|after)\s+([A-Za-z]+\.?\s+\d{1,2},?\s+\d{4}|\d{4}-\d{2}-\d{2})/i;

  for (const clause of filteredClauses) {
    const priceMatch = clause.match(/\$\s*(\d+(?:\.\d+)?)/);
    if (!priceMatch) continue;
    const price = Number(priceMatch[1]);
    if (!Number.isFinite(price)) continue;

    const dateMatch = clause.match(dateClauseRe);
    if (dateMatch) {
      const keyword = dateMatch[1].toLowerCase();
      const isoDate = parseDateToIso(dateMatch[2]);
      if (!isoDate) {
        warnings.push(`unparsed schedule date "${dateMatch[2]}" in "${clause.slice(0, 80)}"`);
        continue;
      }
      const kind =
        keyword === 'through' || keyword === 'until'
          ? 'through'
          : keyword === 'before'
            ? 'before'
            : keyword === 'after'
              ? 'after'
              : 'starting';
      entries.push({ price, kind, date: isoDate, clause });
    } else {
      entries.push({ price, kind: 'undated', date: null, clause });
    }
  }

  if (entries.length === 0) {
    return { current: null, scheduled: [], warnings };
  }

  const startingEntries = entries
    .filter((e) => e.kind === 'starting' || e.kind === 'after')
    .sort((a, b) => a.date.localeCompare(b.date));
  const throughEntries = entries
    .filter((e) => e.kind === 'through' || e.kind === 'before')
    .sort((a, b) => a.date.localeCompare(b.date));
  const undatedEntries = entries.filter((e) => e.kind === 'undated');

  const activeStarts = startingEntries.filter((e) =>
    e.kind === 'after' ? asOfDate > e.date : asOfDate >= e.date,
  );
  const futureStarts = startingEntries.filter((e) =>
    e.kind === 'after' ? asOfDate <= e.date : asOfDate < e.date,
  );
  const activeThrough = throughEntries.filter((e) =>
    e.kind === 'before' ? asOfDate < e.date : asOfDate <= e.date,
  );

  let current = null;
  if (activeStarts.length > 0) {
    current = activeStarts[activeStarts.length - 1].price;
  } else if (activeThrough.length > 0) {
    current = activeThrough[0].price;
  } else if (undatedEntries.length > 0) {
    const textPreferred = undatedEntries.find((e) => /\btext\b/i.test(e.clause));
    current = (textPreferred ?? undatedEntries[0]).price;
  } else {
    current = entries[entries.length - 1].price;
    warnings.push(`fell back to last schedule entry for cell "${cleaned.slice(0, 60)}"`);
  }

  const scheduled = futureStarts.map((e) => ({
    effectiveDate: e.date,
    price: e.price,
  }));

  return { current, scheduled, warnings };
}

function extractHtmlTableRows(tableHtml) {
  const rows = [];
  for (const trMatch of tableHtml.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [];
    for (const cellMatch of trMatch[1].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)) {
      cells.push(cellMatch[1]);
    }
    if (cells.length > 0) rows.push(cells);
  }
  return rows;
}

function sameRate(a, b) {
  if (!a || !b) return false;
  return (
    Math.abs(a.input - b.input) <= RATE_EPS &&
    Math.abs(a.cacheRead - b.cacheRead) <= RATE_EPS &&
    Math.abs(a.cacheWrite - b.cacheWrite) <= RATE_EPS &&
    Math.abs(a.output - b.output) <= RATE_EPS
  );
}

/**
 * Parse Google Gemini API official `pricing.md` (Standard Tier HTML table per section).
 */
export function parseGeminiPricing(markdown, options = {}) {
  const asOfDate = options.asOfDate || formatLocalIsoDate();
  const warnings = [];
  const models = {};
  const upcomingChanges = [];
  const gemini4AnchorModels = [];
  const text = String(markdown ?? '');

  const sections = text.split(/^## /m).slice(1);
  if (sections.length === 0) {
    warnings.push('gemini-pricing: no "## " model sections found');
    return { models, upcomingChanges, warnings };
  }

  for (const sec of sections) {
    const rawHeading = (sec.split(/\r?\n/, 1)[0] ?? '').trim();
    const anchorMatch = rawHeading.match(/\{#([^}]+)\}\s*$/);
    const anchorId = anchorMatch ? anchorMatch[1].toLowerCase() : '';
    const modelName = normalizeGeminiSectionTitle(rawHeading);

    if (!/^Gemini\s+/i.test(modelName) || GEMINI_SKIP_SECTION_RE.test(modelName)) {
      continue;
    }

    const tableMatch = sec.match(/<table[^>]*>[\s\S]*?<\/table>/i);
    if (!tableMatch) {
      warnings.push(`gemini-pricing: missing Standard table for "${modelName}"`);
      continue;
    }

    const rows = extractHtmlTableRows(tableMatch[0]);
    if (rows.length < 2) {
      warnings.push(`gemini-pricing: empty Standard table for "${modelName}"`);
      continue;
    }

    const headerCells = rows[0].map((c) => stripRealHtmlTags(c).replace(/\s+/g, ' ').trim());
    let paidCol = headerCells.findIndex((h) => /paid\s+tier/i.test(h));
    if (paidCol === -1) paidCol = headerCells.length - 1;

    let inputParsed = null;
    let outputParsed = null;
    let cacheReadParsed = null;

    for (let r = 1; r < rows.length; r += 1) {
      const cells = rows[r];
      if (cells.length <= paidCol) continue;
      const feature = stripRealHtmlTags(cells[0]).replace(/\s+/g, ' ').trim();
      const paidRaw = cells[paidCol];

      if (!inputParsed && /^input\s+price\b/i.test(feature)) {
        inputParsed = parseScheduledPriceCell(paidRaw, asOfDate);
      } else if (!outputParsed && /^output\s+price\b/i.test(feature)) {
        outputParsed = parseScheduledPriceCell(paidRaw, asOfDate);
      } else if (!cacheReadParsed && /^context\s+caching\s+price\b/i.test(feature)) {
        cacheReadParsed = parseScheduledPriceCell(paidRaw, asOfDate);
      }
    }

    for (const p of [inputParsed, outputParsed, cacheReadParsed]) {
      if (p?.warnings?.length) {
        for (const w of p.warnings) warnings.push(`gemini-pricing (${modelName}): ${w}`);
      }
    }

    if (inputParsed?.current == null || outputParsed?.current == null) {
      warnings.push(`gemini-pricing: incomplete input/output rate for "${modelName}"`);
      continue;
    }

    const currentRate = {
      input: roundPrice(inputParsed.current),
      cacheRead: roundPrice(cacheReadParsed?.current ?? inputParsed.current),
      cacheWrite: roundPrice(inputParsed.current),
      output: roundPrice(outputParsed.current),
    };
    models[modelName] = currentRate;

    if (anchorId.startsWith('gemini-4-')) {
      gemini4AnchorModels.push(modelName);
    }

    const futureDates = new Set();
    for (const parsed of [inputParsed, outputParsed, cacheReadParsed]) {
      for (const item of parsed?.scheduled ?? []) {
        if (item.effectiveDate > asOfDate) futureDates.add(item.effectiveDate);
      }
    }

    const sortedDates = [...futureDates].sort();
    let prevRate = currentRate;
    for (const effectiveDate of sortedDates) {
      const nextInput = resolveAtDate(inputParsed, effectiveDate, prevRate.input);
      const nextOutput = resolveAtDate(outputParsed, effectiveDate, prevRate.output);
      const nextCacheRead = resolveAtDate(cacheReadParsed, effectiveDate, prevRate.cacheRead);
      const nextRate = {
        input: roundPrice(nextInput),
        cacheRead: roundPrice(nextCacheRead),
        cacheWrite: roundPrice(nextInput),
        output: roundPrice(nextOutput),
      };
      if (!sameRate(prevRate, nextRate)) {
        upcomingChanges.push({
          model: modelName,
          effectiveDate,
          current: { ...prevRate },
          next: nextRate,
        });
        prevRate = nextRate;
      }
    }
  }

  // Also detect top-level Gemini 4 cache-write pricing schedule banner if present.
  const cacheBannerMatch = text.match(
    /Starting\s+([A-Za-z]+\.?\s+\d{1,2},?\s+\d{4}|\d{4}-\d{2}-\d{2}),\s+cache\s+writes\s+on\s+all\s+Gemini\s+4\s+models\s+cost\s+(\d+(?:\.\d+)?)x/i,
  );
  if (cacheBannerMatch) {
    const effectiveDate = parseDateToIso(cacheBannerMatch[1]);
    const mult = Number(cacheBannerMatch[2]);
    if (effectiveDate && Number.isFinite(mult) && mult > 0) {
      if (asOfDate < effectiveDate) {
        for (const modelName of gemini4AnchorModels) {
          const cur = models[modelName];
          if (!cur) continue;
          const next = { ...cur, cacheWrite: roundPrice(cur.input * mult) };
          if (!sameRate(cur, next)) {
            upcomingChanges.push({
              model: modelName,
              effectiveDate,
              current: { ...cur },
              next,
              note: `cacheWrite ${mult}x (Gemini 4 banner)`,
            });
          }
        }
      } else {
        warnings.push(
          `gemini-pricing: Gemini 4 cache-write ${mult}x banner effective ${effectiveDate} is now active; verify cacheWrite rates`,
        );
      }
    }
  }

  if (Object.keys(models).length === 0) {
    warnings.push('gemini-pricing: parsed 0 Gemini reasoning models');
  }
  return { models, upcomingChanges, warnings };
}

function resolveAtDate(parsedCell, targetDate, fallback) {
  if (!parsedCell) return fallback;
  let value = fallback;
  for (const item of parsedCell.scheduled ?? []) {
    if (item.effectiveDate <= targetDate) value = item.price;
  }
  return value;
}

/**
 * Parse Anthropic Claude API official `pricing.md` (first Model pricing Markdown table).
 */
export function parseClaudePricing(markdown) {
  const warnings = [];
  const models = {};
  const meta = {};
  const text = String(markdown ?? '');
  const lines = text.split(/\r?\n/);

  let headerIdx = -1;
  let cols = null;

  for (let i = 0; i < lines.length - 1; i += 1) {
    if (!lines[i].includes('|')) continue;
    const header = splitMarkdownTableRow(lines[i]);
    const sep = splitMarkdownTableRow(lines[i + 1]);
    if (!isMarkdownSeparatorRow(sep)) continue;

    const modelCol = header.findIndex((h) => /^model$/i.test(h));
    const inputCol = header.findIndex((h) => /base\s+input/i.test(h));
    const cacheWriteCol = header.findIndex((h) => /5m\s+cache\s+writes?/i.test(h));
    const cacheReadCol = header.findIndex((h) => /cache\s+hits/i.test(h));
    const outputCol = header.findIndex((h) => /^output\s+tokens?$/i.test(h));

    if (
      modelCol !== -1 &&
      inputCol !== -1 &&
      cacheWriteCol !== -1 &&
      cacheReadCol !== -1 &&
      outputCol !== -1
    ) {
      headerIdx = i;
      cols = { modelCol, inputCol, cacheWriteCol, cacheReadCol, outputCol };
      break;
    }
  }

  if (headerIdx === -1 || !cols) {
    warnings.push('claude-pricing: missing standard Model pricing Markdown pipe table');
    return { models, meta, warnings };
  }

  for (let i = headerIdx + 2; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || !line.includes('|')) break;
    const cells = splitMarkdownTableRow(line);
    if (cells.length <= Math.max(cols.modelCol, cols.inputCol, cols.cacheWriteCol, cols.cacheReadCol, cols.outputCol)) {
      continue;
    }

    const rawModelCell = stripRealHtmlTags(cells[cols.modelCol])
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();

    if (!rawModelCell) continue;

    // Skip higher prompt-length tier rows (e.g. "for prompts over 100,000 tokens").
    if (/\(\s*(?:for\s+)?prompts?\s*(?:over|>|above)\s*[\d,.]+\s*[kKmM]?\s*(?:tokens?)?\s*\)/i.test(rawModelCell)) {
      continue;
    }

    const retired = /\b(?:retired|deprecated)\b/i.test(rawModelCell);
    const limited = /\blimited\s+availability\b/i.test(rawModelCell);

    const modelName = rawModelCell
      .replace(/\s*\(\s*(?:for\s+)?prompts?\s*(?:up\s+to|<=|≤|under)\s*[\d,.]+\s*[kKmM]?\s*(?:tokens?)?\s*\)\s*$/i, '')
      .replace(/\s*\((?:retired|deprecated|limited\s+availability)\b[\s\S]*\)\s*$/i, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (!modelName) continue;

    const input = parseSingleUsdRate(cells[cols.inputCol]);
    const cacheWrite = parseSingleUsdRate(cells[cols.cacheWriteCol]);
    const cacheRead = parseSingleUsdRate(cells[cols.cacheReadCol]);
    const output = parseSingleUsdRate(cells[cols.outputCol]);

    if (input == null || cacheWrite == null || cacheRead == null || output == null) {
      warnings.push(`claude-pricing: failed to parse rate row for "${modelName}"`);
      continue;
    }

    models[modelName] = {
      input: roundPrice(input),
      cacheRead: roundPrice(cacheRead),
      cacheWrite: roundPrice(cacheWrite),
      output: roundPrice(output),
    };
    meta[modelName] = { retired, limited };
  }

  if (Object.keys(models).length === 0) {
    warnings.push('claude-pricing: parsed 0 Claude models');
  }
  return { models, meta, warnings };
}

function parseSingleUsdRate(rawCell) {
  const cleaned = stripRealHtmlTags(rawCell);
  const m = cleaned.match(/\$\s*(\d+(?:\.\d+)?)/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function extractBalancedBraces(source, openBraceIndex) {
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = openBraceIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(openBraceIndex, i + 1);
    }
  }
  return null;
}

function extractStringRecordBlock(source, varName) {
  const re = new RegExp(`(?:export\\s+)?const\\s+${varName}\\b[^=]*=\\s*(?:Object\\.freeze\\s*\\()?\\s*\\{`);
  const m = source.match(re);
  if (!m || m.index === undefined) return null;
  const openIdx = m.index + m[0].length - 1;
  return extractBalancedBraces(source, openIdx);
}

/**
 * Parse DEFAULT_MODEL_PRICES, aliases, and token casing directly from src/shared/pricing.ts
 * without requiring TypeScript execution or external packages.
 */
export function parseBuiltinPricingSource(sourceText) {
  const warnings = [];
  const prices = {};
  const aliases = {};
  const tokenCase = { ...DEFAULT_TOKEN_CASE };
  const text = String(sourceText ?? '');

  const updatedMatch = text.match(/DEFAULT_MODEL_PRICES_UPDATED_AT\s*=\s*['"]([^'"]+)['"]/);
  const updatedAt = updatedMatch ? updatedMatch[1] : null;

  const pricesBlock = extractStringRecordBlock(text, 'DEFAULT_MODEL_PRICES');
  if (!pricesBlock) {
    warnings.push('builtin-pricing: could not locate DEFAULT_MODEL_PRICES block');
    return { prices, updatedAt, aliases, tokenCase, warnings };
  }

  const entryRe = /['"]([^'"]+)['"]\s*:\s*(?:freezeRate\s*\(\s*)?\{([^}]+)\}/g;
  for (const m of pricesBlock.matchAll(entryRe)) {
    const key = m[1].trim();
    const body = m[2];
    const readField = (field) => {
      const fm = body.match(new RegExp(`(?:['"]${field}['"]|\\b${field})\\s*:\\s*(\\d+(?:\\.\\d+)?)`));
      return fm ? Number(fm[1]) : null;
    };
    const input = readField('input');
    const cacheRead = readField('cacheRead');
    const cacheWrite = readField('cacheWrite');
    const output = readField('output');
    if (input == null || cacheRead == null || cacheWrite == null || output == null) {
      warnings.push(`builtin-pricing: incomplete fields for "${key}"`);
      continue;
    }
    prices[key] = { input, cacheRead, cacheWrite, output };
  }

  const aliasBlock = extractStringRecordBlock(text, 'RAW_PRICING_ALIASES');
  if (aliasBlock) {
    for (const m of aliasBlock.matchAll(/['"]([^'"]+)['"]\s*:\s*['"]([^'"]+)['"]/g)) {
      aliases[m[1].toLowerCase()] = m[2];
    }
  }

  const legacyBlock = extractStringRecordBlock(text, 'LEGACY_CANONICAL_KEYS');
  if (legacyBlock) {
    for (const m of legacyBlock.matchAll(/['"]([^'"]+)['"]\s*:\s*['"]([^'"]+)['"]/g)) {
      aliases[m[1].toLowerCase()] = m[2];
    }
  }

  const caseBlock = extractStringRecordBlock(text, 'MODEL_TOKEN_CASE');
  if (caseBlock) {
    for (const m of caseBlock.matchAll(/(?:['"]([^'"]+)['"]|\b([a-zA-Z0-9_]+))\s*:\s*['"]([^'"]+)['"]/g)) {
      const k = (m[1] || m[2] || '').toLowerCase();
      if (k) tokenCase[k] = m[3];
    }
  }

  if (Object.keys(prices).length === 0) {
    warnings.push('builtin-pricing: parsed 0 built-in model prices');
  }
  return { prices, updatedAt, aliases, tokenCase, warnings };
}

/**
 * Mirror canonicalPricingModelKey normalization using metadata parsed from pricing.ts.
 */
export function canonicalizeModelName(rawModel, builtinMeta = {}) {
  const raw = String(rawModel ?? '').trim();
  if (!raw) return '';

  const aliases = builtinMeta.aliases || {};
  const tokenCase = builtinMeta.tokenCase || DEFAULT_TOKEN_CASE;
  const prices = builtinMeta.prices || {};

  const directAlias = aliases[raw.toLowerCase()];
  if (directAlias) return directAlias;

  let current = raw;
  for (let i = 0; i < 8; i += 1) {
    const next = current
      .replace(DEFAULT_PAREN_SUFFIX_RE, '')
      .replace(DEFAULT_BARE_SUFFIX_RE, '')
      .replace(DEFAULT_HOST_SUFFIX_RE, '$1')
      .trim();
    if (next === current || !next) break;
    current = next;
  }

  current = current.replace(/(?<![\d.])(\d)-(\d)(?![\d.])/g, '$1.$2');
  current = current.replace(/-(?![^(]*\))/g, ' ').replace(/\s+/g, ' ').trim();
  current = current
    .split(' ')
    .map((tok) => tokenCase[tok.toLowerCase()] || (/^\d+b$/i.test(tok) ? tok.toUpperCase() : tok))
    .join(' ');
  current = current.replace(/^GPT OSS\b/, 'GPT-OSS');

  const postAlias = aliases[current.toLowerCase()];
  if (postAlias) return postAlias;

  // Collapse legacy "Gemini 4 <Element>" when built-in catalog uses "Gemini <Element>".
  const legacyG4 = current.match(/^Gemini 4 (Carbon|Argon|Neon|Hydrogen|Helium)$/);
  if (legacyG4 && !Object.hasOwn(prices, current)) {
    const modern = `Gemini ${legacyG4[1]}`;
    if (Object.hasOwn(prices, modern)) return modern;
  }

  return current || raw;
}

function parseVersionTuple(verStr) {
  return String(verStr ?? '')
    .split('.')
    .map((p) => Number(p))
    .filter((n) => Number.isFinite(n));
}

function compareVersions(a, b) {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av - bv;
  }
  return 0;
}

function extractCoreFamilyVersion(modelName) {
  const claude = modelName.match(/^Claude\s+(Opus|Sonnet|Haiku)\s+(\d+(?:\.\d+)?)$/i);
  if (claude) {
    return {
      family: `claude:${claude[1].toLowerCase()}`,
      version: parseVersionTuple(claude[2]),
    };
  }
  const gemini = modelName.match(/^Gemini\s+(\d+(?:\.\d+)?)\s+(Pro|Flash\s+Lite|Flash)$/i);
  if (gemini) {
    return {
      family: `gemini:${gemini[2].toLowerCase().replace(/\s+/g, ' ')}`,
      version: parseVersionTuple(gemini[1]),
    };
  }
  return null;
}

function isGeminiElementModel(modelName) {
  const m = modelName.match(/^Gemini\s+(?:4\s+)?([A-Z][a-z]+)$/);
  if (!m) return false;
  return !GEMINI_SKIP_SECTION_RE.test(modelName);
}

/**
 * Scan local Pro & Vertex usage-v1 ledgers (read-only) for unique model names.
 * Never returns or logs paths, account hashes, or emails.
 */
export function scanLocalLedgerModels(ledgerDirs = getDefaultLedgerDirs()) {
  const models = new Set();
  for (const baseDir of ledgerDirs || []) {
    if (!baseDir || !existsSync(baseDir)) continue;
    let topEntries;
    try {
      topEntries = readdirSync(baseDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of topEntries) {
      if (!ent.isDirectory()) continue;
      const subDir = join(baseDir, ent.name);
      let files;
      try {
        files = readdirSync(subDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const f of files) {
        if (!f.isFile() || !f.name.endsWith('.json') || f.name === 'backfill-v1.json') {
          continue;
        }
        try {
          const parsed = JSON.parse(readFileSync(join(subDir, f.name), 'utf8'));
          const records = Array.isArray(parsed?.records) ? parsed.records : [];
          for (const rec of records) {
            if (rec && typeof rec.model === 'string') {
              const name = rec.model.trim();
              if (name) models.add(name);
            }
          }
        } catch {
          // Skip unreadable or partial ledger files silently.
        }
      }
    }
  }
  return [...models].sort();
}

export function getDefaultLedgerDirs(home = homedir()) {
  return [
    join(home, '.gemini', 'antigravity', 'sidecar_data', 'antigravity-pulse', 'panel', 'data', 'usage-v1'),
    join(home, '.antigravity-vertex', 'home', '.gemini', 'antigravity', 'sidecar_data', 'antigravity-pulse', 'panel', 'data', 'usage-v1'),
  ];
}

export function classifyLocalModels(localModels, builtinPrices, builtinMeta = {}) {
  const unpriced = new Set();
  const placeholders = new Set();
  const metaWithPrices = { ...builtinMeta, prices: builtinPrices };

  for (const raw of localModels || []) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) continue;
    if (PLACEHOLDER_MODEL_RE.test(trimmed)) {
      placeholders.add(trimmed);
      continue;
    }
    const canonical = canonicalizeModelName(trimmed, metaWithPrices);
    if (!Object.hasOwn(builtinPrices, canonical)) {
      unpriced.add(canonical || trimmed);
    }
  }

  return {
    localUnpriced: [...unpriced].sort(),
    localUnmappedPlaceholders: [...placeholders].sort(),
  };
}

/**
 * Pure diff engine comparing official parsed sources against built-in DEFAULT_MODEL_PRICES.
 */
export function diffPricing({
  checkedAt = formatLocalIsoDate(),
  builtinPrices = {},
  builtinMeta = {},
  antigravityModels = [],
  geminiModels = {},
  claudeModels = {},
  claudeMeta = {},
  upcomingChanges = [],
  localUnpriced = [],
  localUnmappedPlaceholders = [],
  parseWarnings = [],
  fetchErrors = [],
}) {
  const metaWithPrices = { ...builtinMeta, prices: builtinPrices };
  const antigravitySet = new Set(antigravityModels);
  const officialRates = { ...geminiModels, ...claudeModels };

  // Track max built-in version per core model family so older API siblings aren't reported as new.
  const builtinMaxVersions = new Map();
  for (const key of Object.keys(builtinPrices)) {
    const fv = extractCoreFamilyVersion(key);
    if (!fv) continue;
    const prev = builtinMaxVersions.get(fv.family);
    if (!prev || compareVersions(fv.version, prev) > 0) {
      builtinMaxVersions.set(fv.family, fv.version);
    }
  }

  const rateDiffs = [];
  for (const [model, builtinRate] of Object.entries(builtinPrices)) {
    if (!Object.hasOwn(officialRates, model)) continue;
    const officialRate = officialRates[model];
    if (!sameRate(builtinRate, officialRate)) {
      rateDiffs.push({ model, builtin: builtinRate, official: officialRate });
    }
  }

  const missingFromBuiltin = [];
  for (const model of antigravityModels) {
    const canonical = canonicalizeModelName(model, metaWithPrices);
    if (!Object.hasOwn(builtinPrices, model) && !Object.hasOwn(builtinPrices, canonical)) {
      missingFromBuiltin.push(model);
    }
  }

  const newOfficialModels = [];
  const checkOfficialCandidate = (model, provider, rate, meta) => {
    if (Object.hasOwn(builtinPrices, model)) return;
    if (meta?.retired || meta?.limited) return;

    const inAntigravity = antigravitySet.has(model);
    const isElement = provider === 'gemini' && isGeminiElementModel(model);
    const fv = extractCoreFamilyVersion(model);
    const maxBuiltin = fv ? builtinMaxVersions.get(fv.family) : null;
    const isNewerInFamily = Boolean(fv && (!maxBuiltin || compareVersions(fv.version, maxBuiltin) > 0));

    if (inAntigravity || isElement || isNewerInFamily) {
      newOfficialModels.push({ model, provider, rate });
    }
  };

  for (const [model, rate] of Object.entries(geminiModels)) {
    checkOfficialCandidate(model, 'gemini', rate, null);
  }
  for (const [model, rate] of Object.entries(claudeModels)) {
    checkOfficialCandidate(model, 'claude', rate, claudeMeta[model] || null);
  }

  const relevantUpcoming = (upcomingChanges || [])
    .filter((item) => Object.hasOwn(builtinPrices, item.model) || antigravitySet.has(item.model))
    .sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate) || a.model.localeCompare(b.model));

  const dedupWarnings = [...new Set(parseWarnings || [])];
  const dedupErrors = [...(fetchErrors || [])];

  const inSync =
    rateDiffs.length === 0 &&
    newOfficialModels.length === 0 &&
    missingFromBuiltin.length === 0 &&
    dedupWarnings.length === 0 &&
    dedupErrors.length === 0;

  return {
    checkedAt,
    inSync,
    rateDiffs,
    newOfficialModels,
    missingFromBuiltin,
    upcomingChanges: relevantUpcoming,
    localUnpriced: [...(localUnpriced || [])],
    localUnmappedPlaceholders: [...(localUnmappedPlaceholders || [])],
    parseWarnings: dedupWarnings,
    fetchErrors: dedupErrors,
  };
}

function getProxyForUrl(targetUrl) {
  const parsed = new URL(targetUrl);
  const noProxy = process.env.NO_PROXY || process.env.no_proxy || '';
  if (noProxy) {
    const host = parsed.hostname.toLowerCase();
    for (const rawEntry of noProxy.split(',')) {
      const entry = rawEntry.trim().toLowerCase();
      if (!entry) continue;
      if (entry === '*' || host === entry || host.endsWith(`.${entry.replace(/^\./, '')}`)) {
        return null;
      }
    }
  }
  if (parsed.protocol === 'https:') {
    return process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || null;
  }
  return process.env.HTTP_PROXY || process.env.http_proxy || null;
}

function fetchViaHttpProxy(targetUrl, proxyUrl, timeoutMs, redirectsLeft = 5) {
  return new Promise((resolvePromise, rejectPromise) => {
    const target = new URL(targetUrl);
    const proxy = new URL(proxyUrl);
    const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80);
    const targetPort = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);
    const authHeader =
      proxy.username || proxy.password
        ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`
        : null;

    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) rejectPromise(err);
      else resolvePromise(val);
    };
    const timer = setTimeout(() => finish(new Error(`proxy timeout after ${timeoutMs}ms`)), timeoutMs);

    const connectReq = http.request({
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${target.hostname}:${targetPort}`,
      headers: {
        Host: `${target.hostname}:${targetPort}`,
        ...(authHeader ? { 'Proxy-Authorization': authHeader } : {}),
      },
    });

    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        finish(new Error(`proxy CONNECT HTTP ${res.statusCode}`));
        return;
      }
      const tlsSocket = tls.connect({ socket, servername: target.hostname });
      const req = https.request(
        {
          host: target.hostname,
          port: targetPort,
          path: `${target.pathname}${target.search}`,
          method: 'GET',
          headers: {
            Host: target.host,
            'User-Agent': USER_AGENT,
            Accept: 'text/markdown,text/plain,*/*;q=0.8',
          },
          createConnection: () => tlsSocket,
        },
        (resp) => {
          if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers.location && redirectsLeft > 0) {
            resp.resume();
            const nextUrl = new URL(resp.headers.location, targetUrl).href;
            clearTimeout(timer);
            settled = true;
            fetchViaHttpProxy(nextUrl, proxyUrl, timeoutMs, redirectsLeft - 1).then(resolvePromise, rejectPromise);
            return;
          }
          const chunks = [];
          resp.on('data', (c) => chunks.push(c));
          resp.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8');
            if (resp.statusCode < 200 || resp.statusCode >= 300) {
              finish(new Error(`HTTP ${resp.statusCode}`));
            } else {
              finish(null, body);
            }
          });
        },
      );
      req.on('error', (err) => finish(err));
      req.end();
    });

    connectReq.on('error', (err) => finish(err));
    connectReq.end();
  });
}

async function fetchViaPythonUrllib(url, timeoutMs) {
  const pyScript = [
    'import sys, urllib.request',
    'req = urllib.request.Request(sys.argv[1], headers={"User-Agent": sys.argv[2]})',
    'with urllib.request.urlopen(req, timeout=float(sys.argv[3])) as r:',
    '    sys.stdout.buffer.write(r.read())',
  ].join('\n');
  const timeoutSec = String(Math.max(1, Math.ceil(timeoutMs / 1000)));
  const candidates = process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'];
  let lastErr = null;
  for (const bin of candidates) {
    try {
      const args = bin === 'py' ? ['-3', '-c', pyScript, url, USER_AGENT, timeoutSec] : ['-c', pyScript, url, USER_AGENT, timeoutSec];
      const { stdout } = await execFileAsync(bin, args, {
        timeout: timeoutMs + 2000,
        maxBuffer: 10 * 1024 * 1024,
        encoding: 'utf8',
      });
      return stdout;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('python urllib fallback unavailable');
}

export async function fetchUrlText(url, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const proxyUrl = getProxyForUrl(url);

  if (proxyUrl && process.env.NODE_USE_ENV_PROXY !== '1') {
    try {
      return await fetchViaHttpProxy(url, proxyUrl, timeoutMs);
    } catch (proxyErr) {
      try {
        return await fetchViaPythonUrllib(url, timeoutMs);
      } catch {
        throw proxyErr;
      }
    }
  }

  try {
    const res = await fetch(url, {
      headers: {
        'user-agent': USER_AGENT,
        accept: 'text/markdown,text/plain,*/*;q=0.8',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.text();
  } catch (fetchErr) {
    // Fallback to Python urllib (automatically respects Windows system proxy settings).
    try {
      return await fetchViaPythonUrllib(url, timeoutMs);
    } catch {
      throw fetchErr;
    }
  }
}

async function fetchSourceWithMirrors(sourceName, urls, fetcher, timeoutMs) {
  const errors = [];
  for (const url of urls) {
    try {
      const text = await fetcher(url, { timeoutMs });
      if (typeof text === 'string' && text.length > 0) {
        return { ok: true, url, text };
      }
      errors.push(`${url}: empty response`);
    } catch (err) {
      errors.push(`${url}: ${err?.message || String(err)}`);
    }
  }
  return { ok: false, error: `${sourceName}: ${errors.join(' | ')}` };
}

/**
 * Orchestrate full official pricing sync check (supports full DI for offline tests).
 */
export async function runSyncCheck(options = {}) {
  const repoRoot = options.repoRoot || resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const pricingSourcePath = options.pricingSourcePath || join(repoRoot, 'src', 'shared', 'pricing.ts');
  const asOfDate = options.asOfDate || formatLocalIsoDate();
  const includeLocal = options.includeLocal !== false;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetcher = options.fetcher || fetchUrlText;

  const pricingSourceText = readFileSync(pricingSourcePath, 'utf8');
  const builtin = parseBuiltinPricingSource(pricingSourceText);

  const [agRes, geminiRes, claudeRes] = await Promise.all([
    fetchSourceWithMirrors('antigravityModels', OFFICIAL_SOURCES.antigravityModels, fetcher, timeoutMs),
    fetchSourceWithMirrors('geminiPricing', OFFICIAL_SOURCES.geminiPricing, fetcher, timeoutMs),
    fetchSourceWithMirrors('claudePricing', OFFICIAL_SOURCES.claudePricing, fetcher, timeoutMs),
  ]);

  const fetchErrors = [];
  const parseWarnings = [...builtin.warnings];

  let antigravityModels = [];
  if (agRes.ok) {
    const parsed = parseAntigravityModels(agRes.text);
    antigravityModels = parsed.models;
    parseWarnings.push(...parsed.warnings);
  } else {
    fetchErrors.push(agRes.error);
  }

  let geminiModels = {};
  let upcomingChanges = [];
  if (geminiRes.ok) {
    const parsed = parseGeminiPricing(geminiRes.text, { asOfDate });
    geminiModels = parsed.models;
    upcomingChanges = parsed.upcomingChanges;
    parseWarnings.push(...parsed.warnings);
  } else {
    fetchErrors.push(geminiRes.error);
  }

  let claudeModels = {};
  let claudeMeta = {};
  if (claudeRes.ok) {
    const parsed = parseClaudePricing(claudeRes.text);
    claudeModels = parsed.models;
    claudeMeta = parsed.meta;
    parseWarnings.push(...parsed.warnings);
  } else {
    fetchErrors.push(claudeRes.error);
  }

  let localUnpriced = [];
  let localUnmappedPlaceholders = [];
  if (includeLocal) {
    const localModels = scanLocalLedgerModels(options.ledgerDirs);
    const classified = classifyLocalModels(localModels, builtin.prices, builtin);
    localUnpriced = classified.localUnpriced;
    localUnmappedPlaceholders = classified.localUnmappedPlaceholders;
  }

  return diffPricing({
    checkedAt: asOfDate,
    builtinPrices: builtin.prices,
    builtinMeta: builtin,
    antigravityModels,
    geminiModels,
    claudeModels,
    claudeMeta,
    upcomingChanges,
    localUnpriced,
    localUnmappedPlaceholders,
    parseWarnings,
    fetchErrors,
  });
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    check: false,
    json: false,
    includeLocal: true,
    asOfDate: formatLocalIsoDate(),
    strict: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') {
      opts.check = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--no-local') {
      opts.includeLocal = false;
    } else if (arg === '--strict') {
      opts.strict = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--date') {
      const next = argv[i + 1];
      if (!next || !/^\d{4}-\d{2}-\d{2}$/.test(next)) {
        throw new Error('--date requires a YYYY-MM-DD value');
      }
      opts.asOfDate = next;
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

export function formatCompactReportJson(report) {
  const entries = Object.entries(report);
  const lines = ['{'];
  for (let i = 0; i < entries.length; i += 1) {
    const [key, value] = entries[i];
    const comma = i < entries.length - 1 ? ',' : '';
    if (Array.isArray(value) && value.length > 0 && typeof value[0] === 'object') {
      lines.push(`  ${JSON.stringify(key)}: [`);
      for (let j = 0; j < value.length; j += 1) {
        const itemComma = j < value.length - 1 ? ',' : '';
        lines.push(`    ${JSON.stringify(value[j])}${itemComma}`);
      }
      lines.push(`  ]${comma}`);
    } else {
      lines.push(`  ${JSON.stringify(key)}: ${JSON.stringify(value)}${comma}`);
    }
  }
  lines.push('}');
  return lines.join('\n');
}

async function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help || (!opts.check && !opts.json)) {
    console.log(
      'Usage: node tools/sync-pricing.mjs --check [--json] [--date YYYY-MM-DD] [--no-local] [--strict]',
    );
    return 0;
  }
  const report = await runSyncCheck({
    asOfDate: opts.asOfDate,
    includeLocal: opts.includeLocal,
  });
  console.log(opts.json ? JSON.stringify(report) : formatCompactReportJson(report));
  if (opts.strict && (!report.inSync || report.localUnpriced.length > 0 || report.localUnmappedPlaceholders.length > 0)) {
    return 2;
  }
  return 0;
}

const isDirectEntry =
  typeof process !== 'undefined' &&
  typeof process.argv?.[1] === 'string' &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  runCli()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(`sync-pricing error: ${err?.message || String(err)}`);
      process.exitCode = 1;
    });
}
