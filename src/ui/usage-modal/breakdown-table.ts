import { calculateBucketCost, type CostBreakdownResult } from '../../shared/pricing.ts';
import { buildProjectIndexMap, formatProjectDisplayName } from '../shared/privacy.ts';
import {
  modelCostInBucket,
  modelsMapCostInBucket,
  type AggregationQuery,
  type UsageDayIndex,
} from './aggregator.ts';
import { createDomNode } from './dom-shell.ts';
import { formatModelName, variantLabel, type UsagePalette } from './palette.ts';
import type { UsageDomContext } from './types.ts';

interface TableBodyDelegateState {
  onSelectProject?: (projectKey: string) => void;
  onToggleModelGroup: (groupKey: string) => void;
}

const tableBodyDelegates = new WeakMap<HTMLElement, TableBodyDelegateState>();

function ensureTableBodyDelegation(
  tableBody: HTMLElement,
  state: TableBodyDelegateState,
): void {
  const existing = tableBodyDelegates.get(tableBody);
  if (existing) {
    existing.onSelectProject = state.onSelectProject;
    existing.onToggleModelGroup = state.onToggleModelGroup;
    return;
  }
  const delegate: TableBodyDelegateState = { ...state };
  tableBodyDelegates.set(tableBody, delegate);
  const activate = (target: EventTarget | null): boolean => {
    const el = target as Element | null;
    const projRow = el?.closest<HTMLElement>('tr.project-row[data-project-key]');
    if (projRow?.dataset.projectKey) {
      delegate.onSelectProject?.(projRow.dataset.projectKey);
      return true;
    }
    const groupRow = el?.closest<HTMLElement>('tr.model-group-row[data-model-group]');
    if (groupRow?.dataset.modelGroup) {
      delegate.onToggleModelGroup(groupRow.dataset.modelGroup);
      return true;
    }
    return false;
  };
  tableBody.addEventListener('click', (event) => {
    activate(event.target);
  });
  tableBody.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    if (activate(event.target)) event.preventDefault();
  });
}

