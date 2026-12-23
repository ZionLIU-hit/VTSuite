import { EndStep } from './end-step.js';
import { describeEnd, specificationEnd } from './end-strategy.js';
import React, { useEffect, useRef, useState } from 'react';
import type { ReportOptions } from '../../vtsuite-library-ui/src/report-types.js';
import { hasCommandDrag, readCommandDrag, type CommandDrag } from '../../vtsuite-library-ui/src/command-drag.js';
import type { ReviewTarget } from './review.js';
import { CommandDialog, type CommandActions } from './command-dialog.js';
import { commandStep, stepsFromChoices, useCommandCatalog } from './command-shelf.js';
import { choices, type PickerItem } from './command-choices.js';
import { CommandDrawer, drawerProtocol, drawerProtocols } from './command-drawer.js';
import { AuthoringDivider } from './authoring-divider.js';
import { expandResourceGroup, ResourceFocus } from './resource-focus.js';
import { inheritDraftRoutes, loadCommands } from './command-options.js';
import { Empty, Status } from './components.js';
import { insertProcessRule, ProcessRuleEditor } from './process-rule-editor.js';
import { ACTION_LABELS, companionMonitoring, GlobalMonitoring, REQ_LABELS } from './companion-monitoring.js';
import { MonitorRulePickerDialog, type PickedMonitorRule } from './monitor-rule-picker.js';
import { dropSteps, duplicateSteps, isStepGesture, moveSteps, pickAuthorStep, removeSteps, singleStep, stepReferenceWarning, type StepSelection } from './step-selection.js';
import { StepContextMenu, type StepMenuTarget } from './step-context-menu.js';
import { StepEditor, type EditorResources, type TelemetryPicker } from './step-editor.js';
import { asJson, makeStep, move, stepKinds, withSteps, type Json, type Payload, type Specification, type Step, type StepKind } from './model.js';

const pinKey = 'vtsuite.testing.command-drawer.pinned';
function readDrawerPin() {
  try { return localStorage.getItem(pinKey) === '1'; }
  catch { return false; }
}

