import { sortAccounts } from '../../shared/account-order.ts';
import { partitionModelSlices } from '../shared/model-donut.ts';
import {
  buildProjectIndexMap,
  buildUsageAccountIndexMap,
  formatProjectDisplayName,
  formatSessionPlaceholder,
  sortProjectsForDisplay,
} from '../shared/privacy.ts';
import { createDomNode, resolveUsageBridge } from './dom-shell.ts';
import type { UsagePalette } from './palette.ts';
import { createPopoverListbox, type PopoverListboxHandle } from './picker.ts';
import { buildProjectBarsPanel, buildSubagentListNode, type ReassignAccountOption } from './project-detail/bars.ts';
import {
  applyProjectDonutHighlight,
  buildProjectDonutPanel,
  clearProjectDonutState,
  createProjectDonutState,
} from './project-detail/donut.ts';
import {
  DONUT_PALETTE,
  INITIAL_VISIBLE_MAIN,
  buildMergedGroups,
  type MergedSessionGroup,
  type SubagentTipEntry,
} from './project-detail/groups.ts';
import type { TooltipController } from './tooltip.ts';
import type { UsageDomContext } from './types.ts';

export interface ProjectDetailController {
  render(): void;
  syncPicker(): void;
  closePicker(restore?: boolean): void;
  isPickerOpen(): boolean;
  positionPicker(): void;
  dispose(): void;
}