export function renderChartSummaryAndTable(
  ctx: UsageDomContext,
  dayIndex: UsageDayIndex,
  palette: UsagePalette,
  chartSummary: HTMLElement,
  getQuery: () => AggregationQuery,
  onSelectProject?: (projectKey: string) => void,
): void {
  const { $, view, state, options, w, full, compactNum, formatMoney } = ctx;
  if (!state.value || !state.currentBuckets.length) return;

  const makeColHeader = (label: string): HTMLTableCellElement => {
    const th = createDomNode('th', '', label);
    th.scope = 'col';
    return th;
  };

  const resetBtn = $('reset-drilldown');
  if (resetBtn) {
    resetBtn.hidden = !state.selectedBar;
    resetBtn.textContent = w('显示全部时段', 'Show all');
  }

  const query = getQuery();
  const activeTotals = state.selectedBar
    ? dayIndex.totals(state.selectedBar.from, state.selectedBar.to, query, true)
    : dayIndex.totals(state.currentBuckets[0].from, state.currentBuckets.at(-1)!.to, query, true);
  const rangeLabelStr = state.selectedBar
    ? state.selectedBar.from === state.selectedBar.to
      ? state.selectedBar.from
      : `${state.selectedBar.from} – ${state.selectedBar.to}`
    : '';

  const makeCostCell = (res: CostBreakdownResult, totalTokens: number): HTMLTableCellElement => {
    if (!res.complete && res.costUsd === 0 && totalTokens > 0) {
      const td = createDomNode('td', 'cost-cell muted', formatMoney(0, { unpriced: true }));
      td.title = w(
        '未配置该模型单价，可在右上角「⚙」设置 → API 单价中添加',
        'Unpriced model — add a rate in ⚙ Settings → API pricing',
      );
      return td;
    }
    const td = createDomNode('td', 'cost-cell', formatMoney(res.costUsd));
    if (!res.complete && res.unpricedModels.length > 0) {
      td.title = w(
        `已排除未定价模型：${res.unpricedModels.join(', ')}`,
        `Excludes unpriced models: ${res.unpricedModels.join(', ')}`,
      );
    }
    return td;
  };

  const makeShareCell = (ratio: number, color: string): HTMLTableCellElement => {
    const pct = Math.max(0, Math.min(100, Number.isFinite(ratio) ? ratio * 100 : 0));
    const td = createDomNode('td', 'share-cell');
    const wrap = createDomNode('span', 'tbl-share-wrap');
    const bar = createDomNode('span', 'tbl-share-bar');
    bar.setAttribute('aria-hidden', 'true');
    const fill = createDomNode('span', 'tbl-share-fill');
    fill.style.width = `${pct > 0 ? Math.max(2, Math.round(pct * 10) / 10) : 0}%`;
    fill.style.setProperty('--model-color', color);
    bar.append(fill);
    wrap.append(bar, createDomNode('span', 'tbl-share-pct', `${pct.toFixed(1)}%`));
    td.append(wrap);
    return td;
  };

  const summaryNodes: Node[] = [
    createDomNode('strong', '', `${compactNum(activeTotals.total)} Token`),
    document.createTextNode(
      ` · ${w(`${full(activeTotals.requests)} 次请求`, `${full(activeTotals.requests)} requests`)}`,
    ),
  ];

  let summaryTotalCostUsd = 0;
  let summaryHasUnpriced = false;
  let summaryHasPriced = false;
  const accumulateSummaryCost = (res: CostBreakdownResult, tokens: number): void => {
    summaryTotalCostUsd += res.costUsd;
    if (!res.complete) summaryHasUnpriced = true;
    if (res.costUsd > 0 || (tokens > 0 && res.complete)) summaryHasPriced = true;
  };

  const projectRowsWithCost =
    state.dimension === 'project'
      ? Object.entries(activeTotals.projects || {}).map(([pKey, r]) => {
          const cost = modelsMapCostInBucket(activeTotals.projectModels?.[pKey], r.total, state.customModelPrices);
          accumulateSummaryCost(cost, r.total);
          return { pKey, r, cost };
        })
      : [];
  const userRowsWithCost =
    state.dimension === 'user'
      ? Object.entries(activeTotals.users || {}).map(([u, r]) => {
          const cost = modelsMapCostInBucket(activeTotals.userModels?.[u], r.total, state.customModelPrices);
          accumulateSummaryCost(cost, r.total);
          return { u, r, cost };
        })
      : [];
  const modelRowsWithCost =
    state.dimension === 'model'
      ? Object.entries(activeTotals.models).map(([modelKey, r]) => {
          const cost = modelCostInBucket(
            activeTotals,
            modelKey,
            state.customModelPrices,
            state.modelViewMode === 'simple',
          );
          accumulateSummaryCost(cost, r.total);
          return { modelKey, r, cost };
        })
      : [];
  const showSummaryCost = state.dimension !== 'project' || !(state.projectLoading && !state.projectOverview);
  if (showSummaryCost) {
    const allUnpriced = activeTotals.total > 0 && summaryTotalCostUsd === 0 && summaryHasUnpriced && !summaryHasPriced;
    const costText = allUnpriced ? formatMoney(0, { unpriced: true }) : formatMoney(summaryTotalCostUsd, { approx: true });
    summaryNodes.push(document.createTextNode(' · '), createDomNode('strong', 'chart-summary-cost', costText));
  }
  if (rangeLabelStr) {
    summaryNodes.push(document.createTextNode(` · ${rangeLabelStr}`));
  }
  chartSummary.replaceChildren(...summaryNodes);

  const focusedGroup =
    (view.activeElement as Element | null)?.closest?.<HTMLElement>('tr.model-group-row')?.dataset.modelGroup || null;
  const bodyFrag = document.createDocumentFragment();
  const tableHead = $('table-head');
  const tableBody = $('table-body');
  if (!tableHead || !tableBody) return;
  ensureTableBodyDelegation(tableBody, {
    onSelectProject,
    onToggleModelGroup: (groupKey) => {
      if (state.expandedModelGroups.has(groupKey)) state.expandedModelGroups.delete(groupKey);
      else state.expandedModelGroups.add(groupKey);
      renderChartSummaryAndTable(ctx, dayIndex, palette, chartSummary, getQuery, onSelectProject);
    },
  });

  if (state.dimension === 'project') {
    tableHead.replaceChildren(
      ...[
        w('项目', 'Project'),
        w('总 Token', 'Total tokens'),
        w('估算成本', 'Est. cost'),
        w('占比', 'Share'),
        w('会话数', 'Sessions'),
        w('请求次数', 'Requests'),
        w('来源 / 详情', 'Type / Detail'),
      ].map(makeColHeader),
    );
    if (state.projectLoading && !state.projectOverview) {
      const tr = createDomNode('tr');
      const td = createDomNode('td', 'muted', w('正在统计项目用量…', 'Loading project statistics…'));
      td.colSpan = 7;
      td.style.textAlign = 'center';
      tr.append(td);
      bodyFrag.append(tr);
    } else if (state.projectError) {
      const tr = createDomNode('tr');
      const td = createDomNode('td', 'muted', state.projectError);
      td.colSpan = 7;
      td.style.textAlign = 'center';
      tr.append(td);
      bodyFrag.append(tr);
    } else {
      const metaByKey = new Map((state.projectOverview?.projects || []).map((p) => [p.projectKey, p]));
      const projectIndexMap = state.hideAccountInfo
        ? buildProjectIndexMap(state.projectOverview?.projects, state.value?.manualEntries)
        : new Map<string, number>();
      const activeFrom = state.selectedBar?.from || state.currentBuckets[0]?.from || '';
      const activeTo = state.selectedBar?.to || state.currentBuckets.at(-1)?.to || '';
      const overviewMatchesActiveRange = Boolean(
        !state.selectedBar ||
          (state.projectOverview && state.projectOverview.from === activeFrom && state.projectOverview.to === activeTo),
      );
      const rows = [...projectRowsWithCost].sort((a, b) =>
        state.chartMetric === 'cost'
          ? b.cost.costUsd - a.cost.costUsd || b.r.total - a.r.total
          : b.r.total - a.r.total,
      );
      const useCostShare = state.chartMetric === 'cost' && summaryTotalCostUsd > 0;
      const kindLabel = (kind: string | undefined): string =>
        kind === 'conversations'
          ? w('独立会话', 'conversations')
          : kind === 'cli'
            ? 'cli'
            : kind === 'remote'
              ? w('远程项目', 'Remote')
              : w('工作区', 'Workspace');
      for (const { pKey, r, cost } of rows) {
        const meta = metaByKey.get(pKey);
        const row = createDomNode(
          'tr',
          `project-row${state.selectedProjectKey === pKey ? ' is-selected' : ''}`,
        );
        row.tabIndex = 0;
        row.setAttribute('role', 'button');
        row.setAttribute('aria-pressed', String(state.selectedProjectKey === pKey));
        row.dataset.projectKey = pKey;
        const label = createDomNode('td');
        const projColor = palette.projectColor(pKey);
        const dot = createDomNode('span', 'dot');
        dot.style.setProperty('--model-color', projColor);
        const projDisplayName = formatProjectDisplayName({
          projectKey: pKey,
          name: meta?.name,
          kind: meta?.kind,
          hideAccountInfo: state.hideAccountInfo,
          projectIndexMap,
          lang: options.language.language,
        });
        label.append(dot, document.createTextNode(projDisplayName));
        const shareRatio = useCostShare
          ? cost.costUsd / summaryTotalCostUsd
          : activeTotals.total
            ? r.total / activeTotals.total
            : 0;
        const actionTd = createDomNode('td');
        actionTd.append(
          createDomNode('span', 'project-kind-badge', kindLabel(meta?.kind)),
          document.createTextNode(' '),
          createDomNode(
            'span',
            'project-open-cue',
            state.selectedProjectKey === pKey ? w('已选中', 'Selected') : w('查看详情 ▸', 'Inspect ▸'),
          ),
        );
        const detailMatchesActiveRange = Boolean(
          state.projectDetail &&
            state.projectDetail.projectKey === pKey &&
            state.projectDetail.from === activeFrom &&
            state.projectDetail.to === activeTo,
        );
        const convTd = createDomNode(
          'td',
          overviewMatchesActiveRange || detailMatchesActiveRange ? '' : 'muted',
          overviewMatchesActiveRange
            ? full(meta?.conversationCount ?? 0)
            : detailMatchesActiveRange
              ? full(state.projectDetail!.conversations.length)
              : '—',
        );
        if (!overviewMatchesActiveRange && !detailMatchesActiveRange) {
          convTd.title = w(
            '下钻时段需点击查看详情以统计该时段精确会话数',
            'Inspect project to load exact session count for this drill-down range',
          );
        }
        row.append(
          label,
          createDomNode('td', '', full(r.total)),
          makeCostCell(cost, r.total),
          makeShareCell(shareRatio, projColor),
          convTd,
          createDomNode('td', '', full(r.requests)),
          actionTd,
        );
        bodyFrag.append(row);
      }
    }
  } else if (state.dimension === 'user') {
    tableHead.replaceChildren(
      ...[
        w('用户 / 账号', 'User / Account'),
        w('总 Token', 'Total tokens'),
        w('估算成本', 'Est. cost'),
        w('占比', 'Share'),
        w('未缓存输入', 'Uncached input'),
        w('缓存读取', 'Cache read'),
        w('输出', 'Output'),
        w('请求次数', 'Requests'),
      ].map(makeColHeader),
    );
    const userRows = [...userRowsWithCost].sort((a, b) =>
      state.chartMetric === 'cost'
        ? b.cost.costUsd - a.cost.costUsd || b.r.total - a.r.total
        : b.r.total - a.r.total,
    );
    const useCostShare = state.chartMetric === 'cost' && summaryTotalCostUsd > 0;
    for (const { u, r, cost } of userRows) {
      const row = createDomNode('tr');
      const label = createDomNode('td');
      const userColor = palette.userColor(u);
      const dot = createDomNode('span', 'dot');
      dot.style.setProperty('--model-color', userColor);
      if (u === 'legacy') dot.classList.add('legacy');
      label.append(dot, document.createTextNode(palette.userDisplayName(u, state.value, w, state.hideAccountInfo)));
      const shareRatio = useCostShare
        ? cost.costUsd / summaryTotalCostUsd
        : activeTotals.total
          ? r.total / activeTotals.total
          : 0;
      row.append(
        label,
        createDomNode('td', '', full(r.total)),
        makeCostCell(cost, r.total),
        makeShareCell(shareRatio, userColor),
        createDomNode('td', '', full(r.uncached)),
        createDomNode('td', '', full(r.cacheRead)),
        createDomNode('td', '', full(r.output)),
        createDomNode('td', '', full(r.requests)),
      );
      bodyFrag.append(row);
    }
  } else if (state.modelViewMode === 'detailed') {
    tableHead.replaceChildren(
      ...[
        w('模型', 'Model'),
        w('占比', 'Share'),
        w('总 Token', 'Total tokens'),
        w('估算成本', 'Est. cost'),
        w('未缓存输入', 'Uncached input'),
        w('缓存读取', 'Cache read'),
        w('缓存写入', 'Cache write'),
        w('输出', 'Output'),
      ].map(makeColHeader),
    );
    const detailedRows = [...modelRowsWithCost].sort((a, b) =>
      state.chartMetric === 'cost'
        ? b.cost.costUsd - a.cost.costUsd || b.r.total - a.r.total
        : b.r.total - a.r.total,
    );
    const useCostShare = state.chartMetric === 'cost' && summaryTotalCostUsd > 0;
    for (const { modelKey: model, r, cost } of detailedRows) {
      const row = createDomNode('tr');
      const label = createDomNode('td');
      const color = palette.modelColor(model, state.modelViewMode);
      const dot = createDomNode('span', 'dot');
      dot.style.setProperty('--model-color', color);
      label.append(dot, document.createTextNode(formatModelName(model)));
      const shareRatio = useCostShare
        ? cost.costUsd / summaryTotalCostUsd
        : activeTotals.total
          ? r.total / activeTotals.total
          : 0;
      row.append(
        label,
        makeShareCell(shareRatio, color),
        createDomNode('td', '', full(r.total)),
        makeCostCell(cost, r.total),
        ...[r.uncached, r.cacheRead, r.cacheWrite, r.output].map((n) => createDomNode('td', '', full(n))),
      );
      bodyFrag.append(row);
    }
  } else {
    tableHead.replaceChildren(
      ...[
        w('模型', 'Model'),
        w('占比', 'Share'),
        w('总 Token', 'Total tokens'),
        w('估算成本', 'Est. cost'),
        w('未缓存输入', 'Uncached input'),
        w('缓存读取', 'Cache read'),
        w('缓存写入', 'Cache write'),
        w('输出', 'Output'),
      ].map(makeColHeader),
    );
    const groupRows = [...modelRowsWithCost].sort((a, b) =>
      state.chartMetric === 'cost'
        ? b.cost.costUsd - a.cost.costUsd || b.r.total - a.r.total
        : b.r.total - a.r.total,
    );
    const useCostShare = state.chartMetric === 'cost' && summaryTotalCostUsd > 0;
    for (const { modelKey: groupKey, r, cost } of groupRows) {
      const variants = Object.entries(activeTotals.modelVariants?.[groupKey] || {})
        .map(([rawModel, vr]) => ({
          rawModel,
          vr,
          cost: calculateBucketCost(rawModel, vr, state.customModelPrices),
        }))
        .sort((a, b) =>
          state.chartMetric === 'cost'
            ? b.cost.costUsd - a.cost.costUsd || b.vr.total - a.vr.total || a.rawModel.localeCompare(b.rawModel)
            : b.vr.total - a.vr.total || a.rawModel.localeCompare(b.rawModel),
        );
      const isExpanded = state.expandedModelGroups.has(groupKey);
      const row = createDomNode('tr', 'model-group-row');
      row.tabIndex = 0;
      row.setAttribute('role', 'button');
      row.setAttribute('aria-expanded', String(isExpanded));
      row.dataset.modelGroup = groupKey;
      const label = createDomNode('td');
      const groupColor = palette.modelColor(groupKey, state.modelViewMode);
      const dot = createDomNode('span', 'dot');
      dot.style.setProperty('--model-color', groupColor);
      const countText = w(
        `${variants.length} 个后缀`,
        `${variants.length} ${variants.length === 1 ? 'variant' : 'variants'}`,
      );
      const chevron = createDomNode('span', 'model-group-chevron', isExpanded ? '▾' : '▸');
      chevron.setAttribute('aria-hidden', 'true');
      label.append(
        dot,
        createDomNode('span', 'model-group-name', groupKey),
        createDomNode('span', 'model-variant-count', countText),
        chevron,
      );
      const groupShareRatio = useCostShare
        ? cost.costUsd / summaryTotalCostUsd
        : activeTotals.total
          ? r.total / activeTotals.total
          : 0;
      row.append(
        label,
        makeShareCell(groupShareRatio, groupColor),
        createDomNode('td', '', full(r.total)),
        makeCostCell(cost, r.total),
        ...[r.uncached, r.cacheRead, r.cacheWrite, r.output].map((n) => createDomNode('td', '', full(n))),
      );
      bodyFrag.append(row);

      if (isExpanded) {
        for (const { rawModel, vr, cost: vCost } of variants) {
          const vRow = createDomNode('tr', 'model-variant-row');
          const vLabel = createDomNode('td');
          const branch = createDomNode('span', 'variant-branch', '└');
          branch.setAttribute('aria-hidden', 'true');
          const withinGroupShare = r.total ? `${((vr.total / r.total) * 100).toFixed(1)}%` : '0%';
          vLabel.append(
            branch,
            createDomNode('span', 'variant-name', variantLabel(rawModel, groupKey)),
            createDomNode('span', 'variant-share', withinGroupShare),
          );
          const vShareRatio = useCostShare
            ? vCost.costUsd / summaryTotalCostUsd
            : activeTotals.total
              ? vr.total / activeTotals.total
              : 0;
          vRow.append(
            vLabel,
            makeShareCell(vShareRatio, groupColor),
            createDomNode('td', '', full(vr.total)),
            makeCostCell(vCost, vr.total),
            ...[vr.uncached, vr.cacheRead, vr.cacheWrite, vr.output].map((n) => createDomNode('td', '', full(n))),
          );
          bodyFrag.append(vRow);
        }
      }
    }
  }

  tableBody.replaceChildren(bodyFrag);
  if (focusedGroup) {
    for (const tr of tableBody.querySelectorAll<HTMLElement>('tr.model-group-row')) {
      if (tr.dataset.modelGroup === focusedGroup) {
        tr.focus({ preventScroll: true });
        break;
      }
    }
  }
}
