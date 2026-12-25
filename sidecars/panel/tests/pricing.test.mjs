import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const PRICING_SRC = join(REPO, 'src', 'shared', 'pricing.ts');

let cachedPricingModulePromise;
async function loadPricingModule(t) {
  if (!existsSync(PRICING_SRC)) {
    t.skip('src/shared/pricing.ts is absent in this environment');
    return null;
  }
  if (!cachedPricingModulePromise) {
    cachedPricingModulePromise = (async () => {
      const esbuild = await import('esbuild').catch(() => null);
      if (esbuild) {
        const dir = await mkdtemp(join(tmpdir(), 'ag-pricing-test-'));
        try {
          const outfile = join(dir, 'pricing.mjs');
          await esbuild.build({
            entryPoints: [PRICING_SRC],
            outfile,
            bundle: true,
            format: 'esm',
            platform: 'node',
            target: 'node20',
            packages: 'external',
          });
          return await import(pathToFileURL(outfile).href);
        } finally {
          await rm(dir, { recursive: true, force: true }).catch(() => {});
        }
      }
      try {
        return await import(pathToFileURL(PRICING_SRC).href);
      } catch {
        return null;
      }
    })();
  }
  const mod = await cachedPricingModulePromise;
  if (!mod) {
    t.skip('Neither esbuild nor native TypeScript loading is available');
    return null;
  }
  return mod;
}