export function createProjectDetailController(
  ctx: UsageDomContext,
  _palette: UsagePalette,
  tooltip: TooltipController,
  onSelectProject: (projectKey: string) => void,
): ProjectDetailController {
  const { $, w, full, compactNum, state, dialog, view, options } = ctx;
  const host = $('project-detail-section');
  let picker: PopoverListboxHandle | null = null;
  let lastRenderSig = '';
  let lastDetailIdentity = '';
  let expandAllSubagents = false;
  let showAllMain = false;
  let reassignOpenId: string | null = null;
  let reassignBusy = false;
  const expandedMainIds = new Set<string>();
  let renderedGroups: MergedSessionGroup[] = [];
  let renderedTotalSubagents = 0;
  let renderedShownGroups: MergedSessionGroup[] = [];
  const groupById = new Map<string, MergedSessionGroup>();
  const displayTitleByGroupId = new Map<string, string>();
  const groupColorById = new Map<string, string>();
  const groupWrapById = new Map<string, HTMLElement>();
  const subagentTipByKey = new Map<string, SubagentTipEntry>();
  const donutState = createProjectDonutState();
  let hoveredInteractiveEl: Element | null = null;
  let activeDetailBody: HTMLElement | null = null;

  const clearCachedNodes = (): void => {
    groupById.clear();
    displayTitleByGroupId.clear();
    groupColorById.clear();
    groupWrapById.clear();
    subagentTipByKey.clear();
    clearProjectDonutState(donutState);
    hoveredInteractiveEl = null;
  };

  if (host) {
    options.setMarkup(
      host,
      '<div class="project-detail-head"><div class="project-detail-title-group"><h2 id="project-detail-title" class="section-title"></h2><div class="picker" id="project-detail-picker"><button id="project-detail-trigger" type="button" class="mini-pill-btn picker-trigger" aria-haspopup="listbox" aria-controls="project-detail-menu" aria-expanded="false"><span id="project-detail-label"></span><svg class="picker-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg></button><div id="project-detail-menu" class="picker-menu" role="listbox" popover="manual"></div></div></div><div id="project-detail-summary" class="muted"></div></div><div id="project-detail-body" class="project-detail-body"></div>',
    );
    const trigger = $<HTMLButtonElement>('project-detail-trigger');
    const menu = $('project-detail-menu');
    const labelEl = $('project-detail-label');
    if (trigger && menu && labelEl) {
      picker = createPopoverListbox({
        trigger,
        menu,
        labelEl,
        dialog,
        view,
        setMarkup: options.setMarkup,
        getSelected: () => state.selectedProjectKey || '',
        placeholder: () => w('选择项目…', 'Select project…'),
        onSelect: (projectKey) => onSelectProject(projectKey),
      });
    }
  }

  const syncPicker = (): void => {
    if (!picker) return;
    const projects = state.projectOverview?.projects || [];
    const orderedProjects = sortProjectsForDisplay(projects);
    const projectIndexMap = state.hideAccountInfo
      ? buildProjectIndexMap(projects, state.value?.manualEntries)
      : new Map<string, number>();
    picker.setOptions(
      orderedProjects.map((p) => ({
        value: p.projectKey,
        label: formatProjectDisplayName({
          projectKey: p.projectKey,
          name: p.name,
          kind: p.kind,
          hideAccountInfo: state.hideAccountInfo,
          projectIndexMap,
          lang: options.language.language,
        }),
        hint: compactNum(p.total),
      })),
      w('选择项目', 'Select project'),
    );
  };

  const applyHighlight = (convId: string | null): void => {
    const prevId = state.activeConvId;
    state.activeConvId = convId;
    if (!host) return;
    applyProjectDonutHighlight(
      donutState,
      prevId,
      convId,
      compactNum(state.projectDetail?.totalTokens ?? 0),
      w('项目总用量', 'Project total'),
    );
  };

  const showTip = (target: Element | null, title: string, stats: SubagentTipEntry['stats']): void => {
    if (!target) return;
    tooltip.showNodes(target, [
      createDomNode('div', 'tip-title', title),
      createDomNode('strong', '', `${full(stats.total)} Token`),
      createDomNode('div', 'muted', `${(stats.share * 100).toFixed(1)}% · ${stats.requests} ${w('次请求', 'requests')}`),
      createDomNode(
        'div',
        'tip-sub',
        `${w('输入', 'Uncached')}: ${compactNum(stats.uncached)} · ${w('缓存读', 'Cache read')}: ${compactNum(stats.cacheRead)} · ${w('输出', 'Output')}: ${compactNum(stats.output)}`,
      ),
    ]);
  };

  const syncGroupExpansion = (group: MergedSessionGroup, isExpanded: boolean): void => {
    const wrap = groupWrapById.get(group.id);
    if (!wrap) return;
    const row = wrap.querySelector<HTMLElement>('.proj-bar-row');
    if (row) row.setAttribute('aria-expanded', String(isExpanded));
    const caret = wrap.querySelector<HTMLElement>('.proj-bar-caret');
    if (caret) caret.textContent = isExpanded ? '▾' : '▸';
    const existingList = wrap.querySelector<HTMLElement>('.proj-subagent-list');
    if (isExpanded) {
      if (!existingList) {
        const color = groupColorById.get(group.id) || 'var(--pulse-accent-5, #64748b)';
        wrap.append(
          buildSubagentListNode(group, color, state.projectDetail?.totalTokens ?? 0, w, compactNum, subagentTipByKey, {
            hideAccountInfo: state.hideAccountInfo,
            lang: options.language.language,
            groupDisplayTitle: displayTitleByGroupId.get(group.id) || group.title,
          }),
        );
      }
    } else if (existingList) {
      existingList.remove();
    }
  };

  const syncExpandAllButton = (): void => {
    const subBtn = $<HTMLButtonElement>('proj-toggle-subagents');
    if (!subBtn) return;
    subBtn.textContent = expandAllSubagents
      ? w('收起子代理', 'Collapse subagents')
      : w(`展开子代理 (${renderedTotalSubagents})`, `Expand subagents (${renderedTotalSubagents})`);
    subBtn.setAttribute('aria-pressed', String(expandAllSubagents));
  };

  const toggleMainRow = (groupId: string): void => {
    const group = groupById.get(groupId);
    if (!group || !group.subagents.length) return;
    if (expandAllSubagents) {
      expandAllSubagents = false;
      for (const g of renderedGroups) {
        if (g.subagents.length > 0 && g.id !== groupId) expandedMainIds.add(g.id);
      }
      syncGroupExpansion(group, false);
      syncExpandAllButton();
      return;
    }
    const nextExpanded = !expandedMainIds.has(groupId);
    if (nextExpanded) expandedMainIds.add(groupId);
    else expandedMainIds.delete(groupId);
    syncGroupExpansion(group, nextExpanded);
  };

  const renderLoaded = (body: HTMLElement): void => {
    const detail = state.projectDetail;
    if (!detail) return;
    activeDetailBody = body;
    const prevScroll = body.querySelector<HTMLElement>('.proj-bars')?.scrollTop ?? 0;
    const prevDonutScroll = body.querySelector<HTMLElement>('.proj-donut-list')?.scrollTop ?? 0;
    clearCachedNodes();

    if (!renderedGroups.length) {
      body.replaceChildren(
        createDomNode(
          'div',
          'project-detail-empty',
          w('该项目在此时间范围内暂无会话用量记录。', 'No conversation token usage recorded for this project in range.'),
        ),
      );
      return;
    }

    const totalSubagents = renderedGroups.reduce((s, g) => s + g.subagents.length, 0);
    renderedTotalSubagents = totalSubagents;
    const lang = options.language.language;
    for (let i = 0; i < renderedGroups.length; i++) {
      const g = renderedGroups[i];
      displayTitleByGroupId.set(g.id, state.hideAccountInfo ? formatSessionPlaceholder(i + 1, lang) : g.title);
    }
    const donutHeadCount = showAllMain ? renderedGroups.length : 6;
    const slices = partitionModelSlices(
      renderedGroups.map((g) => ({
        id: g.id,
        name: displayTitleByGroupId.get(g.id) || g.title,
        role: 'model',
        requests: g.requests,
        inputTokens: g.uncached + g.cacheRead + g.cacheWrite,
        uncachedTokens: g.uncached,
        cachedTokens: g.cacheRead,
        cacheWriteTokens: g.cacheWrite,
        outputTokens: g.output,
        thinkingTokens: 0,
        totalTokens: g.total,
      })),
      {
        metric: 'total',
        maxVisible: showAllMain ? renderedGroups.length : 7,
        headCount: donutHeadCount,
        otherLabel: w('其他会话', 'Other sessions'),
        otherColor: 'var(--pulse-accent-5, #64748b)',
        palette: [...DONUT_PALETTE],
      },
    );
    const colorById = new Map<string, string>();
    for (const s of slices) {
      colorById.set(s.id, s.color);
      donutState.sliceById.set(s.id, s);
    }

    const shown = showAllMain ? renderedGroups : renderedGroups.slice(0, INITIAL_VISIBLE_MAIN);
    renderedShownGroups = shown;
    const bridge = resolveUsageBridge(options);
    const realAccounts = sortAccounts(
      (state.value?.accounts || []).filter(
        (a): a is ReassignAccountOption => Boolean(a && typeof a === 'object' && typeof a.id === 'string' && a.id !== 'all'),
      ),
    );
    const canReassign = Boolean(bridge?.reassignConversation && realAccounts.length >= 2);
    const registerConvRow = (id: string, el: HTMLElement): void => {
      let list = donutState.convRowsById.get(id);
      if (!list) {
        list = [];
        donutState.convRowsById.set(id, list);
      }
      list.push(el);
    };

    const accountIndexMap = state.hideAccountInfo ? buildUsageAccountIndexMap(state.value) : new Map<string, number>();
    const barPanel = buildProjectBarsPanel({
      w,
      compactNum,
      renderedGroups,
      shown,
      totalSubagents,
      detailTotalTokens: detail.totalTokens,
      expandAllSubagents,
      showAllMain,
      expandedMainIds,
      colorById,
      canReassign,
      realAccounts,
      currentViewScope: state.value?.viewScope || '',
      reassignOpenId,
      reassignBusy,
      hideAccountInfo: state.hideAccountInfo,
      lang,
      displayTitleByGroupId,
      accountIndexMap,
      groupById,
      groupColorById,
      groupWrapById,
      subagentTipByKey,
      registerConvRow,
      onCancelReassign: () => {
        reassignOpenId = null;
        renderLoaded(body);
      },
      onConfirmReassign: (group, targetScope) => {
        if (reassignBusy || !bridge?.reassignConversation) return;
        reassignBusy = true;
        renderLoaded(body);
        const allIds = [group.id, ...group.subagents.map((s) => s.id)];
        void bridge
          .reassignConversation({ conversationIds: allIds, targetScope })
          .then(async () => {
            reassignOpenId = null;
            await options.onRefresh();
            if (state.selectedProjectKey) onSelectProject(state.selectedProjectKey);
          })
          .finally(() => {
            reassignBusy = false;
            renderLoaded(body);
          });
      },
    });
    const donutPanel = buildProjectDonutPanel(
      slices,
      detail.totalTokens,
      showAllMain,
      w,
      compactNum,
      donutState,
      registerConvRow,
    );
    const donutBox = donutPanel.querySelector<HTMLElement>('.proj-donut-box');
    if (donutBox) {
      donutBox.style.width = '156px';
      donutBox.style.height = '156px';
    }

    const grid = createDomNode('div', 'proj-detail-grid');
    grid.append(barPanel, donutPanel);
    body.replaceChildren(grid);
    if (prevScroll > 0) {
      const newBars = body.querySelector<HTMLElement>('.proj-bars');
      if (newBars) newBars.scrollTop = prevScroll;
    }
    if (prevDonutScroll > 0) {
      const newList = body.querySelector<HTMLElement>('.proj-donut-list');
      if (newList) newList.scrollTop = prevDonutScroll;
    }
    state.activeConvId = null;
  };

  // Container-level delegation on #project-detail-body
  const bodyContainer = $('project-detail-body');
  const INTERACTIVE_SELECTOR =
    '.proj-bar-row[data-conv-id], .proj-subagent-row[data-sub-tip-key], .proj-donut-seg[data-model-id], .proj-donut-item[data-conv-id]';

  const activateInteractive = (el: Element): void => {
    if (el.classList.contains('proj-bar-row')) {
      const group = groupById.get((el as HTMLElement).dataset.convId || '');
      if (group) {
        applyHighlight(group.id);
        showTip(el, displayTitleByGroupId.get(group.id) || group.title, group);
      }
    } else if (el.classList.contains('proj-subagent-row')) {
      const tip = subagentTipByKey.get((el as HTMLElement).dataset.subTipKey || '');
      if (tip) showTip(el, tip.title, tip.stats);
    } else if (el.classList.contains('proj-donut-seg')) {
      const id = (el as SVGElement).dataset.modelId || '';
      if (id) applyHighlight(id);
    } else if (el.classList.contains('proj-donut-item')) {
      const id = (el as HTMLElement).dataset.convId || '';
      if (id) applyHighlight(id);
    }
  };

  const clearInteractive = (): void => {
    hoveredInteractiveEl = null;
    applyHighlight(null);
    tooltip.hide();
  };

  const onBodyPointerOver = (event: PointerEvent): void => {
    const el = (event.target as Element | null)?.closest?.(INTERACTIVE_SELECTOR) ?? null;
    if (!el || el === hoveredInteractiveEl) return;
    hoveredInteractiveEl = el;
    activateInteractive(el);
  };
  const onBodyPointerOut = (event: PointerEvent): void => {
    if (!hoveredInteractiveEl) return;
    const related = event.relatedTarget as Node | null;
    if (related && hoveredInteractiveEl.contains(related)) return;
    clearInteractive();
  };
  const onBodyPointerLeave = (): void => {
    if (hoveredInteractiveEl || state.activeConvId) clearInteractive();
  };
  const onBodyFocusIn = (event: FocusEvent): void => {
    const el = (event.target as Element | null)?.closest?.('.proj-bar-row[data-conv-id], .proj-donut-seg[data-model-id]') ?? null;
    if (el) activateInteractive(el);
  };
  const onBodyFocusOut = (event: FocusEvent): void => {
    const related = event.relatedTarget as Element | null;
    if (related?.closest?.('.proj-bar-row[data-conv-id], .proj-donut-seg[data-model-id]')) return;
    applyHighlight(null);
    tooltip.hide();
  };
  const onBodyClick = (event: MouseEvent): void => {
    const target = event.target as Element | null;
    if (!target) return;
    if (target.closest<HTMLButtonElement>('#proj-toggle-subagents')) {
      expandAllSubagents = !expandAllSubagents;
      expandedMainIds.clear();
      for (const g of renderedShownGroups) {
        if (g.subagents.length > 0) syncGroupExpansion(g, expandAllSubagents);
      }
      syncExpandAllButton();
      return;
    }
    if (target.closest<HTMLButtonElement>('#proj-toggle-all') && activeDetailBody) {
      showAllMain = !showAllMain;
      renderLoaded(activeDetailBody);
      return;
    }
    const moveBtn = target.closest<HTMLButtonElement>('.proj-reassign-btn[data-move-conv-id]');
    if (moveBtn && activeDetailBody) {
      event.stopPropagation();
      const id = moveBtn.dataset.moveConvId || '';
      reassignOpenId = reassignOpenId === id ? null : id;
      renderLoaded(activeDetailBody);
      return;
    }
    const barRow = target.closest<HTMLElement>('.proj-bar-row[data-has-sub="1"][data-conv-id]');
    if (barRow?.dataset.convId) {
      toggleMainRow(barRow.dataset.convId);
      return;
    }
    const donutItem = target.closest<HTMLElement>('.proj-donut-item[data-conv-id]');
    if (donutItem?.dataset.convId) {
      const id = donutItem.dataset.convId;
      applyHighlight(id);
      donutState.convRowsById.get(id)?.find((r) => r.classList.contains('proj-bar-row'))?.scrollIntoView({ block: 'nearest' });
    }
  };
  const onBodyKeyDown = (event: KeyboardEvent): void => {
    const target = event.target as Element | null;
    if (!target) return;
    if (target.closest('.proj-reassign-btn')) {
      event.stopPropagation();
      return;
    }
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const barRow = target.closest<HTMLElement>('.proj-bar-row[data-has-sub="1"][data-conv-id]');
    if (barRow?.dataset.convId) {
      event.preventDefault();
      toggleMainRow(barRow.dataset.convId);
    }
  };

  bodyContainer?.addEventListener('pointerover', onBodyPointerOver);
  bodyContainer?.addEventListener('pointerout', onBodyPointerOut);
  bodyContainer?.addEventListener('pointerleave', onBodyPointerLeave);
  bodyContainer?.addEventListener('focusin', onBodyFocusIn);
  bodyContainer?.addEventListener('focusout', onBodyFocusOut);
  bodyContainer?.addEventListener('click', onBodyClick);
  bodyContainer?.addEventListener('keydown', onBodyKeyDown);

  const render = (): void => {
    if (!host) return;
    const isProjectDim = state.dimension === 'project';
    host.hidden = !isProjectDim;
    if (!isProjectDim) return;

    const titleEl = $('project-detail-title');
    if (titleEl) titleEl.textContent = w('项目内会话分布', 'Project Conversations');
    syncPicker();

    const summaryEl = $('project-detail-summary');
    const bodyEl = $('project-detail-body');
    if (!summaryEl || !bodyEl) return;

    const sig = [
      options.language.language,
      state.hideAccountInfo ? '1' : '0',
      state.projectOverview?.updatedAt ?? '',
      state.selectedProjectKey ?? '',
      state.projectDetailLoading ? '1' : '0',
      state.projectDetailError ?? '',
      state.projectDetail?.updatedAt ?? '',
      state.projectDetail?.projectKey ?? '',
      state.projectDetail?.from ?? '',
      state.projectDetail?.to ?? '',
      state.projectDetail?.totalTokens ?? 0,
      state.projectDetail?.conversations.length ?? 0,
    ].join('\u0001');
    if (sig === lastRenderSig) return;
    lastRenderSig = sig;

    if (!state.selectedProjectKey) {
      summaryEl.textContent = w('按需加载 · 默认不计算', 'On demand · Not loaded');
      bodyEl.replaceChildren(
        createDomNode(
          'div',
          'project-detail-empty',
          w(
            '点击上方表格中的任意项目或通过下拉框选择特定项目后，再计算项目内各个会话的使用量柱形图与环形图占比。',
            'Select a project from the table or dropdown above to compute per-conversation bar and donut share charts on demand.',
          ),
        ),
      );
      return;
    }

    if (state.projectDetailLoading) {
      summaryEl.textContent = w('正在加载会话明细…', 'Loading sessions…');
      bodyEl.replaceChildren(
        createDomNode(
          'div',
          'project-detail-empty',
          w('正在按需读取该项目的会话用量…', 'Calculating conversation usage for selected project…'),
        ),
      );
      return;
    }

    if (state.projectDetailError) {
      summaryEl.textContent = w('加载失败', 'Load failed');
      bodyEl.replaceChildren(createDomNode('div', 'project-detail-empty', state.projectDetailError));
      return;
    }

    const detail = state.projectDetail;
    if (detail) {
      const identity = `${detail.projectKey}|${detail.from}|${detail.to}|${detail.updatedAt}`;
      if (identity !== lastDetailIdentity) {
        lastDetailIdentity = identity;
        expandAllSubagents = false;
        showAllMain = false;
        expandedMainIds.clear();
        renderedGroups = buildMergedGroups(detail.conversations, detail.totalTokens);
      }
      const totalAll = detail.conversations.length;
      const totalMain = renderedGroups.length;
      const rangeLabel = detail.from === detail.to ? detail.from : `${detail.from}..${detail.to}`;
      const projectIndexMap = state.hideAccountInfo
        ? buildProjectIndexMap(state.projectOverview?.projects, state.value?.manualEntries)
        : new Map<string, number>();
      const displayProjectName = formatProjectDisplayName({
        projectKey: detail.projectKey,
        name: detail.projectName,
        kind: detail.kind,
        hideAccountInfo: state.hideAccountInfo,
        projectIndexMap,
        lang: options.language.language,
      });
      summaryEl.textContent =
        totalAll > totalMain
          ? w(
              `${displayProjectName} · ${rangeLabel} · ${totalMain} 个主会话（共 ${totalAll} 含子代理） · ${compactNum(detail.totalTokens)} Token`,
              `${displayProjectName} · ${rangeLabel} · ${totalMain} main (${totalAll} total) · ${compactNum(detail.totalTokens)} Token`,
            )
          : w(
              `${displayProjectName} · ${rangeLabel} · ${totalMain} 个会话 · ${compactNum(detail.totalTokens)} Token`,
              `${displayProjectName} · ${rangeLabel} · ${totalMain} sessions · ${compactNum(detail.totalTokens)} Token`,
            );
      renderLoaded(bodyEl);
    }
  };

  return {
    render,
    syncPicker,
    closePicker: (restore) => picker?.close(restore),
    isPickerOpen: () => Boolean(picker?.isOpen()),
    positionPicker: () => picker?.position(),
    dispose: () => {
      picker?.dispose();
      clearCachedNodes();
      activeDetailBody = null;
      bodyContainer?.removeEventListener('pointerover', onBodyPointerOver);
      bodyContainer?.removeEventListener('pointerout', onBodyPointerOut);
      bodyContainer?.removeEventListener('pointerleave', onBodyPointerLeave);
      bodyContainer?.removeEventListener('focusin', onBodyFocusIn);
      bodyContainer?.removeEventListener('focusout', onBodyFocusOut);
      bodyContainer?.removeEventListener('click', onBodyClick);
      bodyContainer?.removeEventListener('keydown', onBodyKeyDown);
    },
  };
}
