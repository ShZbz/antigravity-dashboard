import type { LanguageCode } from '../../../contracts/index.ts';
import { formatAccountPlaceholder, formatSubagentPlaceholder } from '../../shared/privacy.ts';
import { createDomNode } from '../dom-shell.ts';
import type { UsageDomContext } from '../types.ts';
import {
  INITIAL_VISIBLE_MAIN,
  subagentDisplayLabel,
  type MergedSessionGroup,
  type SubagentTipEntry,
} from './groups.ts';

export interface ReassignAccountOption {
  id: string;
  name: string;
  email?: string | null;
  primary?: boolean;
  active: boolean;
}

export interface ProjectBarsBuildParams {
  w: UsageDomContext['w'];
  compactNum: UsageDomContext['compactNum'];
  renderedGroups: readonly MergedSessionGroup[];
  shown: readonly MergedSessionGroup[];
  totalSubagents: number;
  detailTotalTokens: number;
  expandAllSubagents: boolean;
  showAllMain: boolean;
  expandedMainIds: ReadonlySet<string>;
  colorById: ReadonlyMap<string, string>;
  canReassign: boolean;
  realAccounts: readonly ReassignAccountOption[];
  currentViewScope: string;
  reassignOpenId: string | null;
  reassignBusy: boolean;
  hideAccountInfo: boolean;
  lang: LanguageCode;
  displayTitleByGroupId: ReadonlyMap<string, string>;
  accountIndexMap: ReadonlyMap<string, number>;
  groupById: Map<string, MergedSessionGroup>;
  groupColorById: Map<string, string>;
  groupWrapById: Map<string, HTMLElement>;
  subagentTipByKey: Map<string, SubagentTipEntry>;
  registerConvRow: (id: string, el: HTMLElement) => void;
  onCancelReassign: () => void;
  onConfirmReassign: (group: MergedSessionGroup, targetScope: string) => void;
}

export interface SubagentPrivacyOptions {
  hideAccountInfo: boolean;
  lang: LanguageCode;
  groupDisplayTitle: string;
}

export function buildSubagentListNode(
  group: MergedSessionGroup,
  color: string,
  detailTotalTokens: number,
  w: UsageDomContext['w'],
  compactNum: UsageDomContext['compactNum'],
  subagentTipByKey: Map<string, SubagentTipEntry>,
  privacy?: SubagentPrivacyOptions,
): HTMLElement {
  const hide = privacy?.hideAccountInfo === true;
  const lang: LanguageCode = privacy?.lang ?? (w('zh-CN', 'en') === 'zh-CN' ? 'zh-CN' : 'en');
  const groupTitle = privacy?.groupDisplayTitle ?? group.title;
  const subList = createDomNode('div', 'proj-subagent-list');
  const subBase = group.total || 1;
  if (group.selfTotal > 0) {
    const selfKey = `${group.id}::__self__`;
    const selfRow = createDomNode('div', 'proj-subagent-row');
    selfRow.dataset.subTipKey = selfKey;
    const sMeta = createDomNode('div', 'proj-bar-meta');
    const sTitle = createDomNode('span', 'proj-bar-title');
    sTitle.append(createDomNode('span', 'proj-bar-name', w('主会话自身', 'Main session direct')));
    const selfShare = detailTotalTokens > 0 ? group.selfTotal / detailTotalTokens : 0;
    sMeta.append(sTitle, createDomNode('span', 'proj-bar-val', `${compactNum(group.selfTotal)} (${(selfShare * 100).toFixed(1)}%)`));
    const sTrack = createDomNode('div', 'proj-bar-track');
    const sFill = createDomNode('div', 'proj-bar-fill');
    sFill.style.width = `${Math.max(2, Math.round((group.selfTotal / subBase) * 1000) / 10)}%`;
    sFill.style.background = color;
    sTrack.append(sFill);
    selfRow.append(sMeta, sTrack);
    subagentTipByKey.set(selfKey, {
      title: `${groupTitle} (${w('主会话自身', 'Main direct')})`,
      stats: {
        total: group.selfTotal,
        share: selfShare,
        requests: group.selfRequests,
        uncached: group.selfUncached,
        cacheRead: group.selfCacheRead,
        output: group.selfOutput,
      },
    });
    subList.append(selfRow);
  }
  for (let i = 0; i < group.subagents.length; i++) {
    const sub = group.subagents[i];
    const subKey = `${group.id}::${i}`;
    const sRow = createDomNode('div', 'proj-subagent-row');
    sRow.dataset.subTipKey = subKey;
    const label = hide ? formatSubagentPlaceholder(i + 1, lang) : subagentDisplayLabel(sub, group.title);
    const tipTitle = hide ? label : sub.title;
    const sMeta = createDomNode('div', 'proj-bar-meta');
    const sTitle = createDomNode('span', 'proj-bar-title');
    sTitle.title = tipTitle;
    sTitle.append(
      createDomNode('span', 'proj-bar-name', label),
      createDomNode('span', 'proj-badge', w('子代理', 'Subagent')),
    );
    sMeta.append(sTitle, createDomNode('span', 'proj-bar-val', `${compactNum(sub.total)} (${(sub.share * 100).toFixed(1)}%)`));
    const sTrack = createDomNode('div', 'proj-bar-track');
    const sFill = createDomNode('div', 'proj-bar-fill');
    sFill.style.width = `${Math.max(2, Math.round((sub.total / subBase) * 1000) / 10)}%`;
    sFill.style.background = color;
    sTrack.append(sFill);
    sRow.append(sMeta, sTrack);
    subagentTipByKey.set(subKey, { title: tipTitle, stats: sub });
    subList.append(sRow);
  }
  return subList;
}