export function Authoring({ setListHidden, listCollapsed, expandList, specification, published, target, dirty, busy, onUpdate, onSave, onNew, onImport, onReview, onRemove, definitions, resources, browse, selection, select, loadMonitoringProfiles, remoteTelemetry, showMonitor: controlledMonitor, onShowMonitor, eventLog }: {
  setListHidden?(hidden: boolean): void; listCollapsed?: boolean; expandList?(): void;
  specification?: Specification; published?: boolean; target?: ReviewTarget; dirty: boolean; busy: boolean;
  onUpdate(spec: Specification): void; onSave(): void; onNew(): void; onImport(): void; onReview(): void; onRemove(): void;
  definitions: Json[]; resources: EditorResources; browse?: TelemetryPicker; selection?: string; select?(id: string): void;
  loadMonitoringProfiles(): Promise<Json[]>;
  remoteTelemetry?: React.ComponentProps<typeof ProcessRuleEditor>['remoteTelemetry'];
  showMonitor?: boolean; onShowMonitor?(open: boolean): void;
  eventLog?: React.ReactNode;
}) {
  const editor = useRef<HTMLElement>(null);
  useEffect(() => {
    const root = editor.current;
    if (!target || !root || target.stepId !== selection) return;
    if (!target.stepId) {
      root.querySelector<HTMLInputElement>('input[aria-label="细则名称"]')?.focus();
      return;
    }
    const inspector = root.querySelector<HTMLElement>('.vt-test-inspector');
    if (!inspector) return;
    const branch = target.branchIndex == null ? null : inspector.querySelector<HTMLElement>(`[data-branch-index="${target.branchIndex}"]`);
    const parent = branch ?? inspector;
    const group = target.group === 'command' ? parent.querySelector<HTMLElement>('.vt-test-payload, .vt-test-action')
      : target.group && parent.querySelector<HTMLElement>(`[data-criterion-group="${target.group}"]`);
    if (group) expandResourceGroup(group);
    const row = group && target.criterionIndex != null
      ? group.querySelector<HTMLElement>(`[data-criterion-index="${target.criterionIndex}"]`) : null;
    const match = row ?? group ?? parent;
    if (!group && branch instanceof HTMLDetailsElement) branch.open = true;
    row?.querySelector<HTMLButtonElement>('[data-edit-criterion]')?.click();
    const frame = requestAnimationFrame(() => {
      root.querySelector('.vt-test-step-select[aria-current="step"]')?.scrollIntoView({ block: 'nearest' });
      match.scrollIntoView({ block: 'center', inline: 'nearest' });
      const field = match.querySelector<HTMLElement>('[aria-invalid="true"]') ??
        match.querySelector<HTMLElement>('input:not([disabled]), textarea:not([disabled]), select:not([disabled])');
      field?.focus({ preventScroll: true });
    });
    match.classList.add('vt-review-located');
    const timer = window.setTimeout(() => match.classList.remove('vt-review-located'), 3200);
    return () => { cancelAnimationFrame(frame); window.clearTimeout(timer); match.classList.remove('vt-review-located'); };
  }, [target, selection]);
  const [fallbackId, setFallbackId] = useState('');
  // Keep the host's single editor target separate from the set of rows acted upon.
  const [picked, setPicked] = useState<{ specId: string; value: StepSelection; selecting: boolean }>();
  const steps = specification?.steps ?? [];
  const requested = selection ?? fallbackId;
  const current = steps.find(step => step.step_id === requested);
  const [editingEnd, setEditingEnd] = useState(false);
  const atEnd = editingEnd && !target;
  const matchesEditor = picked && picked.specId === specification?.specification_id &&
    picked.value.active === requested && (!requested || current) && !target;
  const group = atEnd ? singleStep('') : matchesEditor ? picked.value : singleStep((current ?? steps[0])?.step_id ?? '');
  const selecting = !atEnd && matchesEditor && picked.selecting;
  const chooseSteps = (value: StepSelection, multi = value.ids.size > 1) => {
    setEditingEnd(false);
    setPicked({ specId: specification?.specification_id ?? '', value, selecting: multi });
    (select ?? setFallbackId)(value.active);
  };
  const [copyNote, setCopyNote] = useState('');
  const setSelectedId = (id: string) => { setCopyNote(''); chooseSteps(singleStep(id)); };
  const [stepMenu, setStepMenu] = useState<StepMenuTarget>();
  const closeStepMenu = React.useCallback(() => setStepMenu(undefined), []);
  const [draggedStepId, setDraggedStepId] = useState('');
  const [drawer, setDrawer] = useState<'list' | 'library' | null>(null);
  const [pinned, setPinned] = useState(readDrawerPin);
  const listOpen = drawer === 'list' && !listCollapsed;
  // Opening the list temporarily covers a pinned drawer without clearing the preference.
  const inserting = !listOpen && (pinned || drawer === 'library');
  const setLibraryPin = (next: boolean) => {
    setPinned(next);
    try {
      if (next) localStorage.setItem(pinKey, '1');
      else localStorage.removeItem(pinKey);
    } catch { /* Storage can be disabled. Keep the choice for this editor. */ }
  };
  const closeLibrary = () => { setLibraryPin(false); setDrawer(null); };
  const [batchOpen, setBatchOpen] = useState(false);
  React.useLayoutEffect(() => { setDrawer(null); setBatchOpen(false); }, [specification?.specification_id]);
  const hideList = !!specification && drawer !== 'list';
  // The explorer changes the width of the whole workbench. Restore it before
  // the first review paint, including when the table crosses a layout breakpoint.
  React.useLayoutEffect(() => { setListHidden?.(hideList); }, [hideList, setListHidden]);
  React.useLayoutEffect(() => () => setListHidden?.(false), [setListHidden]);
  // Mod+B still operates on the host sidebar. If only the rail was visible, its
  // next toggle should reveal the list, even when the host considered it open.
  const lastCollapsed = useRef(listCollapsed);
  React.useLayoutEffect(() => {
    const changed = lastCollapsed.current !== listCollapsed;
    lastCollapsed.current = listCollapsed;
    if (changed && listCollapsed && pinned && drawer === 'list') { setDrawer(null); return; }
    if (!changed || !hideList || !editor.current?.getClientRects().length) return;
    setDrawer('list');
    if (listCollapsed) expandList?.();
  }, [listCollapsed, hideList, expandList, pinned, drawer]);
  const stepId = group.active;
  useEffect(() => {
    if (stepId && !target && !stepMenu) editor.current?.querySelector('.vt-test-step-select[aria-current="step"]')?.scrollIntoView({ block: 'nearest' });
  }, [stepId, target]);
  const [commandProtocol, chooseProtocol] = useState('');
  const currentProtocolId = resources.loadedProtocols?.[0]?.id;
  useEffect(() => { chooseProtocol(''); }, [currentProtocolId]);
  const protocols = React.useMemo(() => drawerProtocols(resources), [resources.protocols, resources.loadedProtocols]);
  const protocol = drawerProtocol(protocols, resources.loadedProtocols, commandProtocol);
  const catalog = useCommandCatalog({ ...resources, loadedProtocols: protocol ? [protocol] : [] }, !!specification);
  // A draft can refer to protocols other than the one open in the drawer.
  // Read their summaries once per file, without changing the active picker.
  const draft = !published || dirty ? specification : undefined;
  const routeReferences = React.useMemo(() => {
    const ids = new Set<string>();
    let bins = false;
    const collect = (p?: Payload) => {
      if (!p || p.scene_frame) return;
      if (p.bin_resource_id) bins = true;
      else if (p.command_id && p.protocol_resource_id) ids.add(p.protocol_resource_id);
    };
    if (draft?.review_status === 'DRAFT') for (const step of draft.steps) {
      if (step.step_kind === 'COMMAND') collect(step.payload);
      if (step.step_kind === 'CONDITIONAL_SINGLE')
        for (const branch of step.payload?.conditional_branches ?? []) collect(branch.payload);
    }
    return { ids, bins };
  }, [draft?.steps, draft?.review_status]);
  const additional = React.useMemo(() => protocols.filter(p => p.id !== protocol?.id && routeReferences.ids.has(p.id)),
    [protocols, protocol?.id, routeReferences]);
  const extra = useCommandCatalog({ ...resources, loadedProtocols: additional }, !!additional.length);
  const activeRows = protocol && routeReferences.ids.has(protocol.id) ? catalog.rows : undefined;
  const otherRows = additional.length ? extra.rows : undefined;
  const waiting = (routeReferences.bins && resources.loadingBins) ||
    (routeReferences.ids.size > 0 && (resources.loadingFiles || (protocol && routeReferences.ids.has(protocol.id) && catalog.loading) || extra.loading)) ||
    ((routeReferences.bins || routeReferences.ids.size > 0) && resources.loadingRoutes);
  const targets = useRef<CommandActions['targets']>(new Map());
  const hoverCard = useRef<HTMLElement>();
  const [dropAt, setDropAt] = useState<number>();
  const [adding, setAdding] = useState(false);
  useEffect(() => {
    if (busy || adding) setBatchOpen(false);
    if (stepMenu && (busy || adding || stepId !== stepMenu.stepId || !stepMenu.trigger.isConnected)) setStepMenu(undefined);
  }, [stepMenu, busy, adding, stepId, specification]);
  const [problem, setProblem] = useState('');
  useEffect(() => { setProblem(''); }, [stepId]);
  const pending = useRef<AbortController>();
  const latest = useRef(specification);
  latest.current = specification;
  useEffect(() => {
    setStepMenu(undefined);
    setEditingEnd(false); setPicked(undefined); setDraggedStepId(''); setCopyNote('');
    setAdding(false); chooseProtocol(''); setProblem(''); setDropAt(undefined);
    return () => { pending.current?.abort(); pending.current = undefined; };
  }, [specification?.specification_id]);
  React.useLayoutEffect(() => {
    if (!draft || busy || adding || waiting || resources.routeError || !resources.interfaces || latest.current !== draft ||
        (!routeReferences.bins && !routeReferences.ids.size)) return;
    const rows = [...(activeRows ?? []), ...(otherRows ?? [])];
    const next = inheritDraftRoutes(draft, { ...resources, catalog: { rows } });
    if (next !== draft) onUpdate(next);
  }, [draft, busy, adding, waiting, routeReferences, resources.routeError, resources.interfaces, resources.routeRules, resources.bins, activeRows, otherRows]);
  const [localMonitor, setLocalMonitor] = useState(false);
  const showMonitor = controlledMonitor ?? localMonitor;
  const setShowMonitor = onShowMonitor ?? setLocalMonitor;
  const [monitorProfiles, setMonitorProfiles] = useState<Json[]>([]);
  const [monitorFeedback, setMonitorFeedback] = useState('');
  const [monitorLoading, setMonitorLoading] = useState(false);
  const [selectedRuleId, setSelectedRuleId] = useState('');
  const [draggedRuleId, setDraggedRuleId] = useState('');
  const [ruleDropPos, setRuleDropPos] = useState<{ index: number; pos: 'before' | 'after' }>();
  const newRuleId = useRef('');
  const ruleName = useRef<HTMLInputElement>(null);
  const selectedRuleRow = useRef<HTMLButtonElement>(null);
  React.useLayoutEffect(() => {
    if (!showMonitor || !newRuleId.current || selectedRuleId !== newRuleId.current ||
        selectedRuleRow.current?.dataset.ruleId !== selectedRuleId || !ruleName.current) return;
    newRuleId.current = '';
    selectedRuleRow.current.scrollIntoView({block:'nearest'});
    ruleName.current.focus({preventScroll:true});
    ruleName.current.select();
    ruleName.current.scrollIntoView({block:'nearest'});
  }, [showMonitor, selectedRuleId, specification]);
  const [rulePickerOpen, setRulePickerOpen] = useState(false);
  const snapshot = asJson(specification?.monitoring_snapshot);
  const loadMonitor = showMonitor || rulePickerOpen || !!(snapshot.profile_id ?? snapshot.profileId);
  useEffect(() => { setMonitorProfiles([]); }, [loadMonitoringProfiles]);
  useEffect(() => { setFallbackId(''); setSelectedRuleId(''); setRulePickerOpen(false); newRuleId.current = ''; }, [specification?.specification_id]);
  useEffect(() => {
    if (!loadMonitor) return;
    let active = true;
    setMonitorLoading(true);
    setMonitorFeedback('');
    loadMonitoringProfiles().then(profiles => {
      if (!active) return;
      setMonitorProfiles(profiles);
      setMonitorLoading(false);
      setMonitorFeedback('');
    }).catch(error => {
      if (!active) return;
      setMonitorLoading(false);
      setMonitorFeedback(error instanceof Error ? error.message : String(error));
    });
    return () => { active = false; };
  }, [loadMonitor, showMonitor, rulePickerOpen, loadMonitoringProfiles]);
  if (!specification) return <Empty title="开始编制测试细则" actions={<>
    <button className="vt-test-primary" onClick={onNew}>新建细则</button><button onClick={onImport}>导入细则…</button>
  </>}>从资源管理器打开已有细则，或编制一份新细则。</Empty>;
  const spec = specification;
  const selectedIndex = steps.findIndex(step => step.step_id === stepId);
  const canMoveUp = steps.some((step, i) => i > 0 && group.ids.has(step.step_id) && !group.ids.has(steps[i - 1].step_id));
  const canMoveDown = steps.some((step, i) => i + 1 < steps.length && group.ids.has(step.step_id) && !group.ids.has(steps[i + 1].step_id));
  const selected = steps[selectedIndex];
  const edit = (step: Step) => {
    onUpdate(withSteps(spec, steps.map(item => item.step_id === step.step_id ? step : item)));
  };
  const showBlankMenu = (trigger: HTMLElement, x: number, y: number) => {
    if (busy || adding || draggedStepId) return;
    setStepMenu({ stepId, blank: true, x, y, trigger });
  };
  const blankMenuProps: React.HTMLAttributes<HTMLElement> = {
    tabIndex: busy || adding ? -1 : 0,
    'aria-haspopup': 'menu',
    onContextMenu(event) {
      if ((event.target as Element).closest('li, button, input, textarea, select, a, summary')) return;
      event.preventDefault();
      event.stopPropagation();
      showBlankMenu(event.currentTarget, event.clientX, event.clientY);
    },
    onKeyDown(event) {
      if (event.currentTarget !== event.target || (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10'))) return;
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      showBlankMenu(event.currentTarget, rect.left + 20, rect.top + 20);
    },
  };
  const showStepMenu = (step: Step, trigger: HTMLButtonElement, x: number, y: number) => {
    if (busy || adding || draggedStepId) return;
    if (selected?.step_id !== step.step_id) {
      chooseSteps(group.ids.has(step.step_id) ? { ...group, active: step.step_id } : singleStep(step.step_id));
    }
    setStepMenu({ stepId: step.step_id, x, y, trigger });
  };
  const insert = (kind: StepKind = 'TEXT', at = selectedIndex < 0 ? steps.length : selectedIndex + 1) => {
    const step = makeStep(kind);
    onUpdate(withSteps(spec, [...steps.slice(0, at), step, ...steps.slice(at)]));
    setSelectedId(step.step_id);
  };
  const retainProtocol = (file?: string) => {
    // Keep a manually selected source available after the picker closes.
    if (file && !resources.loadedProtocols?.length && !commandProtocol) chooseProtocol(file);
  };
  const commitSteps = (batch: Step[], at: number) => {
    setProblem('');
    onUpdate(withSteps(spec, [...steps.slice(0, at), ...batch, ...steps.slice(at)]));
    setSelectedId(batch[0].step_id);
    retainProtocol(batch.find(step => step.payload?.protocol_resource_id)?.payload?.protocol_resource_id);
  };
  const insertCommands = (items: PickerItem[], at = selectedIndex < 0 ? steps.length : selectedIndex + 1) => {
    if (!items.length || busy || adding || latest.current !== spec) return;
    let batch: Step[];
    try { batch = stepsFromChoices(items, protocols, resources.interfaces, resources.routeRules); }
    catch (error) { setProblem(error instanceof Error ? error.message : String(error)); return; }
    commitSteps(batch, at);
  };
  const commandActions: CommandActions = {
    toolbar: batchOpen,
    protocolId: protocol?.id,
    selectProtocol: chooseProtocol,
    closeToolbar: () => setBatchOpen(false),
    insert: insertCommands,
    targets: targets.current,
    retainProtocol,
  };
  const assign = (item: PickerItem, card?: HTMLElement) => {
    if (busy || adding || latest.current !== spec) return;
    if (selecting) return setProblem('请先单击要填入指令的步骤。');
    if (!selected) return insertCommands([item]);
    let index = -1;
    if (selected.step_kind === 'CONDITIONAL_SINGLE') {
      const branch = card?.closest<HTMLElement>('[data-branch-index]');
      const open = editor.current?.querySelectorAll('details[data-branch-index][open]');
      if (!branch && open?.length !== 1) return setProblem('请展开一个分支，或将指令拖到指定分支的指令区。');
      index = Number((branch ?? open?.[0])?.getAttribute('data-branch-index'));
    }
    const fill = targets.current.get(index);
    if (!fill) return setProblem('请选择发令步骤，或将指令拖到步骤列表中新建发令步骤。');
    setProblem('');
    fill(item);
  };
  // Only external drops (e.g. an entire protocol file) need asynchronous resolution.
  const addExternalProtocol = async (item: CommandDrag, at: number) => {
    if (busy || pending.current || item.kind === 'bin' || item.modelId !== spec.model_id) return;
    const request = new AbortController();
    pending.current = request;
    setAdding(true);
    setProblem('');
    try {
      const read = resources.readCommand;
      if (!read || resources.fileError) throw new Error(resources.fileError || '请先启用遥控插件。');
      if (!protocols.some(file => file.id === item.resourceId)) throw new Error('请刷新遥控资源后重试。');
      const commands = item.kind === 'command' ? await loadCommands(read, item.resourceId, request.signal) : [];
      const step = commandStep(item, { ...resources, protocols }, commands);
      if (request.signal.aborted) return;
      if (latest.current !== spec) throw new Error('细则已变化，请重新选择插入位置。');
      chooseProtocol(item.resourceId);
      commitSteps([step], at);
    } catch (error) {
      if (!request.signal.aborted) setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      if (pending.current === request) { pending.current = undefined; setAdding(false); }
    }
  };
  const dropIndex = (event: React.DragEvent) => {
    const row = (event.target as Element).closest<HTMLElement>('[data-insert-index]');
    if (!row) return steps.length;
    const rect = row.getBoundingClientRect();
    return Number(row.dataset.insertIndex) + Number(event.clientY >= rect.top + rect.height / 2);
  };
  const markDrop = (card?: HTMLElement, at?: number) => {
    if (hoverCard.current !== card) {
      if (hoverCard.current) delete hoverCard.current.dataset.commandDrop;
      hoverCard.current = card;
      if (card) card.dataset.commandDrop = 'true';
    }
    setDropAt(at);
  };
  const dropZone = (event: React.DragEvent) => {
    const target = event.target as Element;
    const card = target.closest<HTMLElement>('.vt-test-step-config .vt-test-action[data-resource-key="command"]');
    if (card) return { card };
    if (target.closest('.vt-test-step-rows')) return { at: dropIndex(event) };
    return {};
  };
  const applySteps = (next: { steps: Step[]; selection: StepSelection }, note = '') => {
    if (busy || adding || latest.current !== spec || next.steps === steps) return;
    onUpdate(withSteps(spec, next.steps));
    chooseSteps(next.selection);
    setCopyNote(note);
  };
  const duplicate = () => applySteps(duplicateSteps(steps, group),
    steps.some(step => group.ids.has(step.step_id) && step.establishes_anchor === 'T0')
      ? 'T0 仍由原步骤建立，副本未重复设置。' : '');
  const remove = () => applySteps(removeSteps(steps, group));
  const reorder = (direction: -1 | 1) => applySteps(moveSteps(steps, group, direction));
  const patch = (change: Partial<Specification>) => onUpdate({ ...spec, ...change });
  const monitoring = companionMonitoring(spec, monitorProfiles);
  const referenceWarning = stepReferenceWarning(steps, monitoring.guardRecords);
  const activeRuleIndex = Math.max(0, monitoring.rules.findIndex(rule => rule.id === selectedRuleId));
  const activeRule = monitoring.rules[activeRuleIndex];
  const activeRuleId = activeRule?.id ?? '';
  const missingProfile = !!(snapshot.profile_id ?? snapshot.profileId) && !snapshot.profile &&
    !monitorProfiles.some(p => p.profile_id === (snapshot.profile_id ?? snapshot.profileId));
  const end = specificationEnd(spec, snapshot.profile ? snapshot : {
    profile: monitorProfiles.find(p => p.profile_id === (snapshot.profile_id ?? snapshot.profileId)),
  });
  const pure = !steps.length && monitoring.rules.some(rule => rule.enabled);
  const missingEnd = end.mode === 'UNTIL_CONDITION' && !end.criteriaGroup?.atoms?.length;
  const allRuleIds = new Set(monitoring.rules.map(r => r.id));

  const materializeRules = () => {
    const existingProfile = asJson(snapshot.profile);
    if (Array.isArray(existingProfile.groups) && existingProfile.groups.length) {
      return {
        profile: existingProfile,
        groups: existingProfile.groups.map(asJson),
      };
    }
    // Keep the original grouping when a library reference becomes a local snapshot.
    const linked = monitorProfiles.find(profile => profile.profile_id === (snapshot.profile_id ?? snapshot.profileId));
    if (linked && Array.isArray(linked.groups) && linked.groups.length)
      return {profile: linked, groups: linked.groups.map(asJson)};
    const baseRules = monitoring.rules.map(r => structuredClone(r.raw));
    return {
      profile: existingProfile,
      groups: [{ group_id: 'referenced-rules', name: '过程判读', rules: baseRules }],
    };
  };

  const writeReferencedGroups = (nextGroups: Json[], nextGuards = monitoring.guardRecords, nextSources = asJson(snapshot.sourceByRule), updatedRule?: Json) => {
    const existing = asJson(snapshot.profile);
    const ids = new Set(nextGroups.flatMap(g => Array.isArray(g.rules) ? g.rules.map((r: Json) => r.rule_id) : []));
    if (!snapshot.profile && (snapshot.profile_id || snapshot.profileId)) {
      nextSources = {...nextSources};
      for (const rule of monitoring.rules) {
        if (nextSources[rule.id] || !ids.has(rule.id)) continue;
        nextSources[rule.id] = {profileId:snapshot.profile_id ?? snapshot.profileId, profileName:rule.sourceName, groupName:rule.groupName};
      }
    }
    const reports = Object.fromEntries(Object.entries(asJson(snapshot.reportByRule)).filter(([id]) => ids.has(id)));
    if (updatedRule) reports[String(updatedRule.rule_id)] = updatedRule.report ?? {};
    const remaining = nextGroups.some(g => Array.isArray(g.rules) && g.rules.length > 0);
    patch({
      monitoring_snapshot: remaining
        ? {
            ...snapshot,
            profile_id: undefined,
            profileId: undefined,
            sourceByRule: nextSources,
            reportByRule: reports,
            step_scoped_guards: nextGuards,
            profile: {
              ...existing,
              document_type: 'vtm.monitoring-profile',
              schema_version: '1.0',
              profile_id: String(existing.profile_id || ('ref-' + spec.specification_id)),
              name: String(existing.name || (spec.name ? spec.name + ' 过程判读' : '引用过程判读')),
              version: String(existing.version || spec.version || '1.0'),
              groups: nextGroups,
            },
          }
        : { ...snapshot, profile_id: undefined, profileId: undefined, profile: undefined, sourceByRule: undefined, reportByRule: undefined, step_scoped_guards: [] },
    });
  };

  const createRule = () => {
    if (busy || adding || latest.current !== spec) return;
    if (missingProfile) {
      setMonitorFeedback(monitorLoading ? '正在读取原判读准则，请稍后重试。' : '未找到原判读准则，请先恢复引用。');
      return;
    }
    const { groups, rule } = insertProcessRule(materializeRules().groups, activeRuleId);
    const sources = { ...asJson(snapshot.sourceByRule), [rule.rule_id]: {profileName:'本细则', groupName:'过程判读'} };
    newRuleId.current = rule.rule_id;
    writeReferencedGroups(groups, monitoring.guardRecords, sources, rule);
    setSelectedRuleId(rule.rule_id);
  };

  const commitRule = (rule: Json) => {
    if (latest.current !== spec || rule.rule_id !== activeRuleId) return;
    const next = materializeRules().groups.map(group => {
      const rules: Json[] = Array.isArray(group.rules) ? group.rules : [];
      return {...group, rules: rules.map(r => r.rule_id === rule.rule_id ? rule : r)};
    });
    writeReferencedGroups(next, monitoring.guardRecords, asJson(snapshot.sourceByRule), rule);
  };

  const addReferencedRules = (picked: PickedMonitorRule[]) => {
    setRulePickerOpen(false);
    if (!picked.length) return;
    const { groups } = materializeRules();
    const first = groups[0];
    const nextRules = [...(Array.isArray(first.rules) ? first.rules.map(asJson) : [])];
    const nextSources: Json = { ...asJson(snapshot.sourceByRule) };
    for (const item of picked) {
      const ruleId = String(item.rule.rule_id);
      nextRules.push(item.rule);
      nextSources[ruleId] = {
        profileId: item.sourceProfileId,
        profileName: item.sourceProfileName,
        groupName: item.sourceGroupName,
      };
    }
    const nextGroups = [{ ...first, rules: nextRules }, ...groups.slice(1)];
    writeReferencedGroups(nextGroups, monitoring.guardRecords, nextSources);
    setSelectedRuleId(String(picked[0].rule.rule_id));
    setShowMonitor(true);
  };

  const removeReferencedRule = (ruleId: string) => {
    const { groups } = materializeRules();
    const idx = monitoring.rules.findIndex(r => r.id === ruleId);
    const nextGroups = groups.map(group => ({
      ...group,
      rules: Array.isArray(group.rules) ? group.rules.filter(r => asJson(r).rule_id !== ruleId) : [],
    }));
    const nextSources: Json = { ...asJson(snapshot.sourceByRule) };
    delete nextSources[ruleId];
    const nextRules = monitoring.rules.filter(r => r.id !== ruleId);
    writeReferencedGroups(nextGroups, monitoring.guardRecords.filter(g => g.rule_id !== ruleId), nextSources);
    setSelectedRuleId(nextRules[Math.min(Math.max(idx, 0), nextRules.length - 1)]?.id ?? '');
  };

  const reorderReferencedRule = (fromId: string, toIndex: number) => {
    if (!fromId) return;
    const { groups } = materializeRules();
    const flat = groups.flatMap(g => Array.isArray(g.rules) ? g.rules.map(asJson) : []);
    const fromIdx = flat.findIndex(r => r.rule_id === fromId);
    if (fromIdx < 0) return;
    const clamped = Math.max(0, Math.min(toIndex, flat.length - 1));
    if (fromIdx === clamped) return;
    const nextFlat = move(flat, fromIdx, clamped);
    writeReferencedGroups([{ group_id: groups[0]?.group_id ?? 'referenced-rules', name: groups[0]?.name ?? '过程判读', rules: nextFlat }]);
  };

  const moveReferencedRule = (ruleId: string, delta: number) => {
    const idx = monitoring.rules.findIndex(r => r.id === ruleId);
    const nextIdx = idx + delta;
    if (idx < 0 || nextIdx < 0 || nextIdx >= monitoring.rules.length) return;
    reorderReferencedRule(ruleId, nextIdx);
  };
  const updateReport = (ruleId: string, report: ReportOptions) => patch({ monitoring_snapshot: {
    ...snapshot, reportByRule: { ...asJson(snapshot.reportByRule), [ruleId]: report },
  } });
  return <section ref={editor} className="vt-test-stage" aria-label="细则编制" aria-busy={busy}>
    <div className="vt-test-author-bar" role="group" aria-label="细则工具栏">
      <div className="vt-test-author-name">
        <button type="button" className="vt-test-list-toggle" aria-expanded={listOpen} aria-label="测试细则列表"
          title={listOpen ? '收起测试细则列表' : '展开测试细则列表'} onClick={() => {
            if (listCollapsed) expandList?.();
            setDrawer(listOpen ? null : 'list');
          }}>
          <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
            <rect x="2" y="3" width="16" height="14" rx="2"/><path d="M7 3v14M10 7h5m-5 3h5m-5 3h3"/>
          </svg>细则列表
        </button>
        <input aria-label="细则名称" placeholder="输入细则名称" value={spec.name} disabled={busy} onChange={event => patch({ name: event.target.value })}/>
        <span title={dirty ? '有未保存的修改' : undefined}><Status value={dirty ? 'DRAFT' : published ? 'APPROVED' : spec.review_status}/>{dirty && ' *'}</span>
      </div>
      <div role="group" aria-label="配置">
        <button className="vt-command-toggle" aria-expanded={inserting} disabled={busy || adding}
          title="协议指令与 BIN 指令" onClick={inserting ? closeLibrary : () => setDrawer('library')}>指令库</button>
        <button aria-expanded={showMonitor} disabled={busy} title={monitoring.profileLabel || '编制过程判读规则'}
          onClick={() => setShowMonitor(!showMonitor)}>过程判读{monitoring.rules.length > 0 ? ' ✓' : ''}</button>
        <details className="vt-test-file-menu" onBlur={event => {
          if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
        }} onKeyDown={event => { if (event.key === 'Escape') event.currentTarget.open = false; }}>
          <summary>文件</summary>
          <div>
            <label>自定义版本<input aria-label="细则版本" value={spec.version} disabled={busy} onChange={event => patch({ version: event.target.value })}/></label>
            <button disabled={busy} onClick={event => { event.currentTarget.closest('details')!.open = false; onImport(); }}>导入细则…</button>
            <button disabled={busy} onClick={event => { event.currentTarget.closest('details')!.open = false; onRemove(); }}>删除草稿…</button>
          </div>
        </details>
      </div>
      <div className="vt-test-actions">
        <button onClick={onSave} disabled={busy || (!dirty && !!spec.revision) || !spec.name.trim()}>保存草稿</button>
        <button className="vt-test-primary" onClick={onReview} title={missingEnd ? '请先配置结束步的遥测条件' : undefined}
          disabled={busy || !!waiting || !spec.name.trim() || (!steps.length && !pure) || missingEnd}>{published && !dirty ? '查看发布版' : '送审'}</button>
      </div>
    </div>
    {resources.routeError && <p role="alert" className="vt-test-inline-alert">
      指令接口与封装读取失败，{resources.routeError}
      <button type="button" disabled={busy} onClick={() => resources.refreshFiles?.()}>重新加载</button>
    </p>}
    {(problem || referenceWarning) && <p role="alert" className="vt-test-inline-alert">{problem || referenceWarning}</p>}
    <div className="vt-test-author-workspace" onDragEnd={() => markDrop()}>
    <div className="vt-test-edit-layout" data-has-detail={showMonitor || atEnd || steps.length > 0}
      data-dropping={dropAt !== undefined} data-append={dropAt === steps.length}
      onDragOver={event => {
        if (!hasCommandDrag(event.dataTransfer)) return;
        event.preventDefault();
        const { card, at } = dropZone(event);
        const valid = !busy && !adding && (!!card || at !== undefined);
        event.dataTransfer.dropEffect = valid ? 'copy' : 'none';
        if (valid) markDrop(card, at); else markDrop();
      }}
      onDragLeave={event => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) markDrop();
      }}
      onDrop={event => {
        markDrop();
        if (!hasCommandDrag(event.dataTransfer)) return;
        event.preventDefault();
        event.stopPropagation();
        if (busy || adding) return;
        const { card, at } = dropZone(event);
        if (!card && at === undefined) return;
        const ref = readCommandDrag(event.dataTransfer, spec.model_id);
        if (!ref) return setProblem('请拖入当前型号下的遥控协议、指令或 BIN 文件。');
        const item = ref.kind === 'bin' ? choices(resources.bins).find(entry => entry.row.id === ref.resourceId)
          : ref.kind === 'command' ? choices(catalog.rows).find(entry =>
            entry.protocolResourceId === ref.resourceId && entry.row.id === ref.commandId) : undefined;
        if (item) {
          if (card) assign(item, card);
          else insertCommands([item], at);
        } else if (at !== undefined && (ref.kind === 'protocol' || (ref.kind === 'command' && ref.resourceId !== protocol?.id))) {
          void addExternalProtocol(ref, at);
        } else setProblem('请从当前型号的指令库中选择一条有效指令。');
      }}>
      <div className="vt-test-step-column">
        <div className="vt-author-left-tabs" role="tablist" aria-label="编制视图">
          <button type="button" role="tab" aria-selected={!showMonitor} onClick={() => setShowMonitor(false)}>
            执行步骤 <small>{selecting ? '已选 ' + group.ids.size + ' / ' : ''}{steps.length}</small>
          </button>
          <button type="button" role="tab" aria-selected={showMonitor} onClick={() => setShowMonitor(true)}>
            过程判读 <small>{monitoring.rules.length}</small>
          </button>
        </div>
        {!showMonitor ? <>
          <div className="vt-test-step-tools" role="group" aria-label="编辑步骤">
            <button disabled={busy || adding} onClick={() => insert()}>插入步骤</button>
            <button className="vt-batch-commands" aria-label="批量插入指令" title="批量插入指令" aria-haspopup="dialog"
              disabled={busy || adding} onClick={() => setBatchOpen(true)}>
              <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" aria-hidden="true">
                <path d="M3 4h14M3 9h8M3 14h5M15 10v8m-4-4h8"/>
              </svg>
            </button>
            <button disabled={busy || adding || !selected} onClick={duplicate}>复制</button>
            <button disabled={busy || adding || !selected} onClick={remove}>删除</button>
            <button disabled={busy || adding || !canMoveUp} aria-label="上移步骤" title="上移步骤" onClick={() => reorder(-1)}>↑</button>
            <button disabled={busy || adding || !canMoveDown} aria-label="下移步骤" title="下移步骤" onClick={() => reorder(1)}>↓</button>
          </div>
          <fieldset className="vt-test-step-rows" disabled={busy || adding}
            onDragOver={event => {
              if (!draggedStepId || busy || adding) return;
              event.preventDefault();
              event.stopPropagation();
              event.dataTransfer.dropEffect = 'move';
              markDrop(undefined, dropIndex(event));
            }}
            onDragLeave={event => {
              if (draggedStepId && (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget))) markDrop();
            }}
            onDrop={event => {
              if (!draggedStepId) return;
              event.preventDefault();
              event.stopPropagation();
              markDrop();
              setDraggedStepId('');
              if (group.ids.has(draggedStepId)) applySteps(dropSteps(steps, group, dropIndex(event)));
            }}>
            {steps.length ? <ol className="vt-test-step-list" aria-label="步骤列表" {...blankMenuProps}>{steps.map((step, index) => (
              <li key={step.step_id} data-insert-index={index} data-insert={dropAt === index}>
                <button type="button" className="vt-test-step-select" data-selected={group.ids.has(step.step_id)}
                title="单击编辑，Ctrl 逐项多选，Shift 连续选择"
                aria-pressed={group.ids.has(step.step_id)} aria-current={index === selectedIndex ? 'step' : undefined}
                aria-haspopup="menu" aria-expanded={!stepMenu?.blank && stepMenu?.stepId === step.step_id}
                onContextMenu={event => {
                  event.preventDefault();
                  event.stopPropagation();
                  showStepMenu(step, event.currentTarget, event.clientX, event.clientY);
                }}
                onKeyDown={event => {
                  if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
                  event.preventDefault();
                  const rect = event.currentTarget.getBoundingClientRect();
                  showStepMenu(step, event.currentTarget, rect.left + 20, rect.bottom);
                }}
                onMouseDown={event => {
                  if (event.button !== 0 || !isStepGesture(event)) return;
                  // Keep a modifier-click on any part of the draggable row
                  // from starting a native drag or selecting text.
                  event.preventDefault();
                  event.stopPropagation();
                  event.currentTarget.focus({ preventScroll: true });
                }}
                draggable={!busy && !adding} onDragStart={event => {
                  if (isStepGesture(event)) { event.preventDefault(); return; }
                  event.dataTransfer.setData('text/plain', step.step_id);
                  event.dataTransfer.effectAllowed = 'move';
                  if (!group.ids.has(step.step_id)) setSelectedId(step.step_id);
                  setDraggedStepId(step.step_id);
                }} onDragEnd={() => { setDraggedStepId(''); markDrop(); }} onClick={event => {
                  event.preventDefault();
                  event.stopPropagation();
                  setCopyNote('');
                  const next = pickAuthorStep(steps, !atEnd && (matchesEditor || current) ? group : undefined, step.step_id, event);
                  chooseSteps(next.value, next.selecting);
                }}>
                <span className="vt-test-step-index">{step.sequence}</span><span><strong>{step.step_name || '未命名步骤'}</strong><small>{stepKinds[step.step_kind]}
                  {resources.binDiagnostics?.byStep.get(step.step_id)?.map((issue, n) =>
                    <span key={n} className="vt-bin-issue" data-tone={issue.kind === 'changed' ? 'warn' : 'bad'}
                      title={issue.label + ' · ' + issue.message}> · {issue.kind === 'changed' ? '内容变化' : issue.kind === 'missing' ? '文件缺失' : '引用异常'}</span>)}
                </small></span>
              </button></li>
            ))}</ol> : <div className="vt-test-empty-list" role="group" aria-label="步骤列表" {...blankMenuProps}><Empty title="细则还没有步骤" actions={<><button onClick={() => setBatchOpen(true)}>选择遥控指令</button><button onClick={() => insert('VERDICT')}>添加判读步骤</button></>}>可将遥控协议、单条指令或 BIN 文件拖到这里。</Empty></div>}
          </fieldset>
          <button type="button" className="vt-end-row" aria-current={atEnd ? 'step' : undefined} disabled={busy || adding}
            data-incomplete={missingEnd} title={describeEnd(end)}
            onClick={() => {
              (select ?? setFallbackId)('');
              setEditingEnd(true); setStepMenu(undefined); setCopyNote(''); setPicked(undefined);
            }}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
              <path d="M3 15V2c3-3 6 3 10 0v7c-4 3-7-3-10 0"/>
            </svg>
            <strong>结束步</strong><span>{describeEnd(end)}</span>
          </button>
        </> : <>
          <div className="vt-test-step-tools" role="group" aria-label="编辑过程判读">
            <button type="button" disabled={busy || adding} onClick={createRule}>+ 新建</button>
            <button disabled={busy || missingProfile} onClick={() => setRulePickerOpen(true)}>引用…</button>
            <button disabled={busy || !activeRule} onClick={() => activeRule && removeReferencedRule(activeRule.id)}>移除</button>
            <button disabled={busy || activeRuleIndex < 1} aria-label="上移规则" title="上移规则" onClick={() => activeRule && moveReferencedRule(activeRule.id, -1)}>↑</button>
            <button disabled={busy || !activeRule || activeRuleIndex >= monitoring.rules.length - 1} aria-label="下移规则" title="下移规则" onClick={() => activeRule && moveReferencedRule(activeRule.id, 1)}>↓</button>
          </div>
          <fieldset className="vt-test-step-rows" disabled={busy || adding}>
            {monitoring.rules.length ? (
              <ol className="vt-test-step-list" aria-label="过程判读规则列表">
                {monitoring.rules.map((rule, index) => {
                  return <li key={rule.id}
                    data-drop-pos={ruleDropPos?.index === index ? ruleDropPos.pos : undefined}
                    onDragOver={event => {
                      if (!draggedRuleId) return;
                      event.preventDefault();
                      const rect = event.currentTarget.getBoundingClientRect();
                      const pos = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
                      if (ruleDropPos?.index !== index || ruleDropPos.pos !== pos) setRuleDropPos({ index, pos });
                    }}
                    onDrop={event => {
                      if (!draggedRuleId) return;
                      event.preventDefault();
                      const from = monitoring.rules.findIndex(r => r.id === draggedRuleId);
                      const pos = ruleDropPos?.index === index ? ruleDropPos.pos : 'after';
                      let targetIdx = pos === 'after' ? index + 1 : index;
                      if (from < targetIdx) targetIdx -= 1;
                      const id = draggedRuleId;
                      setDraggedRuleId('');
                      setRuleDropPos(undefined);
                      reorderReferencedRule(id, targetIdx);
                    }}>
                    <button type="button" className="vt-test-step-select"
                      ref={rule.id === activeRuleId ? selectedRuleRow : undefined} data-rule-id={rule.id}
                      data-selected={rule.id === activeRuleId}
                      draggable={!busy && !adding}
                      onDragStart={event => {
                        event.dataTransfer.setData('text/plain', rule.id);
                        event.dataTransfer.effectAllowed = 'move';
                        setDraggedRuleId(rule.id);
                      }}
                      onDragEnd={() => { setDraggedRuleId(''); setRuleDropPos(undefined); }}
                      onClick={() => setSelectedRuleId(rule.id)}>
                      <span className="vt-test-step-index">{index + 1}</span>
                      <span>
                        <strong>{rule.name || '未命名规则'}</strong>
                        <small>{REQ_LABELS[rule.requirement] ?? rule.requirement}{rule.requirement !== 'RECORD_CHANGES' ? ` · ${ACTION_LABELS[rule.action] ?? rule.action}` : ''}</small>
                      </span>
                    </button>
                  </li>;
                })}
              </ol>
            ) : (
              <div className="vt-test-empty-list" style={{ alignItems: 'center', justifyContent: 'center', padding: 16 }}>
                <span>暂无过程判读规则</span>
              </div>
            )}
          </fieldset>
        </>}
      </div>
      <AuthoringDivider/>
      <div className="vt-test-editor-pane">
        {showMonitor ? (
          <fieldset className="vt-test-step-config" disabled={busy || adding}>
            <ResourceFocus.Provider value={spec.model_id}>
            <GlobalMonitoring unplaced={0} busy={busy} monitoring={monitoring}
              warning={spec.telemetry_interruption_warning} browse={browse} onReportChange={updateReport}
              open={showMonitor} feedback={monitorFeedback} activeRuleId={activeRuleId}
              onOpenPicker={() => setRulePickerOpen(true)} onCreateRule={createRule} canReference={!missingProfile}
              onRemoveRule={removeReferencedRule}
              updateWarning={telemetry_interruption_warning => patch({ telemetry_interruption_warning })}
              onClose={() => setShowMonitor(false)}>
              {activeRule && <ProcessRuleEditor
                key={spec.specification_id + '/' + activeRule.id}
                existing={activeRule} definitions={definitions} remoteTelemetry={remoteTelemetry}
                nameRef={ruleName} onSaveDraft={onSave} commit={commitRule}/>}
            </GlobalMonitoring>
            </ResourceFocus.Provider>
          </fieldset>
        ) : atEnd ? (
          <fieldset className="vt-test-step-config" disabled={busy || adding}>
            <ResourceFocus.Provider value={spec.model_id}>
              <EndStep key={spec.specification_id} value={end} pure={pure} definitions={definitions} browse={browse}
                validate={resources.validateCriterion} update={end_strategy => patch({end_strategy, endStrategy:undefined})}/>
            </ResourceFocus.Provider>
          </fieldset>
        ) : selecting && selected ? (
          <div className="vt-test-step-config">
            <section className="vt-test-inspector" aria-label="已选步骤">
              <header><strong role="status">已选 {group.ids.size} 个步骤</strong></header>
              <div className="vt-test-inspector-body">
                <div className="vt-test-hint">使用左侧工具栏或右键菜单批量操作。单击一个步骤可返回编辑。</div>
                <table className="vt-test-table">
                  <thead><tr><th>序号</th><th>步骤名称</th><th>步型</th></tr></thead>
                  <tbody>{steps.filter(step => group.ids.has(step.step_id)).map(step =>
                    <tr key={step.step_id}><td>{step.sequence}</td><td>{step.step_name || '未命名步骤'}</td><td>{stepKinds[step.step_kind]}</td></tr>
                  )}</tbody>
                </table>
              </div>
            </section>
          </div>
        ) : selected ? <fieldset className="vt-test-step-config" disabled={busy || adding}><ResourceFocus.Provider value={spec.model_id}><StepEditor key={JSON.stringify([spec.specification_id, selected.step_id])} step={selected} update={edit} resources={{ ...resources, protocols, catalog, commandActions, stepTargets: steps.slice(selectedIndex + 1).map(step => ({ id: step.step_id, label: step.sequence + '. ' + (step.step_name || stepKinds[step.step_kind]) })) }} definitions={definitions}
          browse={browse}/></ResourceFocus.Provider></fieldset>
          : steps.length > 0 && <Empty title="未选中步骤">单击编辑，按住 Ctrl 逐项选择，按住 Shift 选择连续步骤。</Empty>}
        {eventLog}
      </div>
    </div>
    {rulePickerOpen && !busy && !adding && (
      <MonitorRulePickerDialog profiles={monitorProfiles} existingIds={allRuleIds}
        loading={monitorLoading} feedback={monitorFeedback}
        onConfirm={addReferencedRules} onClose={() => setRulePickerOpen(false)}/>
    )}
    {batchOpen && !busy && !adding && (selecting || selected?.step_kind !== 'COMMAND') &&
      <CommandDialog resources={{ ...resources, protocols, catalog, commandActions }} close={commandActions.closeToolbar}/>}
    {stepMenu && !busy && !adding && (stepMenu.blank || selected?.step_id === stepMenu.stepId) &&
      <StepContextMenu target={stepMenu} index={selectedIndex} count={steps.length} close={closeStepMenu}
        selectedCount={group.ids.size} canMoveUp={canMoveUp} canMoveDown={canMoveDown}
        insertAt={(at, kind = 'TEXT') => insert(kind, at)} duplicate={duplicate} remove={remove} reorder={reorder}/>}
    {inserting && <CommandDrawer modelId={spec.model_id} resources={{ ...resources, protocols, catalog }} busy={busy || adding}
      protocol={protocol} selectProtocol={chooseProtocol} close={closeLibrary}
      insertStep={item => insertCommands([item])} fill={assign}
      pinned={pinned} togglePin={() => { setDrawer('library'); setLibraryPin(!pinned); }}/>}
    </div>
    <footer className="vt-test-footer">{copyNote && <span role="status">{copyNote}</span>}{adding && <span role="status">正在读取指令… </span>}{steps.length} 个步骤 <span>{steps.filter(step => step.require_manual_confirm).length} 个需人工确认</span></footer>
  </section>;
}
