import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const KPI_SRC = join(REPO, 'src', 'ui', 'usage-modal', 'kpi-sparkline.ts');
const AGG_SRC = join(REPO, 'src', 'ui', 'usage-modal', 'aggregator.ts');
const SPOTLIGHT_SRC = join(REPO, 'src', 'ui', 'usage-modal', 'overview-spotlight.ts');

const wZh = (cn, _en) => cn;
const wEn = (_cn, en) => en;

let cachedModulesPromise;
async function loadModules(t) {
  if (!existsSync(KPI_SRC) || !existsSync(AGG_SRC)) {
    t.skip('Usage modal TypeScript sources are absent in this environment');
    return null;
  }
  if (!cachedModulesPromise) {
    cachedModulesPromise = (async () => {
      const esbuild = await import('esbuild').catch(() => null);
      if (!esbuild) return null;
      const dir = await mkdtemp(join(tmpdir(), 'ag-kpi-trends-test-'));
      try {
        const kpiOut = join(dir, 'kpi-sparkline.mjs');
        const aggOut = join(dir, 'aggregator.mjs');
        const spotOut = join(dir, 'overview-spotlight.mjs');
        await Promise.all([
          esbuild.build({
            entryPoints: [KPI_SRC],
            outfile: kpiOut,
            bundle: true,
            format: 'esm',
            platform: 'node',
            target: 'node20',
            packages: 'external',
          }),
          esbuild.build({
            entryPoints: [AGG_SRC],
            outfile: aggOut,
            bundle: true,
            format: 'esm',
            platform: 'node',
            target: 'node20',
            packages: 'external',
          }),
          esbuild.build({
            entryPoints: [SPOTLIGHT_SRC],
            outfile: spotOut,
            bundle: true,
            format: 'esm',
            platform: 'node',
            target: 'node20',
            packages: 'external',
            loader: { '.css': 'text' },
          }),
        ]);
        const [kpi, agg, spotlight] = await Promise.all([
          import(pathToFileURL(kpiOut).href),
          import(pathToFileURL(aggOut).href),
          import(pathToFileURL(spotOut).href),
        ]);
        return { kpi, agg, spotlight };
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    })();
  }
  const mods = await cachedModulesPromise;
  if (!mods) {
    t.skip('esbuild is unavailable to compile TypeScript modules');
    return null;
  }
  return mods;
}

function makeDay(date, total, requests = total > 0 ? 1 : 0) {
  return {
    date,
    models:
      total > 0
        ? {
            'Gemini 3.8 Flash': {
              uncached: Math.floor(total * 0.5),
              cacheRead: Math.floor(total * 0.3),
              cacheWrite: 0,
              output: total - Math.floor(total * 0.5) - Math.floor(total * 0.3),
              total,
              requests,
            },
          }
        : {},
    hours: Array(24).fill(0),
    users: {},
    legacyTokens: 0,
  };
}

function makeSnapshot({ today, todayTokens, weekTokens, monthTokens, totalTokens = monthTokens, days = [] }) {
  return {
    accountKey: 'test',
    today,
    timeZone: 'Asia/Shanghai',
    models: ['Gemini 3.8 Flash'],
    days,
    todayTokens,
    weekTokens,
    monthTokens,
    totalTokens,
    requests: days.length,
    firstDate: days[0]?.date || today,
    syncing: false,
    unknownRequests: 0,
    partialRequests: 0,
    unreadableFiles: 0,
  };
}

test('computeKpiTrends formats 16.3x daily surge with exact baseline tooltip in zh-CN and en', async (t) => {
  const mods = await loadModules(t);
  if (!mods) return;

  const days = [
    makeDay('2026-11-10', 10_000_000, 12),
    makeDay('2026-12-09', 10_000_000, 10),
    makeDay('2026-12-18', 1_960_093, 5),
    makeDay('2026-12-19', 31_900_000, 42),
  ];
  const snap = makeSnapshot({
    today: '2026-12-19',
    todayTokens: 31_900_000,
    weekTokens: 9_900_000,
    monthTokens: 35_000_000,
    days,
  });
  const dayIndex = new mods.agg.UsageDayIndex();
  dayIndex.rebuild(snap);

  const [todayZh, weekZh, monthZh] = mods.kpi.computeKpiTrends(snap, dayIndex, wZh);
  assert.equal(todayZh.deltaText, '16.3× 较昨日');
  assert.equal(todayZh.deltaTone, 'up');
  assert.equal(todayZh.baselineLabel, '2026-12-18');
  assert.equal(todayZh.prevTokens, 1_960_093);
  assert.ok(todayZh.deltaPct && Math.abs(todayZh.deltaPct - 1527.473798) < 0.01);
  assert.match(todayZh.deltaTitle, /Token 环比/);
  assert.match(todayZh.deltaTitle, /2026-12-18/);
  assert.match(todayZh.deltaTitle, /昨日全天/);
  assert.match(todayZh.deltaTitle, /31\.9M/);
  assert.match(todayZh.deltaTitle, /2(\.0)?M/);
  assert.match(todayZh.deltaTitle, /\+1,527%/);
  assert.match(todayZh.deltaTitle, /16\.3×/);

  assert.equal(weekZh.deltaText, '-1.0% 较上周');
  assert.equal(weekZh.deltaTone, 'down');
  assert.equal(weekZh.baselineLabel, '2026-12-07 – 2026-12-12');
  assert.match(weekZh.deltaTitle, /2026-12-07 – 2026-12-12/);
  assert.match(weekZh.deltaTitle, /上周同期/);
  assert.match(weekZh.deltaTitle, /-1\.0%/);

  assert.equal(monthZh.deltaText, '+250% 较上月');
  assert.equal(monthZh.deltaTone, 'up');
  assert.equal(monthZh.baselineLabel, '2026-11-01 – 2026-11-19');
  assert.match(monthZh.deltaTitle, /2026-11-01 – 2026-11-19/);
  assert.match(monthZh.deltaTitle, /上月同期/);
  assert.match(monthZh.deltaTitle, /\+250%/);
  assert.match(monthZh.deltaTitle, /3\.5×/);

  const [todayEn, weekEn, monthEn] = mods.kpi.computeKpiTrends(snap, dayIndex, wEn);
  assert.equal(todayEn.deltaText, '16.3× vs yesterday');
  assert.equal(todayEn.deltaTone, 'up');
  assert.match(todayEn.deltaTitle, /Token delta/);
  assert.match(todayEn.deltaTitle, /2026-12-18 full day/);
  assert.match(todayEn.deltaTitle, /31\.9M vs 2(\.0)?M tokens/);
  assert.match(todayEn.deltaTitle, /\+1,527%/);
  assert.match(todayEn.deltaTitle, /~16\.3×/);

  assert.equal(weekEn.deltaText, '-1.0% vs last wk');
  assert.match(weekEn.deltaTitle, /same elapsed period/);
  assert.equal(monthEn.deltaText, '+250% vs last mo');
  assert.match(monthEn.deltaTitle, /same elapsed period/);
  assert.match(monthEn.deltaTitle, /~3\.5×/);
});

test('formatDelta respects 9.9x -> 10x multiplier switch, integer rounding, and >999x cap', async (t) => {
  const mods = await loadModules(t);
  if (!mods) return;

  const zhOpts = {
    label: '较昨日',
    zeroBaselineText: '昨日无用量',
    baselineDesc: '2026-12-18 昨日全天',
    w: wZh,
  };
  const enOpts = {
    label: 'vs yesterday',
    zeroBaselineText: 'None yesterday',
    baselineDesc: '2026-12-18 full day',
    w: wEn,
  };

  // Exact boundary 9.9x (+890%) stays percentage
  const ninePointNineZh = mods.kpi.formatDelta(9_900_000, 1_000_000, zhOpts);
  assert.equal(ninePointNineZh.deltaText, '+890% 较昨日');
  assert.equal(ninePointNineZh.deltaTone, 'up');
  assert.match(ninePointNineZh.deltaTitle, /\+890%/);
  assert.match(ninePointNineZh.deltaTitle, /9\.9×/);
  assert.equal(mods.kpi.formatDelta(9_900_000, 1_000_000, enOpts).deltaText, '+890% vs yesterday');

  // Exact boundary 10.0x (+900%) switches to clean multiplier without trailing .0
  const tenZh = mods.kpi.formatDelta(10_000_000, 1_000_000, zhOpts);
  assert.equal(tenZh.deltaText, '10× 较昨日');
  assert.equal(tenZh.deltaTone, 'up');
  assert.match(tenZh.deltaTitle, /\+900%/);
  assert.match(tenZh.deltaTitle, /10×/);
  assert.equal(mods.kpi.formatDelta(10_000_000, 1_000_000, enOpts).deltaText, '10× vs yesterday');

  // 125x rounds to integer
  const midMultZh = mods.kpi.formatDelta(125_400_000, 1_000_000, zhOpts);
  assert.equal(midMultZh.deltaText, '125× 较昨日');
  assert.equal(midMultZh.deltaTone, 'up');
  assert.match(midMultZh.deltaTitle, /\+12,440%/);
  assert.match(midMultZh.deltaTitle, /125×/);
  assert.equal(mods.kpi.formatDelta(125_400_000, 1_000_000, enOpts).deltaText, '125× vs yesterday');

  // 999.4x stays 999x; 1200x caps display at >999x while tooltip keeps exact 1,200x
  assert.equal(mods.kpi.formatDelta(999_400_000, 1_000_000, zhOpts).deltaText, '999× 较昨日');
  const hugeZh = mods.kpi.formatDelta(1_200_000_000, 1_000_000, zhOpts);
  assert.equal(hugeZh.deltaText, '>999× 较昨日');
  assert.equal(hugeZh.deltaTone, 'up');
  assert.match(hugeZh.deltaTitle, /\+119,900%/);
  assert.match(hugeZh.deltaTitle, /1,200×/);
  assert.equal(mods.kpi.formatDelta(1_200_000_000, 1_000_000, enOpts).deltaText, '>999× vs yesterday');

  // Small positive growth (<2x) omits multiplier in tooltip
  const smallUp = mods.kpi.formatDelta(1_125_000, 1_000_000, enOpts);
  assert.equal(smallUp.deltaText, '+12.5% vs yesterday');
  assert.equal(smallUp.deltaTone, 'up');
  assert.match(smallUp.deltaTitle, /\+12\.5%/);
  assert.doesNotMatch(smallUp.deltaTitle, /×/);
});

test('computeKpiTrends handles zero baseline (prev===0 && cur>0) and empty accounts (both 0)', async (t) => {
  const mods = await loadModules(t);
  if (!mods) return;

  // Zero baseline with active usage across Today, Week, and Month
  const activeSnap = makeSnapshot({
    today: '2026-12-19',
    todayTokens: 15_400,
    weekTokens: 450_000,
    monthTokens: 1_200_000,
    days: [makeDay('2026-12-19', 15_400, 2)],
  });
  const activeIdx = new mods.agg.UsageDayIndex();
  activeIdx.rebuild(activeSnap);

  const [todayZh, weekZh, monthZh] = mods.kpi.computeKpiTrends(activeSnap, activeIdx, wZh);
  assert.equal(todayZh.deltaPct, null);
  assert.equal(todayZh.deltaText, '昨日无用量');
  assert.equal(todayZh.deltaTone, 'flat');
  assert.match(todayZh.deltaTitle, /2026-12-18/);
  assert.match(todayZh.deltaTitle, /前期无用量/);
  assert.match(todayZh.deltaTitle, /15\.4K/);

  assert.equal(weekZh.deltaText, '上周同期无用量');
  assert.equal(weekZh.deltaTone, 'flat');
  assert.match(weekZh.deltaTitle, /上周同期/);
  assert.match(weekZh.deltaTitle, /450K/);

  assert.equal(monthZh.deltaText, '上月同期无用量');
  assert.equal(monthZh.deltaTone, 'flat');
  assert.match(monthZh.deltaTitle, /上月同期/);
  assert.match(monthZh.deltaTitle, /1\.2M/);

  const [todayEn, weekEn, monthEn] = mods.kpi.computeKpiTrends(activeSnap, activeIdx, wEn);
  assert.equal(todayEn.deltaText, 'None yesterday');
  assert.equal(todayEn.deltaTone, 'flat');
  assert.match(todayEn.deltaTitle, /no prior usage/i);
  assert.match(todayEn.deltaTitle, /15\.4K/);
  assert.equal(weekEn.deltaText, 'None last wk');
  assert.equal(weekEn.deltaTone, 'flat');
  assert.equal(monthEn.deltaText, 'None last mo');
  assert.equal(monthEn.deltaTone, 'flat');

  // Empty account: prev === 0 && current === 0 stays completely clean
  const emptySnap = makeSnapshot({
    today: '2026-12-19',
    todayTokens: 0,
    weekTokens: 0,
    monthTokens: 0,
    totalTokens: 0,
    days: [],
  });
  const emptyIdx = new mods.agg.UsageDayIndex();
  emptyIdx.rebuild(emptySnap);

  for (const w of [wZh, wEn]) {
    for (const metric of mods.kpi.computeKpiTrends(emptySnap, emptyIdx, w)) {
      assert.equal(metric.deltaPct, null);
      assert.equal(metric.deltaText, '');
      assert.equal(metric.deltaTone, 'flat');
      assert.equal(metric.deltaTitle, '');
    }
  }

  // Missing today field returns clean empty metrics including empty deltaTitle
  const missingTodaySnap = makeSnapshot({ today: '', todayTokens: 0, weekTokens: 0, monthTokens: 0, days: [] });
  for (const metric of mods.kpi.computeKpiTrends(missingTodaySnap, emptyIdx, wZh)) {
    assert.equal(metric.deltaText, '');
    assert.equal(metric.deltaTitle, '');
    assert.equal(metric.deltaTone, 'flat');
  }

  // First day of month / Monday collapses single-day baseline range cleanly without duplicated date
  const firstDaySnap = makeSnapshot({
    today: '2026-12-01',
    todayTokens: 1000,
    weekTokens: 2000,
    monthTokens: 1000,
    days: [makeDay('2026-11-01', 500, 1), makeDay('2026-12-01', 1000, 1)],
  });
  const firstDayIdx = new mods.agg.UsageDayIndex();
  firstDayIdx.rebuild(firstDaySnap);
  const [, , firstMonthTrend] = mods.kpi.computeKpiTrends(firstDaySnap, firstDayIdx, wZh);
  assert.equal(firstMonthTrend.baselineLabel, '2026-11-01');
  assert.match(firstMonthTrend.deltaTitle, /2026-11-01 上月同期/);
});

test('formatDelta handles negative drops (-58.0%, -100%) and flat (0.0%) in zh-CN and en', async (t) => {
  const mods = await loadModules(t);
  if (!mods) return;

  const zhOpts = {
    label: '较昨日',
    zeroBaselineText: '昨日无用量',
    baselineDesc: '2026-12-18 昨日全天',
    w: wZh,
  };
  const enOpts = {
    label: 'vs yesterday',
    zeroBaselineText: 'None yesterday',
    baselineDesc: '2026-12-18 full day',
    w: wEn,
  };

  const dropZh = mods.kpi.formatDelta(420_000, 1_000_000, zhOpts);
  assert.equal(dropZh.deltaText, '-58.0% 较昨日');
  assert.equal(dropZh.deltaTone, 'down');
  assert.match(dropZh.deltaTitle, /420K vs 1M/);
  assert.match(dropZh.deltaTitle, /-58\.0%/);

  const dropEn = mods.kpi.formatDelta(420_000, 1_000_000, enOpts);
  assert.equal(dropEn.deltaText, '-58.0% vs yesterday');
  assert.equal(dropEn.deltaTone, 'down');
  assert.match(dropEn.deltaTitle, /-58\.0%/);

  const zeroNowZh = mods.kpi.formatDelta(0, 2_000_000, zhOpts);
  assert.equal(zeroNowZh.deltaText, '-100% 较昨日');
  assert.equal(zeroNowZh.deltaTone, 'down');
  assert.match(zeroNowZh.deltaTitle, /0 vs 2M/);
  assert.match(zeroNowZh.deltaTitle, /-100%/);
  assert.equal(mods.kpi.formatDelta(0, 2_000_000, enOpts).deltaText, '-100% vs yesterday');

  const flatExactZh = mods.kpi.formatDelta(1_000_000, 1_000_000, zhOpts);
  assert.equal(flatExactZh.deltaPct, 0);
  assert.equal(flatExactZh.deltaText, '0.0% 较昨日');
  assert.equal(flatExactZh.deltaTone, 'flat');
  assert.match(flatExactZh.deltaTitle, /0\.0%/);

  const flatNearEn = mods.kpi.formatDelta(1_000_400, 1_000_000, enOpts);
  assert.equal(flatNearEn.deltaPct, 0);
  assert.equal(flatNearEn.deltaText, '0.0% vs yesterday');
  assert.equal(flatNearEn.deltaTone, 'flat');
  assert.match(flatNearEn.deltaTitle, /0\.0%/);
});

test('overview-spotlight attaches delta-tip title on KPI deltas and keeps total card plain flat', async (t) => {
  const mods = await loadModules(t);
  if (!mods) return;

  const makeEl = (tag) => {
    const el = {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      title: '',
      style: {},
      dataset: {},
      children: [],
      attrs: {},
      setAttribute(k, v) { this.attrs[k] = String(v); },
      append(...items) {
        for (const it of items) {
          if (it && it._isFrag) this.children.push(...it.children);
          else if (it) this.children.push(it);
        }
      },
      replaceChildren(...items) {
        this.children.length = 0;
        this.append(...items);
      },
      addEventListener() {},
      removeEventListener() {},
    };
    return el;
  };
  const findAll = (node, pred, acc = []) => {
    if (!node || typeof node !== 'object') return acc;
    if (pred(node)) acc.push(node);
    for (const c of node.children || []) findAll(c, pred, acc);
    return acc;
  };

  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: (tag) => makeEl(tag),
    createElementNS: (_ns, tag) => makeEl(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
    createDocumentFragment: () => {
      const frag = { _isFrag: true, children: [], append(...items) { this.children.push(...items); } };
      return frag;
    },
  };
  try {
    const pane = makeEl('div');
    const stack = makeEl('div');
    const snap = makeSnapshot({
      today: '2026-12-19',
      todayTokens: 31_900_000,
      weekTokens: 500_000,
      monthTokens: 0,
      totalTokens: 31_900_000,
      days: [makeDay('2026-12-18', 1_960_093, 5), makeDay('2026-12-19', 31_900_000, 42)],
    });
    const dayIndex = new mods.agg.UsageDayIndex();
    dayIndex.rebuild(snap);
    const state = {
      value: snap,
      overviewFocus: 'today',
      lastReturnedFocus: null,
      customModelPrices: {},
    };
    const ctx = {
      $: (id) => (id === 'spotlight-pane' ? pane : id === 'switcher-stack' ? stack : null),
      w: wZh,
      zh: () => true,
      full: (n) => Number(n || 0).toLocaleString('zh-CN'),
      compactNum: (n) => String(n || 0),
      formatMoney: (u) => `$${Number(u || 0).toFixed(2)}`,
      state,
    };
    const rangeAgg = {
      total: 31_900_000,
      uncached: 15_000_000,
      cacheRead: 10_000_000,
      cacheWrite: 0,
      output: 6_900_000,
      requests: 42,
      costUsd: 10,
      withoutCacheUsd: 15,
      cacheSavingsUsd: 5,
      hasPriced: true,
      activeDays: 2,
      byBase: new Map(),
      peakDay: null,
      peakTokenDay: null,
    };

    const ctrl = mods.spotlight.createOverviewSpotlightController(ctx, dayIndex);
    ctrl.render(rangeAgg, '近 30 天');

    // Today spotlight delta has delta-up + delta-tip + exact title
    const todayDeltaSpan = findAll(pane, (n) => n.textContent === '16.3× 较昨日')[0];
    assert.ok(todayDeltaSpan, 'Today spotlight renders 16.3× 较昨日');
    assert.ok(todayDeltaSpan.className.includes('delta-up'));
    assert.ok(todayDeltaSpan.className.includes('delta-tip'));
    assert.match(todayDeltaSpan.title, /2026-12-18/);
    assert.match(todayDeltaSpan.title, /\+1,527%/);

    // Switcher week row shows zero-baseline hint with muted delta-flat + delta-tip + title
    const weekDeltaSpan = findAll(stack, (n) => n.textContent === '上周同期无用量')[0];
    assert.ok(weekDeltaSpan, 'Week switcher row renders 上周同期无用量');
    assert.ok(weekDeltaSpan.className.includes('delta-flat'));
    assert.ok(weekDeltaSpan.className.includes('delta-tip'));
    assert.match(weekDeltaSpan.title, /前期无用量/);

    // Switch focus to total card: non-delta request count stays delta-flat without delta-tip or title
    state.overviewFocus = 'total';
    ctrl.render(rangeAgg, '近 30 天');
    const totalReqSpan = findAll(pane, (n) => typeof n.textContent === 'string' && n.textContent.includes('次请求') && n.className.includes('delta-flat'))[0];
    assert.ok(totalReqSpan, 'Total card renders plain flat request count');
    assert.equal(totalReqSpan.className.includes('delta-tip'), false);
    assert.equal(totalReqSpan.title, '');

    // Empty account renders zero delta spans in spotlight-sub
    const emptySnap = makeSnapshot({
      today: '2026-12-19',
      todayTokens: 0,
      weekTokens: 0,
      monthTokens: 0,
      totalTokens: 0,
      days: [],
    });
    dayIndex.rebuild(emptySnap);
    state.value = emptySnap;
    state.overviewFocus = 'today';
    ctrl.render({ ...rangeAgg, total: 0, requests: 0, costUsd: 0 }, '近 30 天');
    const emptyDeltaSpans = findAll(pane, (n) => typeof n.className === 'string' && n.className.includes('delta-'));
    assert.equal(emptyDeltaSpans.length, 0, 'Empty account omits delta spans completely');

    ctrl.dispose();
  } finally {
    globalThis.document = prevDoc;
  }
});