const approxEqual = (actual, expected, eps = 1e-9, msg = '') => {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${msg ? `${msg}: ` : ''}expected ${actual} to be within ${eps} of ${expected}`,
  );
};

test('DEFAULT_MODEL_PRICES contains all verified 2026-12-21 official API rates and is frozen', async (t) => {
  const pricing = await loadPricingModule(t);
  if (!pricing) return;

  assert.equal(pricing.DEFAULT_COST_CURRENCY, 'USD');
  assert.equal(pricing.DEFAULT_COST_EXCHANGE_RATE, 7.2);
  assert.equal(pricing.DEFAULT_MODEL_PRICES_UPDATED_AT, '2026-12-21');
  assert.equal(Object.isFrozen(pricing.DEFAULT_MODEL_PRICES), true);

  const expected = {
    'Gemini Neon': { input: 3.0, cacheRead: 0.15, cacheWrite: 3.0, output: 15.0 },
    'Gemini Carbon': { input: 4.0, cacheRead: 0.2, cacheWrite: 4.0, output: 20.0 },
    'Gemini Helium': { input: 1.5, cacheRead: 0.075, cacheWrite: 1.5, output: 7.5 },
    'Gemini Hydrogen': { input: 1.5, cacheRead: 0.075, cacheWrite: 1.5, output: 7.5 },
    'Gemini Argon': { input: 4.0, cacheRead: 0.2, cacheWrite: 4.0, output: 20.0 },
    'Gemini 3.8 Flash': { input: 0.75, cacheRead: 0.075, cacheWrite: 0.75, output: 3.75 },
    'Gemini 3.7 Flash': { input: 0.75, cacheRead: 0.075, cacheWrite: 0.75, output: 3.75 },
    'Gemini 3.6 Flash': { input: 0.75, cacheRead: 0.075, cacheWrite: 0.75, output: 3.75 },
    'Gemini 3.5 Flash Lite': { input: 0.3, cacheRead: 0.03, cacheWrite: 0.3, output: 2.5 },
    'Gemini 3.1 Pro': { input: 2.0, cacheRead: 0.2, cacheWrite: 2.0, output: 12.0 },
    'Gemini 2.5 Pro': { input: 1.25, cacheRead: 0.125, cacheWrite: 1.25, output: 10.0 },
    'Gemini 2.5 Flash': { input: 0.3, cacheRead: 0.03, cacheWrite: 0.3, output: 2.5 },
    'Claude Opus 5.5': { input: 4.0, cacheRead: 0.2, cacheWrite: 5.0, output: 20.0 },
    'Claude Sonnet 5.5': { input: 2.0, cacheRead: 0.1, cacheWrite: 2.5, output: 10.0 },
    'Claude Haiku 5.5': { input: 0.1, cacheRead: 0.01, cacheWrite: 0.125, output: 0.5 },
    'Claude Opus 4.6': { input: 5.0, cacheRead: 0.5, cacheWrite: 6.25, output: 25.0 },
    'Claude Opus 4.5': { input: 5.0, cacheRead: 0.5, cacheWrite: 6.25, output: 25.0 },
    'Claude Sonnet 4.6': { input: 3.0, cacheRead: 0.3, cacheWrite: 3.75, output: 15.0 },
    'Claude Sonnet 4.5': { input: 3.0, cacheRead: 0.3, cacheWrite: 3.75, output: 15.0 },
    'Claude Haiku 4.5': { input: 1.0, cacheRead: 0.1, cacheWrite: 1.25, output: 5.0 },
    'GPT-OSS 120B': { input: 0.15, cacheRead: 0.075, cacheWrite: 0.15, output: 0.6 },
  };

  assert.deepEqual(pricing.DEFAULT_MODEL_PRICES, expected);
  assert.equal(Object.isFrozen(pricing.DEFAULT_MODEL_PRICES['Gemini Carbon']), true);
  assert.equal(Object.isFrozen(pricing.DEFAULT_MODEL_PRICES['Gemini Helium']), true);
  assert.equal(Object.isFrozen(pricing.DEFAULT_MODEL_PRICES['Claude Haiku 5.5']), true);
});

test('canonicalPricingModelKey normalizes orchestrators, host variants, dates, and version dashes', async (t) => {
  const pricing = await loadPricingModule(t);
  if (!pricing) return;

  const cases = [
    [null, ''],
    [undefined, ''],
    ['   ', ''],
    ['Orchestrator (Neon)', 'Gemini Neon'],
    ['orchestrator-neon', 'Gemini Neon'],
    ['gemini-pro-orchestrator-neon', 'Gemini Neon'],
    ['Orchestrator (Argon)', 'Gemini Argon'],
    ['orchestrator-argon', 'Gemini Argon'],
    ['gemini-pro-orchestrator-g1-pro', 'Gemini Argon'],
    ['Orchestrator (Hydrogen)', 'Gemini Hydrogen'],
    ['Orchestrator (Carbon)', 'Gemini Carbon'],
    ['Orchestrator (Helium)', 'Gemini Helium'],
    ['gemini-pro-orchestrator-helium', 'Gemini Helium'],
    ['gemini-pro-orchestrator-carbon-high', 'Gemini Carbon'],
    ['Gemini 4 Hydrogen (Orchestrator)', 'Gemini Hydrogen'],
    ['Gemini 4 Argon (High)', 'Gemini Argon'],
    ['Gemini 4 Neon (XHigh)', 'Gemini Neon'],
    ['Gemini 4 Carbon (Medium)', 'Gemini Carbon'],
    ['Gemini Neon (Extra)', 'Gemini Neon'],
    ['Gemini Neon (Extra High)', 'Gemini Neon'],
    ['Gemini Helium (Minimal)', 'Gemini Helium'],
    ['gemini-helium-minimal', 'Gemini Helium'],
    ['gemini-helium-extra', 'Gemini Helium'],
    ['gemini-helium-c', 'Gemini Helium'],
    ['gemini-neon-s', 'Gemini Neon'],
    ['gemini-carbon-c', 'Gemini Carbon'],
    ['gemini-4-neon-s', 'Gemini Neon'],
    ['gemini-4-carbon-c', 'Gemini Carbon'],
    ['gemini-4-hydrogen-tiered-high', 'Gemini Hydrogen'],
    ['gemini-4-argon-trial-low', 'Gemini Argon'],
    ['Gemini Flash', 'Gemini 3.8 Flash'],
    ['gemini-flash', 'Gemini 3.8 Flash'],
    ['gemini-flash-worker-agy', 'Gemini 3.8 Flash'],
    ['Gemini Flash (High)', 'Gemini 3.8 Flash'],
    ['Gemini 3.8 Flash (High)', 'Gemini 3.8 Flash'],
    ['gemini-3.8-flash-tiered', 'Gemini 3.8 Flash'],
    ['gemini-3.8-flash-trial', 'Gemini 3.8 Flash'],
    ['gemini-3.8-flash-n', 'Gemini 3.8 Flash'],
    ['gemini-3.8-flash-exp-a', 'Gemini 3.8 Flash'],
    ['gemini-3.8-flash-2026-12-01', 'Gemini 3.8 Flash'],
    ['gemini-3.7-flash-medium', 'Gemini 3.7 Flash'],
    ['gemini-3.6-flash-low', 'Gemini 3.6 Flash'],
    ['gemini-3.5-flash-lite', 'Gemini 3.5 Flash Lite'],
    ['Gemini 3.5 Flash Lite (High)', 'Gemini 3.5 Flash Lite'],
    ['gemini-3-1-pro-preview', 'Gemini 3.1 Pro'],
    ['gemini-2.5-pro-preview-06-05', 'Gemini 2.5 Pro'],
    ['gemini-2-5-flash', 'Gemini 2.5 Flash'],
    ['Claude Opus 5.5 (High)', 'Claude Opus 5.5'],
    ['claude-opus-5-5-medium', 'Claude Opus 5.5'],
    ['claude-opus-5-5-20261101', 'Claude Opus 5.5'],
    ['claude-sonnet-5-5-thinking', 'Claude Sonnet 5.5'],
    ['Claude Haiku 5.5 (Minimal)', 'Claude Haiku 5.5'],
    ['claude-haiku-5-5-20261201', 'Claude Haiku 5.5'],
    ['Claude Sonnet 4.6 (Thinking)', 'Claude Sonnet 4.6'],
    ['claude-opus-4-6-20260205', 'Claude Opus 4.6'],
    ['claude-opus-4-5-20251101', 'Claude Opus 4.5'],
    ['claude-sonnet-4-5-20250929', 'Claude Sonnet 4.5'],
    ['claude-haiku-4-5-20251001', 'Claude Haiku 4.5'],
    ['GPT-OSS 120B (Medium)', 'GPT-OSS 120B'],
    ['gpt-oss-120b', 'GPT-OSS 120B'],
    ['gpt-oss-120b-high', 'GPT-OSS 120B'],
    ['Gemini 3.8 Pro', 'Gemini 3.8 Pro'],
    ['GPT 5.4', 'GPT 5.4'],
  ];

  for (const [input, expected] of cases) {
    assert.equal(pricing.canonicalPricingModelKey(input), expected, `mapping failed for ${String(input)}`);
  }
});

test('resolveModelPrice prioritizes custom raw -> custom canonical -> legacy custom -> builtin -> unpriced safely', async (t) => {
  const pricing = await loadPricingModule(t);
  if (!pricing) return;

  const builtin = pricing.resolveModelPrice('Orchestrator (Argon)');
  assert.equal(builtin.key, 'Gemini Argon');
  assert.equal(builtin.source, 'builtin');
  assert.deepEqual(builtin.rate, pricing.DEFAULT_MODEL_PRICES['Gemini Argon']);

  const helium = pricing.resolveModelPrice('Gemini Helium (Minimal)');
  assert.equal(helium.key, 'Gemini Helium');
  assert.equal(helium.source, 'builtin');
  assert.deepEqual(helium.rate, pricing.DEFAULT_MODEL_PRICES['Gemini Helium']);

  const haiku55 = pricing.resolveModelPrice('claude-haiku-5-5-20261201');
  assert.equal(haiku55.key, 'Claude Haiku 5.5');
  assert.equal(haiku55.source, 'builtin');
  assert.deepEqual(haiku55.rate, pricing.DEFAULT_MODEL_PRICES['Claude Haiku 5.5']);

  const customCanonicalRate = { input: 3.5, cacheRead: 0.1, cacheWrite: 3.5, output: 16 };
  const customRawRate = { input: 9.0, cacheRead: 0.9, cacheWrite: 9.0, output: 30 };

  const viaCanonical = pricing.resolveModelPrice('gemini-3.8-flash-tiered', {
    'Gemini 3.8 Flash': customCanonicalRate,
  });
  assert.equal(viaCanonical.key, 'Gemini 3.8 Flash');
  assert.equal(viaCanonical.source, 'custom');
  assert.deepEqual(viaCanonical.rate, customCanonicalRate);

  const viaRaw = pricing.resolveModelPrice('gemini-3.8-flash-tiered', {
    'Gemini 3.8 Flash': customCanonicalRate,
    'gemini-3.8-flash-tiered': customRawRate,
  });
  assert.equal(viaRaw.key, 'gemini-3.8-flash-tiered');
  assert.equal(viaRaw.source, 'custom');
  assert.deepEqual(viaRaw.rate, customRawRate);

  // Legacy saved override ('Gemini 4 Carbon') still resolves for both new and legacy model names
  const legacyCustom = { 'Gemini 4 Carbon': customCanonicalRate };
  for (const name of ['Gemini Carbon', 'Gemini Carbon (High)', 'Gemini 4 Carbon', 'Gemini 4 Carbon (High)']) {
    const res = pricing.resolveModelPrice(name, legacyCustom);
    assert.equal(res.key, 'Gemini Carbon', `legacy key for ${name}`);
    assert.equal(res.source, 'custom', `legacy source for ${name}`);
    assert.deepEqual(res.rate, customCanonicalRate, `legacy rate for ${name}`);
  }

  // Canonical custom key takes precedence over legacy key when both exist
  const bothCustom = {
    'Gemini 4 Carbon': customCanonicalRate,
    'Gemini Carbon': customRawRate,
  };
  assert.deepEqual(pricing.resolveModelPrice('Gemini 4 Carbon', bothCustom), {
    key: 'Gemini Carbon',
    rate: customRawRate,
    source: 'custom',
  });

  // Exact-default custom overrides (both canonical and legacy) resolve cleanly as builtin
  const exactNeon = { input: 3.0, cacheRead: 0.15, cacheWrite: 3.0, output: 15.0 };
  for (const custom of [{ 'Gemini Neon': exactNeon }, { 'Gemini 4 Neon': exactNeon }]) {
    const res = pricing.resolveModelPrice('Gemini Neon (High)', custom);
    assert.equal(res.key, 'Gemini Neon');
    assert.equal(res.source, 'builtin');
    assert.deepEqual(res.rate, pricing.DEFAULT_MODEL_PRICES['Gemini Neon']);
  }

  const unpriced = pricing.resolveModelPrice('Future Model 9.0 (High)');
  assert.deepEqual(unpriced, { key: 'Future Model 9.0', rate: null, source: 'unpriced' });

  for (const protoKey of ['toString', 'constructor', '__proto__']) {
    const res = pricing.resolveModelPrice(protoKey, {});
    assert.equal(res.source, 'unpriced');
    assert.equal(res.rate, null);
  }
});

test('hasEffectiveCustomPrices and normalizeCustomModelPrices migrate legacy keys and ignore exact defaults', async (t) => {
  const pricing = await loadPricingModule(t);
  if (!pricing) return;

  assert.equal(pricing.hasEffectiveCustomPrices(null), false);
  assert.equal(pricing.hasEffectiveCustomPrices(undefined), false);
  assert.equal(pricing.hasEffectiveCustomPrices({}), false);

  const exactNeon = { input: 3.0, cacheRead: 0.15, cacheWrite: 3.0, output: 15.0 };
  const exactCarbon = { input: 4.0, cacheRead: 0.2, cacheWrite: 4.0, output: 20.0 };
  const distinctCarbon = { input: 3.5, cacheRead: 0.15, cacheWrite: 3.5, output: 18.0 };
  const privateRate = { input: 0.5, cacheRead: 0.05, cacheWrite: 0.5, output: 2.0 };

  assert.equal(pricing.hasEffectiveCustomPrices({ 'Gemini Neon': exactNeon }), false);
  assert.equal(pricing.hasEffectiveCustomPrices({ 'Gemini 4 Neon': exactNeon }), false);
  assert.deepEqual(pricing.normalizeCustomModelPrices({ 'Gemini Neon': exactNeon, 'Gemini 4 Carbon': exactCarbon }), {});

  assert.equal(pricing.hasEffectiveCustomPrices({ 'Gemini 4 Carbon': distinctCarbon }), true);
  assert.deepEqual(
    pricing.normalizeCustomModelPrices({ 'Gemini 4 Carbon': distinctCarbon, 'Gemini Neon': exactNeon }),
    { 'Gemini Carbon': distinctCarbon },
  );

  // Canonical exact-default overrides legacy distinct override
  assert.equal(
    pricing.hasEffectiveCustomPrices({ 'Gemini 4 Carbon': distinctCarbon, 'Gemini Carbon': exactCarbon }),
    false,
  );
  assert.deepEqual(
    pricing.normalizeCustomModelPrices({ 'Gemini 4 Carbon': distinctCarbon, 'Gemini Carbon': exactCarbon }),
    {},
  );

  assert.equal(pricing.hasEffectiveCustomPrices({ 'My Private Model': privateRate }), true);
});

test('calculateBucketCost computes exact 4-part formula, cache savings, and unpriced behavior', async (t) => {
  const pricing = await loadPricingModule(t);
  if (!pricing) return;

  // Gemini 4 Carbon: input $4, cacheRead $0.2, cacheWrite $4, output $20
  const gemini = pricing.calculateBucketCost('Gemini 4 Carbon (High)', {
    uncached: 500_000,
    cacheRead: 2_000_000,
    cacheWrite: 250_000,
    output: 100_000,
    total: 2_850_000,
  });
  // cost = 0.5*4 + 2*0.2 + 0.25*4 + 0.1*20 = 2 + 0.4 + 1 + 2 = 5.4
  // withoutCache = (0.5 + 2 + 0.25)*4 + 0.1*20 = 11 + 2 = 13.0
  // savings = 13.0 - 5.4 = 7.6
  assert.equal(gemini.complete, true);
  assert.deepEqual(gemini.unpricedModels, []);
  approxEqual(gemini.costUsd, 5.4, 1e-9, 'gemini costUsd');
  approxEqual(gemini.withoutCacheUsd, 13.0, 1e-9, 'gemini withoutCacheUsd');
  approxEqual(gemini.cacheSavingsUsd, 7.6, 1e-9, 'gemini cacheSavingsUsd');

  // Claude Opus 5.5: input $4, cacheRead $0.2, cacheWrite $5 (1.25x), output $20
  const claude = pricing.calculateBucketCost('claude-opus-5-5-medium', {
    uncached: 100_000,
    cacheRead: 1_000_000,
    cacheWrite: 200_000,
    output: 50_000,
    total: 1_350_000,
  });
  // cost = 0.1*4 + 1*0.2 + 0.2*5 + 0.05*20 = 0.4 + 0.2 + 1.0 + 1.0 = 2.6
  // withoutCache = 1.3*4 + 0.05*20 = 5.2 + 1.0 = 6.2
  // savings = 6.2 - 2.6 = 3.6
  assert.equal(claude.complete, true);
  approxEqual(claude.costUsd, 2.6, 1e-9, 'claude costUsd');
  approxEqual(claude.withoutCacheUsd, 6.2, 1e-9, 'claude withoutCacheUsd');
  approxEqual(claude.cacheSavingsUsd, 3.6, 1e-9, 'claude cacheSavingsUsd');

  // Cache-write-only Claude turn must clamp net savings at 0 (never negative)
  const writeOnly = pricing.calculateBucketCost('Claude Sonnet 4.6', {
    uncached: 0,
    cacheRead: 0,
    cacheWrite: 1_000_000,
    output: 0,
    total: 1_000_000,
  });
  approxEqual(writeOnly.costUsd, 3.75);
  approxEqual(writeOnly.withoutCacheUsd, 3.0);
  assert.equal(writeOnly.cacheSavingsUsd, 0);

  // Unpriced model does not fabricate $0 as complete
  const unknown = pricing.calculateBucketCost('Brand New Model (XHigh)', {
    uncached: 1_000_000,
    cacheRead: 500_000,
    cacheWrite: 0,
    output: 200_000,
    total: 1_700_000,
  });
  assert.deepEqual(unknown, {
    costUsd: 0,
    withoutCacheUsd: 0,
    cacheSavingsUsd: 0,
    complete: false,
    unpricedModels: ['Brand New Model'],
  });

  // Custom price resolves previously unpriced model
  const customRes = pricing.calculateBucketCost(
    'Brand New Model (XHigh)',
    { uncached: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 1_000_000, total: 2_000_000 },
    { 'Brand New Model': { input: 1, cacheRead: 0.1, cacheWrite: 1, output: 4 } },
  );
  assert.equal(customRes.complete, true);
  approxEqual(customRes.costUsd, 5.0);
});

test('calculateModelsMapCost aggregates across models, deduplicates unpriced keys, and skips empty rows', async (t) => {
  const pricing = await loadPricingModule(t);
  if (!pricing) return;

  assert.deepEqual(pricing.calculateModelsMapCost(null), {
    costUsd: 0,
    withoutCacheUsd: 0,
    cacheSavingsUsd: 0,
    complete: true,
    unpricedModels: [],
  });

  const mixed = pricing.calculateModelsMapCost({
    'Gemini 3.8 Flash (High)': {
      uncached: 1_000_000,
      cacheRead: 1_000_000,
      cacheWrite: 0,
      output: 1_000_000,
      total: 3_000_000,
    },
    'Orchestrator (Neon)': {
      uncached: 1_000_000,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      total: 1_000_000,
    },
    'Mystery Model (High)': {
      uncached: 10_000,
      cacheRead: 0,
      cacheWrite: 0,
      output: 5_000,
      total: 15_000,
    },
    'Mystery Model (Low)': {
      uncached: 20_000,
      cacheRead: 0,
      cacheWrite: 0,
      output: 5_000,
      total: 25_000,
    },
    'Unused Mystery': {
      uncached: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      total: 0,
    },
  });
  // Flash: 0.75 + 0.075 + 3.75 = 4.575; withoutCache = 1.5 + 3.75 = 5.25
  // Neon: 3.0; withoutCache = 3.0
  // Total: cost = 7.575, withoutCache = 8.25, savings = 0.675
  assert.equal(mixed.complete, false);
  assert.deepEqual(mixed.unpricedModels, ['Mystery Model']);
  approxEqual(mixed.costUsd, 7.575);
  approxEqual(mixed.withoutCacheUsd, 8.25);
  approxEqual(mixed.cacheSavingsUsd, 0.675);

  // Zero-token unpriced entry alone does not mark map incomplete
  const zeroOnly = pricing.calculateModelsMapCost({
    'Gemini 3.8 Flash': { uncached: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0, total: 1_000_000 },
    'Unused Unpriced': { uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 },
  });
  assert.equal(zeroOnly.complete, true);
  assert.deepEqual(zeroOnly.unpricedModels, []);
  approxEqual(zeroOnly.costUsd, 0.75);
});

test('formatCurrency supports USD/CNY conversion, approx, compact ticks, small amounts, and unpriced dash', async (t) => {
  const pricing = await loadPricingModule(t);
  if (!pricing) return;

  assert.equal(pricing.formatCurrency(0, 'USD', 7.2), '$0.00');
  assert.equal(pricing.formatCurrency(-0, 'USD', 7.2), '$0.00');
  assert.equal(pricing.formatCurrency(0, 'USD', 7.2, { approx: true }), '≈ $0.00');
  assert.equal(pricing.formatCurrency(0.00001, 'USD', 7.2), '<$0.0001');
  assert.equal(pricing.formatCurrency(0.002775, 'USD', 7.2), '$0.0028');
  assert.equal(pricing.formatCurrency(0.00999, 'USD', 7.2), '$0.01');
  assert.equal(pricing.formatCurrency(12.345, 'USD', 7.2), '$12.35');
  assert.equal(pricing.formatCurrency(1542.8, 'USD', 7.2, { approx: true }), '≈ $1,542.80');

  assert.equal(pricing.formatCurrency(10, 'CNY', 7.2), '¥72.00');
  assert.equal(pricing.formatCurrency(10, 'CNY', 7.35, { approx: true }), '≈ ¥73.50');
  assert.equal(pricing.formatCurrency(1000, 'CNY', 7.2), '¥7,200.00');

  assert.equal(pricing.formatCurrency(0, 'USD', 7.2, { compact: true }), '$0');
  assert.equal(pricing.formatCurrency(0.0025, 'USD', 7.2, { compact: true }), '$0.0025');
  assert.equal(pricing.formatCurrency(2, 'USD', 7.2, { compact: true }), '$2');
  assert.equal(pricing.formatCurrency(1.25, 'USD', 7.2, { compact: true }), '$1.25');
  assert.equal(pricing.formatCurrency(25, 'USD', 7.2, { compact: true }), '$25');
  assert.equal(pricing.formatCurrency(120.4, 'USD', 7.2, { compact: true }), '$120');
  assert.equal(pricing.formatCurrency(1500, 'USD', 7.2, { compact: true }), '$1.5K');
  assert.equal(pricing.formatCurrency(2_400_000, 'USD', 7.2, { compact: true }), '$2.4M');
  assert.equal(pricing.formatCurrency(1000, 'CNY', 7.2, { compact: true }), '¥7.2K');

  assert.equal(pricing.formatCurrency(42, 'USD', 7.2, { unpriced: true }), '—');
  assert.equal(pricing.formatCurrency(42, 'USD', 7.2, { dashOnUnpriced: true }), '—');
  assert.equal(pricing.formatCurrency(Number.NaN, 'USD', 7.2), '—');
  assert.equal(pricing.formatCurrency(Infinity, 'CNY', 7.2), '—');
});

test('listKnownPricingModels orders unpriced ledger -> priced ledger -> custom -> remaining builtins', async (t) => {
  const pricing = await loadPricingModule(t);
  if (!pricing) return;

  const customCarbon = { input: 3.5, cacheRead: 0.15, cacheWrite: 3.5, output: 18 };
  const exactNeon = { input: 3.0, cacheRead: 0.15, cacheWrite: 3.0, output: 15.0 };
  const customExtra = { input: 0.5, cacheRead: 0.05, cacheWrite: 0.5, output: 2.0 };
  const list = pricing.listKnownPricingModels(
    [
      'Gemini 3.8 Flash (High)',
      'gemini-3.8-flash-tiered',
      'Gemini 4 Carbon',
      'Gemini Carbon (High)',
      'Unknown Nova (High)',
    ],
    {
      'Gemini 4 Carbon': customCarbon,
      'Gemini Neon': exactNeon,
      'My Private Model': customExtra,
    },
  );

  // 1. Unpriced ledger model comes first
  assert.equal(list[0].key, 'Unknown Nova');
  assert.equal(list[0].inLedger, true);
  assert.equal(list[0].source, 'unpriced');
  assert.equal(list[0].rate, null);
  assert.equal(list[0].defaultRate, null);

  // 2. Priced ledger models come next (deduplicated, legacy 'Gemini 4 Carbon' migrated cleanly)
  const ledgerPriced = list.filter((e) => e.inLedger && e.source !== 'unpriced');
  assert.deepEqual(
    ledgerPriced.map((e) => e.key),
    ['Gemini Carbon', 'Gemini 3.8 Flash'],
  );
  assert.equal(ledgerPriced[0].source, 'custom');
  assert.deepEqual(ledgerPriced[0].rate, customCarbon);
  assert.deepEqual(ledgerPriced[0].defaultRate, pricing.DEFAULT_MODEL_PRICES['Gemini Carbon']);
  assert.equal(ledgerPriced[1].source, 'builtin');
  assert.equal(list.some((e) => e.key === 'Gemini 4 Carbon'), false);

  // Exact-default custom entry is treated cleanly as builtin
  const neonEntry = list.find((e) => e.key === 'Gemini Neon');
  assert.ok(neonEntry);
  assert.equal(neonEntry.source, 'builtin');

  // 3. Custom-only model appears before remaining builtins
  const customOnlyIdx = list.findIndex((e) => e.key === 'My Private Model');
  const firstOtherBuiltinIdx = list.findIndex((e) => !e.inLedger && e.source === 'builtin');
  assert.ok(customOnlyIdx > 0 && customOnlyIdx < firstOtherBuiltinIdx);
  assert.equal(list[customOnlyIdx].inLedger, false);
  assert.equal(list[customOnlyIdx].source, 'custom');
  assert.equal(list[customOnlyIdx].defaultRate, null);

  // All 21 builtins + 1 unpriced ledger + 1 custom-only = 23 unique rows
  assert.equal(list.length, 23);
});

test('normalizeModelNameBase enforces stripLite boundary and customModelPricesSignature is deterministic', async (t) => {
  const pricing = await loadPricingModule(t);
  if (!pricing) return;

  assert.equal(pricing.normalizeModelNameBase('Gemini 3.5 Flash (Lite)', { stripLite: false }), 'Gemini 3.5 Flash (Lite)');
  assert.equal(pricing.normalizeModelNameBase('Gemini 3.5 Flash (Lite)', { stripLite: true }), 'Gemini 3.5 Flash');
  assert.equal(pricing.normalizeModelNameBase('gemini-3.5-flash-lite', { stripLite: false }), 'Gemini 3.5 Flash Lite');
  assert.equal(pricing.normalizeModelNameBase('gemini-3.5-flash-lite', { stripLite: true }), 'Gemini 3.5 Flash Lite');
  assert.equal(pricing.normalizeModelNameBase('Orchestrator (Argon)', { stripLite: true }), 'Orchestrator (Argon)');
  assert.equal(pricing.normalizeModelNameBase('Gemini 4 Carbon (High)', { stripLite: true }), 'Gemini Carbon');

  assert.equal(pricing.customModelPricesSignature(null), '');
  assert.equal(pricing.customModelPricesSignature(undefined), '');
  assert.equal(pricing.customModelPricesSignature({}), '');
  const sigA = pricing.customModelPricesSignature({
    'Model B': { input: 2, cacheRead: 0.2, cacheWrite: 2, output: 10 },
    'Model A': { input: 1, cacheRead: 0.1, cacheWrite: 1, output: 5 },
  });
  const sigB = pricing.customModelPricesSignature({
    'Model A': { input: 1, cacheRead: 0.1, cacheWrite: 1, output: 5 },
    'Model B': { input: 2, cacheRead: 0.2, cacheWrite: 2, output: 10 },
  });
  assert.equal(sigA, sigB);
  assert.equal(sigA, 'Model A:1,0.1,1,5|Model B:2,0.2,2,10');
});