export function buildProjectBarsPanel(params: ProjectBarsBuildParams): HTMLElement {
  const {
    w,
    compactNum,
    renderedGroups,
    shown,
    totalSubagents,
    detailTotalTokens,
    expandAllSubagents,
    showAllMain,
    expandedMainIds,
    colorById,
    canReassign,
    realAccounts,
    currentViewScope,
    reassignOpenId,
    reassignBusy,
    hideAccountInfo,
    lang,
    displayTitleByGroupId,
    accountIndexMap,
    groupById,
    groupColorById,
    groupWrapById,
    subagentTipByKey,
    registerConvRow,
    onCancelReassign,
    onConfirmReassign,
  } = params;

  const maxTotal = renderedGroups[0]?.total || 1;
  const barPanel = createDomNode('div', 'proj-bar-panel');
  const barHead = createDomNode('div', 'proj-panel-head');
  barHead.append(createDomNode('div', 'proj-panel-label', w('主会话用量分布', 'Main Session Distribution')));

  const actions = createDomNode('div', 'proj-panel-actions');
  if (totalSubagents > 0) {
    const subBtn = createDomNode(
      'button',
      'proj-action-btn',
      expandAllSubagents
        ? w('收起子代理', 'Collapse subagents')
        : w(`展开子代理 (${totalSubagents})`, `Expand subagents (${totalSubagents})`),
    );
    subBtn.id = 'proj-toggle-subagents';
    subBtn.type = 'button';
    subBtn.setAttribute('aria-pressed', String(expandAllSubagents));
    actions.append(subBtn);
  }
  if (renderedGroups.length > INITIAL_VISIBLE_MAIN) {
    const allBtn = createDomNode(
      'button',
      'proj-action-btn',
      showAllMain
        ? w(`收起 (前${INITIAL_VISIBLE_MAIN})`, `Top ${INITIAL_VISIBLE_MAIN}`)
        : w(`查看全部会话 (${renderedGroups.length})`, `View all (${renderedGroups.length})`),
    );
    allBtn.id = 'proj-toggle-all';
    allBtn.type = 'button';
    allBtn.setAttribute('aria-pressed', String(showAllMain));
    actions.append(allBtn);
  }
  if (actions.childElementCount > 0) barHead.append(actions);
  barPanel.append(barHead);

  const barsWrap = createDomNode('div', `proj-bars${showAllMain ? ' is-all' : ''}`);
  for (const group of shown) {
    groupById.set(group.id, group);
    const wrap = createDomNode('div', 'proj-bar-group');
    const hasSub = group.subagents.length > 0;
    const isExpanded = hasSub && (expandAllSubagents || expandedMainIds.has(group.id));
    const color = colorById.get(group.id) || '#8c95a6';
    groupColorById.set(group.id, color);
    groupWrapById.set(group.id, wrap);

    const row = createDomNode('div', 'proj-bar-row');
    row.dataset.convId = group.id;
    row.tabIndex = 0;
    if (hasSub) {
      row.dataset.hasSub = '1';
      row.setAttribute('role', 'button');
      row.setAttribute('aria-expanded', String(isExpanded));
    }
    registerConvRow(group.id, row);

    const groupDisplayTitle = displayTitleByGroupId.get(group.id) || group.title;
    const metaRow = createDomNode('div', 'proj-bar-meta');
    const titleWrap = createDomNode('span', 'proj-bar-title');
    titleWrap.title = groupDisplayTitle;
    if (hasSub) titleWrap.append(createDomNode('span', 'proj-bar-caret', isExpanded ? '▾' : '▸'));
    titleWrap.append(createDomNode('span', 'proj-bar-name', groupDisplayTitle));
    if (hasSub) {
      titleWrap.append(createDomNode('span', 'proj-badge', w(`含 ${group.subagents.length} 子代理`, `${group.subagents.length} sub`)));
    }
    if (group.isRemote) titleWrap.append(createDomNode('span', 'proj-badge', w('远程', 'Remote')));
    if (canReassign) {
      const moveBtn = createDomNode('button', 'proj-reassign-btn', w('改归属', 'Move'));
      moveBtn.type = 'button';
      moveBtn.dataset.moveConvId = group.id;
      moveBtn.title = w('将该会话（含子代理）迁移到其他账号', 'Move this conversation (and subagents) to another account');
      titleWrap.append(moveBtn);
    }

    metaRow.append(titleWrap, createDomNode('span', 'proj-bar-val', `${compactNum(group.total)} (${(group.share * 100).toFixed(1)}%)`));
    const track = createDomNode('div', 'proj-bar-track');
    const fill = createDomNode('div', 'proj-bar-fill');
    fill.style.width = `${Math.max(2, Math.round((group.total / maxTotal) * 1000) / 10)}%`;
    fill.style.background = color;
    track.append(fill);

    row.append(metaRow, track);
    wrap.append(row);

    if (canReassign && reassignOpenId === group.id) {
      const bar = createDomNode('div', 'proj-reassign-bar');
      bar.append(createDomNode('span', 'muted', w('迁移至账号：', 'Move to account:')));
      const selectEl = createDomNode('select', 'proj-reassign-select');
      const defaultTarget =
        realAccounts.find((a) => a.id !== currentViewScope)?.id || realAccounts[0]?.id || '';
      for (const acc of realAccounts) {
        const opt = document.createElement('option');
        opt.value = acc.id;
        opt.textContent = hideAccountInfo
          ? formatAccountPlaceholder(accountIndexMap.get(acc.id), lang)
          : acc.email || acc.name || acc.id.slice(0, 10);
        opt.selected = acc.id === defaultTarget;
        selectEl.append(opt);
      }
      const confirmBtn = createDomNode(
        'button',
        'proj-action-btn is-primary',
        reassignBusy ? w('迁移中…', 'Moving…') : w('确认迁移', 'Confirm'),
      );
      confirmBtn.type = 'button';
      confirmBtn.disabled = reassignBusy;
      const cancelBtn = createDomNode('button', 'proj-action-btn', w('取消', 'Cancel'));
      cancelBtn.type = 'button';
      cancelBtn.disabled = reassignBusy;
      cancelBtn.addEventListener('click', onCancelReassign);
      confirmBtn.addEventListener('click', () => {
        if (!reassignBusy && selectEl.value) onConfirmReassign(group, selectEl.value);
      });
      bar.append(selectEl, confirmBtn, cancelBtn);
      wrap.append(bar);
    }

    if (isExpanded) {
      wrap.append(
        buildSubagentListNode(group, color, detailTotalTokens, w, compactNum, subagentTipByKey, {
          hideAccountInfo,
          lang,
          groupDisplayTitle,
        }),
      );
    }

    barsWrap.append(wrap);
  }

  if (renderedGroups.length > INITIAL_VISIBLE_MAIN) {
    const foot = createDomNode('div', 'proj-bars-more muted');
    foot.append(
      createDomNode(
        'span',
        '',
        showAllMain
          ? w(`已展开全部 ${renderedGroups.length} 个主会话`, `Showing all ${renderedGroups.length} main sessions`)
          : w(`仅展示前 ${shown.length} 个主会话（共 ${renderedGroups.length} 个）`, `Showing top ${shown.length} of ${renderedGroups.length} main sessions`),
      ),
    );
    barsWrap.append(foot);
  }
  barPanel.append(barsWrap);
  return barPanel;
}
