import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  classifyLocalModels,
  diffPricing,
  formatCompactReportJson,
  parseAntigravityModels,
  parseBuiltinPricingSource,
  parseClaudePricing,
  parseCliArgs,
  parseGeminiPricing,
  parseScheduledPriceCell,
  runSyncCheck,
  scanLocalLedgerModels,
} from '../../../tools/sync-pricing.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const SAMPLE_ANTIGRAVITY_MODELS_MD = `# Choose a model

## Reasoning model

| Model | Free & Plus | Pro | Ultra | Enterprise |
| --- | --- | --- | --- | --- |
| ![](/assets/image/icons/models/gemini.png)[Gemini Neon](/blog/gemini-4-neon) | ❌ | ✅† | ✅ | ✅ |
| ![](/assets/image/icons/models/gemini.png)[Gemini Carbon](/blog/gemini-4-carbon)† | ❌ | ✅† | ✅ | ✅ |
| ![](/assets/image/icons/models/gemini.png)[Gemini Helium](/blog/gemini-helium) | ✅ | ✅ | ✅ | ✅ |
| [Orchestrator](/docs/models#orchestrator)‡ | ❌ | ✅† | ✅ | ✅‡ |
| ![](/assets/image/icons/models/gemini.png)[Gemini 3.8 Flash](/blog/gemini-3-8-flash) | ❌ | ❌ | ❌ | ✅ |
| ![](/assets/image/icons/models/claude.svg)Claude Sonnet 5.5 (thinking)\\*\\* | ❌ | ✅\\*\\* | ✅ | ✅ |
| ![](/assets/image/icons/models/claude.svg)Claude Opus 5.5 (thinking)** | ❌ | ✅** | ✅ | ✅ |

## Orchestrator
| Role | Supported |
| --- | --- |
| Planner | Gemini Neon |
`;

const SAMPLE_GEMINI_PRICING_MD = `# Gemini Developer API pricing

> **Warning:**
> Starting January 12, 2027, cache writes on all Gemini 4 models cost 1.25x your service tier's base input rate.

## Gemini Carbon {#gemini-4-carbon}

Standard

<table>
<thead><tr><th>Feature</th><th>Free Tier</th><th>Paid Tier, per 1M tokens in USD</th></tr></thead>
<tbody>
<tr><th>Input price</th><th>Not available</th><th>$4.00</th></tr>
<tr><td>Output price (including thinking tokens)</td><td>Not available</td><td>$20.00</td></tr>
<tr><td>Context caching price</td><td>Not available</td><td>$0.20 Implicit caching only (explicit caching is not supported).</td></tr>
</tbody>
</table>

Batch

<table>
<thead><tr><th>Feature</th><th>Free Tier</th><th>Paid Tier, per 1M tokens in USD</th></tr></thead>
<tbody>
<tr><th>Input price</th><th>Not available</th><th>$2.00</th></tr>
<tr><td>Output price</td><td>Not available</td><td>$10.00</td></tr>
<tr><td>Context caching price</td><td>Not available</td><td>$0.10</td></tr>
</tbody>
</table>

## Gemini Helium {#gemini-helium}

Standard

<table>
<thead><tr><th>Feature</th><th>Free Tier</th><th>Paid Tier, per 1M tokens in USD</th></tr></thead>
<tbody>
<tr><th>Input price</th><th>Free of charge</th><th>$1.50</th></tr>
<tr><td>Output price (including thinking tokens)</td><td>Free of charge</td><td>$7.50</td></tr>
<tr><td>Context caching price</td><td>Free of charge</td><td>$0.075 Implicit caching only.</td></tr>
</tbody>
</table>

## Gemini 3.8 Flash {#gemini-3.8-flash}

Standard

<table>
<thead><tr><th>Feature</th><th>Free Tier</th><th>Paid Tier, per 1M tokens in USD</th></tr></thead>
<tbody>
<tr><th>Input price</th><th>Free of charge</th><th>$0.75 through December 31, 2026. $1.50 starting January 1, 2027.</th></tr>
<tr><td>Output price (including thinking tokens)</td><td>Free of charge</td><td>$3.75 through December 31, 2026.
$7.50 starting January 1, 2027.</td></tr>
<tr><td>Context caching price</td><td>Free of charge</td><td>$0.075 through December 31, 2026.
$0.15 starting January 1, 2027.
$0.50 / 1,000,000 tokens per hour (storage price) through December 31, 2026.
$1.00 / 1,000,000 tokens per hour (storage price) starting January 1, 2027.</td></tr>
</tbody>
</table>

## Gemini 3.5 Flash-Lite {#gemini-3.5-flash-lite}

Standard

<table>
<thead><tr><th>Feature</th><th>Free Tier</th><th>Paid Tier, per 1M tokens in USD</th></tr></thead>
<tbody>
<tr><th>Input price</th><th>Free of charge</th><th>$0.30 (text / image / video / audio)</th></tr>
<tr><td>Output price (including thinking tokens)</td><td>Free of charge</td><td>$2.50</td></tr>
<tr><td>Context caching price</td><td>Not available</td><td>$0.03 $1.00 / 1,000,000 tokens per hour (storage price)</td></tr>
</tbody>
</table>

## Gemini 3.1 Pro Preview {#gemini-3.1-pro-preview}

Standard

<table>
<thead><tr><th>Feature</th><th>Free Tier</th><th>Paid Tier, per 1M tokens in USD</th></tr></thead>
<tbody>
<tr><th>Input price</th><th>Not available</th><th>$2.00, prompts <= 200k tokens
$4.00, prompts > 200k tokens</th></tr>
<tr><td>Output price (including thinking tokens)</td><td>Not available</td><td>$12.00, prompts <= 200k tokens
$18.00, prompts > 200k</td></tr>
<tr><td>Context caching price</td><td>Not available</td><td>$0.20, prompts <= 200k tokens
$0.40, prompts > 200k
$4.50 / 1,000,000 tokens per hour (storage price)</td></tr>
</tbody>
</table>

## Gemini 3.8 Flash TTS {#gemini-3.8-flash-tts}
<table><thead><tr><th>Feature</th><th>Free</th><th>Paid Tier</th></tr></thead><tbody><tr><th>Input price</th><th>Free</th><th>$0.50 (text)</th></tr><tr><td>Output price</td><td>Free</td><td>$9.00 (audio)</td></tr></tbody></table>

## Gemini 3.1 Flash Image (Nano Banana 2) 🍌 {#gemini-3.1-flash-image}
<table><thead><tr><th>Feature</th><th>Free</th><th>Paid Tier</th></tr></thead><tbody><tr><th>Input price</th><th>Not available</th><th>$0.50 (text/image)</th></tr><tr><td>Output price</td><td>Not available</td><td>$3 (text) $60.00 (images)</td></tr></tbody></table>

## Gemini Live 1 {#gemini-live-1}
<table><thead><tr><th>Feature</th><th>Free</th><th>Paid Tier</th></tr></thead><tbody><tr><th>Input price</th><th>Free</th><th>$0.75 (text)</th></tr><tr><td>Output price</td><td>Free</td><td>$4.50 (text)</td></tr></tbody></table>

## Gemini Embedding 2 {#gemini-embedding-2}
<table><thead><tr><th>Feature</th><th>Free</th><th>Paid Tier</th></tr></thead><tbody><tr><th>Text input price</th><th>Free</th><th>$0.20</th></tr></tbody></table>

## Gemini Robotics ER 2 Preview {#gemini-robotics-er-2}
<table><thead><tr><th>Feature</th><th>Free</th><th>Paid Tier</th></tr></thead><tbody><tr><th>Input price</th><th>Free</th><th>$1.00 through December 31, 2026. $2.00 starting January 1, 2027.</th></tr><tr><td>Output price</td><td>Free</td><td>$5.00</td></tr></tbody></table>

## Gemini Decision 2 {#gemini-decision-2}
<table><thead><tr><th>Feature</th><th>Free</th><th>Paid Tier</th></tr></thead><tbody><tr><th>Input price</th><th>Free</th><th>$0.10</th></tr></tbody></table>

## Lyria 4 {#lyria-4}
<table><thead><tr><th>Feature</th><th>Free</th><th>Paid Tier</th></tr></thead><tbody><tr><th>Lyria 4</th><th>Not available</th><th>$0.10 per song</th></tr></tbody></table>

## Genie 4 {#genie-4}
<table><thead><tr><th>Feature</th><th>Free</th><th>Paid Tier</th></tr></thead><tbody><tr><th>Input price</th><th>Not available</th><th>$1.50</th></tr><tr><td>Output price</td><td>Not available</td><td>$9.00</td></tr></tbody></table>
`;

const SAMPLE_CLAUDE_PRICING_MD = `## Model pricing

| Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens |
| :---- | :---- | :---- | :---- | :---- | :---- |
| Claude Fable 5.2 | $8 / MTok | $10 / MTok | $16 / MTok | $0.20 / MTok<sup>1</sup> | $40 / MTok |
| Claude Mythos 5.2 ([limited availability](https://support.claude.com/articles/14604842)) | $8 / MTok | $10 / MTok | $16 / MTok | $0.20 / MTok<sup>1</sup> | $40 / MTok |
| Claude Opus 5.5 | $4 / MTok | $5 / MTok | $8 / MTok | $0.20 / MTok<sup>2</sup> | $20 / MTok |
| Claude Opus 5 | $5 / MTok | $6.25 / MTok | $10 / MTok | $0.50 / MTok | $25 / MTok |
| Claude Sonnet 5.5 | $2 / MTok | $2.50 / MTok | $4 / MTok | $0.10 / MTok<sup>2</sup> | $10 / MTok |
| Claude Sonnet 4.5 ([retired, except on Amazon Bedrock (bedrock-runtime)](https://platform.claude.com/docs/en/about-claude/model-deprecations)) | $3 / MTok | $3.75 / MTok | $6 / MTok | $0.30 / MTok | $15 / MTok |
| Claude Haiku 5.5 (for prompts up to 100,000 tokens) | $0.10 / MTok | $0.125 / MTok | $0.20 / MTok | $0.01 / MTok | $0.50 / MTok |
| Claude Haiku 5.5 (for prompts over 100,000 tokens) | $0.50 / MTok | $0.625 / MTok | $1 / MTok | $0.05 / MTok | $2.50 / MTok |
| Claude Haiku 4.5 | $1 / MTok | $1.25 / MTok | $2 / MTok | $0.10 / MTok | $5 / MTok |
`;

test('parseAntigravityModels strips icons, links, footnotes, (thinking), and Orchestrator row', () => {
  const { models, warnings } = parseAntigravityModels(SAMPLE_ANTIGRAVITY_MODELS_MD);
  assert.deepEqual(warnings, []);
  assert.deepEqual(models, [
    'Gemini Neon',
    'Gemini Carbon',
    'Gemini Helium',
    'Gemini 3.8 Flash',
    'Claude Sonnet 5.5',
    'Claude Opus 5.5',
  ]);

  const missing = parseAntigravityModels('# Empty doc');
  assert.deepEqual(missing.models, []);
  assert.equal(missing.warnings.length, 1);
});

test('parseGeminiPricing parses Standard tables, date schedules before/after 2027-01-01, and skips non-reasoning models', () => {
  const before = parseGeminiPricing(SAMPLE_GEMINI_PRICING_MD, { asOfDate: '2026-12-21' });
  assert.deepEqual(before.warnings, []);
  assert.deepEqual(Object.keys(before.models).sort(), [
    'Gemini 3.1 Pro',
    'Gemini 3.5 Flash Lite',
    'Gemini 3.8 Flash',
    'Gemini Carbon',
    'Gemini Helium',
  ]);

  // Uses first Standard table (not Batch) and sets cacheWrite = input
  assert.deepEqual(before.models['Gemini Carbon'], {
    input: 4,
    cacheRead: 0.2,
    cacheWrite: 4,
    output: 20,
  });
  assert.deepEqual(before.models['Gemini Helium'], {
    input: 1.5,
    cacheRead: 0.075,
    cacheWrite: 1.5,
    output: 7.5,
  });
  assert.deepEqual(before.models['Gemini 3.5 Flash Lite'], {
    input: 0.3,
    cacheRead: 0.03,
    cacheWrite: 0.3,
    output: 2.5,
  });
  // Takes <=200k prompt tier and ignores storage price
  assert.deepEqual(before.models['Gemini 3.1 Pro'], {
    input: 2,
    cacheRead: 0.2,
    cacheWrite: 2,
    output: 12,
  });
  // Pre-2027-01-01 rate for Gemini 3.8 Flash
  assert.deepEqual(before.models['Gemini 3.8 Flash'], {
    input: 0.75,
    cacheRead: 0.075,
    cacheWrite: 0.75,
    output: 3.75,
  });

  // Records upcoming 2027-01-01 Flash rate increase and 2027-01-12 Gemini 4 cache-write banner
  const flashChange = before.upcomingChanges.find(
    (c) => c.model === 'Gemini 3.8 Flash' && c.effectiveDate === '2027-01-01',
  );
  assert.ok(flashChange, 'expected upcoming 2027-01-01 Gemini 3.8 Flash change');
  assert.deepEqual(flashChange.current, { input: 0.75, cacheRead: 0.075, cacheWrite: 0.75, output: 3.75 });
  assert.deepEqual(flashChange.next, { input: 1.5, cacheRead: 0.15, cacheWrite: 1.5, output: 7.5 });

  const g4CacheChange = before.upcomingChanges.find(
    (c) => c.model === 'Gemini Carbon' && c.effectiveDate === '2027-01-12',
  );
  assert.ok(g4CacheChange, 'expected upcoming 2027-01-12 Gemini 4 cacheWrite change');
  assert.equal(g4CacheChange.next.cacheWrite, 5);

  // On/after 2027-01-01: Gemini 3.8 Flash switches to $1.50/$0.15/$1.50/$7.50 and clears 2027-01-01 upcoming
  const after = parseGeminiPricing(SAMPLE_GEMINI_PRICING_MD, { asOfDate: '2027-01-01' });
  assert.deepEqual(after.models['Gemini 3.8 Flash'], {
    input: 1.5,
    cacheRead: 0.15,
    cacheWrite: 1.5,
    output: 7.5,
  });
  assert.equal(
    after.upcomingChanges.some((c) => c.model === 'Gemini 3.8 Flash'),
    false,
  );
});

test('parseScheduledPriceCell filters storage fees and picks active rate on exact boundary dates', () => {
  const cell =
    '$0.075 through December 31, 2026. $0.15 starting January 1, 2027. $0.50 / 1,000,000 tokens per hour (storage price) through December 31, 2026.';
  const onLastDay = parseScheduledPriceCell(cell, '2026-12-31');
  assert.equal(onLastDay.current, 0.075);
  assert.deepEqual(onLastDay.scheduled, [{ effectiveDate: '2027-01-01', price: 0.15 }]);

  const onEffectiveDay = parseScheduledPriceCell(cell, '2027-01-01');
  assert.equal(onEffectiveDay.current, 0.15);
  assert.deepEqual(onEffectiveDay.scheduled, []);
});

test('parseClaudePricing strips <sup>, retired/limited suffixes, and keeps <=100K Haiku 5.5 tier', () => {
  const { models, meta, warnings } = parseClaudePricing(SAMPLE_CLAUDE_PRICING_MD);
  assert.deepEqual(warnings, []);
  assert.deepEqual(models['Claude Opus 5.5'], { input: 4, cacheRead: 0.2, cacheWrite: 5, output: 20 });
  assert.deepEqual(models['Claude Sonnet 5.5'], { input: 2, cacheRead: 0.1, cacheWrite: 2.5, output: 10 });
  assert.deepEqual(models['Claude Sonnet 4.5'], { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 });
  assert.equal(meta['Claude Sonnet 4.5'].retired, true);
  assert.equal(meta['Claude Mythos 5.2'].limited, true);
  assert.deepEqual(models['Claude Haiku 5.5'], {
    input: 0.1,
    cacheRead: 0.01,
    cacheWrite: 0.125,
    output: 0.5,
  });
  assert.deepEqual(models['Claude Haiku 4.5'], { input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 5 });

  const missing = parseClaudePricing('# No pricing table here');
  assert.equal(missing.warnings.length, 1);
});

test('diffPricing reports inSync, rateDiffs, missingFromBuiltin, newOfficialModels, and ignores Fable/Mythos/older siblings', () => {
  const gemini = parseGeminiPricing(SAMPLE_GEMINI_PRICING_MD, { asOfDate: '2026-12-21' });
  const claude = parseClaudePricing(SAMPLE_CLAUDE_PRICING_MD);
  const ag = parseAntigravityModels(SAMPLE_ANTIGRAVITY_MODELS_MD);

  const syncedBuiltins = {
    'Gemini Neon': { input: 3, cacheRead: 0.15, cacheWrite: 3, output: 15 },
    'Gemini Carbon': { input: 4, cacheRead: 0.2, cacheWrite: 4, output: 20 },
    'Gemini Helium': { input: 1.5, cacheRead: 0.075, cacheWrite: 1.5, output: 7.5 },
    'Gemini 3.8 Flash': { input: 0.75, cacheRead: 0.075, cacheWrite: 0.75, output: 3.75 },
    'Gemini 3.5 Flash Lite': { input: 0.3, cacheRead: 0.03, cacheWrite: 0.3, output: 2.5 },
    'Gemini 3.1 Pro': { input: 2, cacheRead: 0.2, cacheWrite: 2, output: 12 },
    'Claude Opus 5.5': { input: 4, cacheRead: 0.2, cacheWrite: 5, output: 20 },
    'Claude Sonnet 5.5': { input: 2, cacheRead: 0.1, cacheWrite: 2.5, output: 10 },
    'Claude Sonnet 4.5': { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 },
    'Claude Haiku 5.5': { input: 0.1, cacheRead: 0.01, cacheWrite: 0.125, output: 0.5 },
    'Claude Haiku 4.5': { input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 5 },
  };

  const ok = diffPricing({
    checkedAt: '2026-12-21',
    builtinPrices: syncedBuiltins,
    antigravityModels: ag.models,
    geminiModels: gemini.models,
    claudeModels: claude.models,
    claudeMeta: claude.meta,
    upcomingChanges: gemini.upcomingChanges,
  });
  assert.equal(ok.inSync, true);
  assert.deepEqual(ok.rateDiffs, []);
  assert.deepEqual(ok.newOfficialModels, []);
  assert.deepEqual(ok.missingFromBuiltin, []);
  assert.ok(ok.upcomingChanges.length >= 1);
  // Valid compact JSON roundtrip
  assert.deepEqual(JSON.parse(formatCompactReportJson(ok)), ok);

  // Drifted built-in: wrong Flash rate, missing Gemini Helium & Claude Haiku 5.5, plus parse warning
  const driftedBuiltins = { ...syncedBuiltins };
  delete driftedBuiltins['Gemini Helium'];
  delete driftedBuiltins['Claude Haiku 5.5'];
  driftedBuiltins['Gemini 3.8 Flash'] = { input: 0.5, cacheRead: 0.05, cacheWrite: 0.5, output: 3.0 };

  const drift = diffPricing({
    checkedAt: '2026-12-21',
    builtinPrices: driftedBuiltins,
    antigravityModels: ag.models,
    geminiModels: gemini.models,
    claudeModels: claude.models,
    claudeMeta: claude.meta,
    upcomingChanges: gemini.upcomingChanges,
    parseWarnings: ['sample warning'],
  });
  assert.equal(drift.inSync, false);
  assert.deepEqual(
    drift.rateDiffs.map((d) => d.model),
    ['Gemini 3.8 Flash'],
  );
  assert.deepEqual(drift.missingFromBuiltin, ['Gemini Helium']);
  assert.deepEqual(
    drift.newOfficialModels.map((m) => m.model).sort(),
    ['Claude Haiku 5.5', 'Gemini Helium'],
  );
  assert.deepEqual(drift.parseWarnings, ['sample warning']);
});

test('local ledger scanner, classifier, mirror fallback, and CLI flags work 100% offline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ag-sync-pricing-test-'));
  try {
    const accDir = join(dir, 'account-hash-1');
    mkdirSync(accDir, { recursive: true });
    writeFileSync(
      join(accDir, 'sample.json'),
      JSON.stringify({
        schema: 1,
        account: { email: 'private@example.invalid' },
        records: [
          { model: 'Gemini 4 Neon (High)' },
          { model: 'Gemini Neon (XHigh)' },
          { model: 'MODEL_PLACEHOLDER_M99' },
          { model: 'Brand New Model 9.0 (Medium)' },
        ],
      }),
      'utf8',
    );
    writeFileSync(join(accDir, 'backfill-v1.json'), JSON.stringify({ records: [{ model: 'Ignored' }] }), 'utf8');

    const scanned = scanLocalLedgerModels([dir]);
    assert.deepEqual(scanned, [
      'Brand New Model 9.0 (Medium)',
      'Gemini 4 Neon (High)',
      'Gemini Neon (XHigh)',
      'MODEL_PLACEHOLDER_M99',
    ]);

    const builtin = parseBuiltinPricingSource(`
      export const DEFAULT_MODEL_PRICES_UPDATED_AT = '2026-12-21';
      export const DEFAULT_MODEL_PRICES = Object.freeze({
        'Gemini Neon': freezeRate({ input: 3, cacheRead: 0.15, cacheWrite: 3, output: 15 }),
        'Gemini Carbon': freezeRate({ input: 4, cacheRead: 0.2, cacheWrite: 4, output: 20 }),
        'Gemini Helium': freezeRate({ input: 1.5, cacheRead: 0.075, cacheWrite: 1.5, output: 7.5 }),
        'Gemini 3.8 Flash': freezeRate({ input: 0.75, cacheRead: 0.075, cacheWrite: 0.75, output: 3.75 }),
        'Gemini 3.5 Flash Lite': freezeRate({ input: 0.3, cacheRead: 0.03, cacheWrite: 0.3, output: 2.5 }),
        'Gemini 3.1 Pro': freezeRate({ input: 2, cacheRead: 0.2, cacheWrite: 2, output: 12 }),
        'Claude Opus 5.5': freezeRate({ input: 4, cacheRead: 0.2, cacheWrite: 5, output: 20 }),
        'Claude Sonnet 5.5': freezeRate({ input: 2, cacheRead: 0.1, cacheWrite: 2.5, output: 10 }),
        'Claude Sonnet 4.5': freezeRate({ input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 }),
        'Claude Haiku 5.5': freezeRate({ input: 0.1, cacheRead: 0.01, cacheWrite: 0.125, output: 0.5 }),
        'Claude Haiku 4.5': freezeRate({ input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 5 }),
      });
    `);
    assert.equal(builtin.updatedAt, '2026-12-21');
    const classified = classifyLocalModels(scanned, builtin.prices, builtin);
    assert.deepEqual(classified.localUnpriced, ['Brand New Model 9.0']);
    assert.deepEqual(classified.localUnmappedPlaceholders, ['MODEL_PLACEHOLDER_M99']);

    // Test runSyncCheck offline with primary Gemini URL failing and fallback mirror succeeding
    const pricingFile = join(dir, 'pricing.ts');
    writeFileSync(
      pricingFile,
      `export const DEFAULT_MODEL_PRICES = Object.freeze(${JSON.stringify(builtin.prices)});`,
      'utf8',
    );
    const report = await runSyncCheck({
      pricingSourcePath: pricingFile,
      asOfDate: '2026-12-21',
      ledgerDirs: [dir],
      fetcher: async (url) => {
        if (url.includes('antigravity.google')) return SAMPLE_ANTIGRAVITY_MODELS_MD;
        if (url.includes('aistudio.google.com')) throw new Error('simulated timeout');
        if (url.includes('ai.google.dev')) return SAMPLE_GEMINI_PRICING_MD;
        if (url.includes('platform.claude.com')) return SAMPLE_CLAUDE_PRICING_MD;
        throw new Error(`unexpected URL ${url}`);
      },
    });
    assert.equal(report.inSync, true);
    assert.deepEqual(report.fetchErrors, []);
    assert.deepEqual(report.localUnpriced, ['Brand New Model 9.0']);
    assert.deepEqual(report.localUnmappedPlaceholders, ['MODEL_PLACEHOLDER_M99']);
    const serialized = JSON.stringify(report);
    assert.equal(serialized.includes('private@example.invalid'), false);
    assert.equal(serialized.includes(dir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const parsedArgs = parseCliArgs(['--check', '--json', '--date', '2027-01-01', '--no-local']);
  assert.deepEqual(parsedArgs, {
    check: true,
    json: true,
    includeLocal: false,
    asOfDate: '2027-01-01',
    strict: false,
    help: false,
  });
  assert.throws(() => parseCliArgs(['--date', 'bad-date']));
  assert.throws(() => parseCliArgs(['--unknown']));
});

test('parseBuiltinPricingSource cleanly parses real repo src/shared/pricing.ts offline', () => {
  const realPath = join(REPO, 'src', 'shared', 'pricing.ts');
  const parsed = parseBuiltinPricingSource(readFileSync(realPath, 'utf8'));
  assert.deepEqual(parsed.warnings, []);
  assert.ok(Object.keys(parsed.prices).length >= 19);
  assert.ok(Object.hasOwn(parsed.prices, 'Claude Opus 5.5'));
  assert.ok(Object.hasOwn(parsed.prices, 'Gemini 3.8 Flash'));
});
