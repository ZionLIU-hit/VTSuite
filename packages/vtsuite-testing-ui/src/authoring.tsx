import {Dialog} from './components.js';
import {PhaseOutline, PhaseEditor, PhaseTemplates, RuleScope, phaseOptions, type TemplateCall} from './phase-outline.js';
import {applyPhaseRuleBinding, createTestPhase, readPhaseBindings, syncStepsWithPhases, type PhaseRuleBinding} from './model.js';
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
import { hasVerdict, ACTION_LABELS, companionMonitoring, GlobalMonitoring, REQ_LABELS } from './companion-monitoring.js';
import { MonitorRulePickerDialog, type PickedMonitorRule } from './monitor-rule-picker.js';
import { changeProcessRules, type RuleAction } from './rule-selection.js';
import { AuthorGroupDialog, GroupHeader, type AuthorGroup, type GroupAction } from './author-groups.js';
import { processRuleGroups, changeRuleGroups, ungroupedRuleId } from './rule-groups.js';
import { canGroupSteps, createStepGroup, dissolveStepGroup, moveStepGroup, moveToStepGroup, renameStepGroup, stepGroups,
  dropGroupedSteps as dropSteps, duplicateGroupedSteps as duplicateSteps, moveGroupedSteps as moveSteps } from './step-groups.js';
import { isStepGesture, pickAuthorRow, removeSteps, singleStep, stepReferenceWarning, type StepSelection } from './step-selection.js';
import { StepContextMenu, type StepMenuTarget } from './step-context-menu.js';
import { StepEditor, type EditorResources, type TelemetryPicker } from './step-editor.js';
import { AiBadge, AiEvidenceCard, AiSummaryPill } from './ai-provenance-ui.js';
import { aiItemOf, asJson, makeStep, markAiItemReviewed, markAllAiReviewed, stepKinds, withSteps, type Json, type Payload, type Specification, type Step, type StepKind } from './model.js';

const pinKey = 'vtsuite.testing.command-drawer.pinned';
function readDrawerPin() {
  try { return localStorage.getItem(pinKey) === '1'; }
  catch { return false; }
}

export function Authoring({ templateCall, setListHidden, listCollapsed, expandList, specification, published, target, dirty, busy, onUpdate, onSave, onNew, onImport, onReview, onRemove, definitions, resources, browse, selection, select, loadMonitoringProfiles, browseRule, showMonitor: controlledMonitor, onShowMonitor }: {
  templateCall?: TemplateCall;
  setListHidden?(hidden: boolean): void; listCollapsed?: boolean; expandList?(): void;
  specification?: Specification; published?: boolean; target?: ReviewTarget; dirty: boolean; busy: boolean;
  onUpdate(spec: Specification): void; onSave(): void; onNew(): void; onImport(): void; onReview(): void; onRemove(): void;
  definitions: Json[]; resources: EditorResources; browse?: TelemetryPicker; selection?: string; select?(id: string): void;
  loadMonitoringProfiles(): Promise<Json[]>;
  browseRule?: React.ComponentProps<typeof ProcessRuleEditor>['browseRule'];
  showMonitor?: boolean; onShowMonitor?(open: boolean): void;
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
  // Presentation only: opening an older draft must not synthesize phases or step groups.
  const [outline,setOutline]=useState(()=>!!specification?.phases?.length ||
    !(specification?.revision || specification?.steps.length || specification?.monitoring_snapshot));
  const [phaseId,setPhaseId]=useState('');
  const [templateScope,setTemplateScope]=useState<string>();
  const [onlyAi, setOnlyAi] = useState(false);
  useEffect(()=>{setPhaseId('');setTemplateScope(undefined);setOnlyAi(false)},[specification?.specification_id,target]);
  const [editingEnd, setEditingEnd] = useState(false);
  const atEnd = editingEnd && !target;
  const matchesEditor = picked && picked.specId === specification?.specification_id &&
    picked.value.active === requested && (!requested || current) && !target;
  const group = atEnd ? singleStep('') : matchesEditor ? picked.value : singleStep((current ?? steps[0])?.step_id ?? '');
  const selecting = !atEnd && matchesEditor && picked.selecting;
  const chooseSteps = (value: StepSelection, multi = value.ids.size > 1) => {
    setPhaseId(''); setShowMonitor(false);
    setEditingEnd(false);
    setPicked({ specId: specification?.specification_id ?? '', value, selecting: multi });
    (select ?? setFallbackId)(value.active);
  };
  const [copyNote, setCopyNote] = useState('');
  const setSelectedId = (id: string) => { setCopyNote(''); chooseSteps(singleStep(id)); };
  const [stepMenu, setStepMenu] = useState<StepMenuTarget>();
  const [groupDialog, setGroupDialog] = useState<{id?:string}>();
  const [folded, setFolded] = useState<Set<string>>(new Set());
  useEffect(() => { setFolded(new Set()); setGroupDialog(undefined); }, [specification?.specification_id]);
  const closeStepMenu = React.useCallback(() => setStepMenu(undefined), []);
  const [draggedRowId, setDraggedRowId] = useState('');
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
  const [problem, setProblem] = useState('');
  useEffect(() => { setProblem(''); }, [stepId]);
  const pending = useRef<AbortController>();
  const latest = useRef(specification);
  latest.current = specification;
  useEffect(() => {
    setStepMenu(undefined);
    setEditingEnd(false); setPicked(undefined); setDraggedRowId(''); setCopyNote('');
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
  const [pickedRules, setPickedRules] = useState<{ value: StepSelection; selecting: boolean }>();
  const chooseRules = (value: StepSelection, selecting = value.ids.size > 1) => setPickedRules({ value, selecting });
  const selectedRuleId = pickedRules?.value.active ?? '';
  useEffect(() => { setGroupDialog(undefined); }, [showMonitor, busy, adding]);
  const menuId = showMonitor ? selectedRuleId : stepId;
  useEffect(() => {
    if (busy || adding) setBatchOpen(false);
    if (stepMenu && (busy || adding || (!stepMenu.blank && menuId !== stepMenu.stepId) || !stepMenu.trigger.isConnected))
      setStepMenu(undefined);
  }, [stepMenu, busy, adding, menuId, specification, showMonitor]);
  React.useLayoutEffect(() => { setDraggedRowId(''); setDropAt(undefined); }, [showMonitor]);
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
  const [referencePhase,setReferencePhase]=useState('');
  const snapshot = asJson(specification?.monitoring_snapshot);
  const loadMonitor = showMonitor || rulePickerOpen || !!(snapshot.profile_id ?? snapshot.profileId);
  useEffect(() => { setMonitorProfiles([]); }, [loadMonitoringProfiles]);
  useEffect(() => { setFallbackId(''); setPickedRules(undefined); setRulePickerOpen(false); newRuleId.current = ''; }, [specification?.specification_id]);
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
  const focused=outline&&!target&&spec.phases?.find(p=>p.phase_id===phaseId);
  const bindings=readPhaseBindings(snapshot);
  const bindingFor=(ruleId:string)=>bindings[ruleId];
  const pickPhase=(id:string)=>{setPhaseId(id);setEditingEnd(false);setShowMonitor(false);setStepMenu(undefined)};
  const pickRule=(id:string)=>{setPhaseId('');setEditingEnd(false);setShowMonitor(true);chooseRules(singleStep(id))};
  const groupSelection=()=>{
    const next=createTestPhase(spec.phases??[]);
    const mapped=steps.map(s=>group.ids.has(s.step_id)?{...s,phase_id:next.phase.phase_id}:s);
    onUpdate({...spec,phases:next.phases,steps:syncStepsWithPhases(mapped,next.phases)});
    setOutline(true);setPicked(undefined);pickPhase(next.phase.phase_id);
  };
  const addPhaseStep=(id:string,kind:StepKind)=>{
    const step=makeStep(kind);if(id)step.phase_id=id;
    onUpdate(withSteps(spec,[...steps,step]));setSelectedId(step.step_id);
  };
  const selectedIndex = steps.findIndex(step => step.step_id === stepId);
  const canMoveUp = steps.some((step, i) => i > 0 && group.ids.has(step.step_id) && !group.ids.has(steps[i - 1].step_id));
  const canMoveDown = steps.some((step, i) => i + 1 < steps.length && group.ids.has(step.step_id) && !group.ids.has(steps[i + 1].step_id));
  const selected = focused ? undefined : steps[selectedIndex];
  const edit = (step: Step) => {
    onUpdate(markAiItemReviewed(withSteps(spec, steps.map(item => item.step_id === step.step_id ? step : item)), step.step_id, true));
  };
  const showBlankMenu = (trigger: HTMLElement, x: number, y: number) => {
    if (busy || adding || draggedRowId) return;
    setStepMenu({ stepId: menuId, blank: true, x, y, trigger });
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
  const insert = (kind: StepKind = 'TEXT', at = selectedIndex < 0 ? steps.length : selectedIndex + 1) => {
    const step = makeStep(kind);
    if (selected?.phase_id) step.phase_id=selected.phase_id;
    onUpdate(withSteps(spec, [...steps.slice(0, at), step, ...steps.slice(at)]));
    setSelectedId(step.step_id);
  };
  const retainProtocol = (file?: string) => {
    // Keep a manually selected source available after the picker closes.
    if (file && !resources.loadedProtocols?.length && !commandProtocol) chooseProtocol(file);
  };
  const commitSteps = (batch: Step[], at: number) => {
    setProblem('');
    const owner=focused?focused.phase_id:steps[at]?.phase_id??selected?.phase_id;
    if(owner)batch=batch.map(step=>({...step,phase_id:owner}));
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
      if (!read || resources.fileError) throw new Error(resources.fileError || '遥控服务不可用，无法读取指令。');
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
    if (!row) return showMonitor ? monitoring.rules.length : steps.length;
    const rect = row.getBoundingClientRect();
    const index = Number(row.dataset.insertIndex);
    return event.clientY < rect.top + rect.height / 2 ? index : Number(row.dataset.after ?? index + 1);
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
    if (target.closest('.vt-test-step-rows,.vt-phase-tree')) return { at: dropIndex(event) };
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
  const allRuleIds = new Set(monitoring.rules.map(r => r.id));
  const currentRules = pickedRules && [...pickedRules.value.ids].every(id => allRuleIds.has(id)) ? pickedRules : undefined;
  const ruleGroup = currentRules?.value ?? singleStep(monitoring.rules[0]?.id ?? '');
  const selectingRules = !!currentRules?.selecting;
  const activeRuleId = ruleGroup.active;
  const activeRuleIndex = monitoring.rules.findIndex(rule => rule.id === activeRuleId);
  const activeRule = monitoring.rules[activeRuleIndex];
  const ruleUp = monitoring.rules.some((r, i, rows) => i > 0 && ruleGroup.ids.has(r.id) && !ruleGroup.ids.has(rows[i - 1].id));
  const ruleDown = monitoring.rules.some((r, i, rows) => i + 1 < rows.length && ruleGroup.ids.has(r.id) && !ruleGroup.ids.has(rows[i + 1].id));
  const missingProfile = !!(snapshot.profile_id ?? snapshot.profileId) && !snapshot.profile &&
    !monitorProfiles.some(p => p.profile_id === (snapshot.profile_id ?? snapshot.profileId));
  const end = specificationEnd(spec, snapshot.profile ? snapshot : {
    profile: monitorProfiles.find(p => p.profile_id === (snapshot.profile_id ?? snapshot.profileId)),
  });
  const autonomous = spec.phases?.some(p=>p.enter?.mode==='CONDITION'||p.exit?.mode==='CONDITION'||p.exit?.mode==='DURATION');
  const pure = !steps.length && monitoring.rules.some(rule => rule.enabled);
  const missingEnd = end.mode === 'UNTIL_CONDITION' && !end.criteriaGroup?.atoms?.length;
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

  const writeReferencedGroups = (nextGroups: Json[], nextGuards = monitoring.guardRecords, nextSources = asJson(snapshot.sourceByRule), updatedRule?: Json, nextReports = asJson(snapshot.reportByRule), nextBindings:Json=bindings, reviewedRuleId?: string) => {
    const existing = asJson(snapshot.profile);
    const ids = new Set(nextGroups.flatMap(g => Array.isArray(g.rules) ? g.rules.map((r: Json) => r.rule_id) : []));
    if (!snapshot.profile && (snapshot.profile_id || snapshot.profileId)) {
      nextSources = {...nextSources};
      for (const rule of monitoring.rules) {
        if (nextSources[rule.id] || !ids.has(rule.id)) continue;
        nextSources[rule.id] = {profileId:snapshot.profile_id ?? snapshot.profileId, profileName:rule.sourceName, groupName:rule.groupName};
      }
    }
    const reports = Object.fromEntries(Object.entries(nextReports).filter(([id]) => ids.has(id)));
    if (updatedRule) reports[String(updatedRule.rule_id)] = updatedRule.report ?? {};
    const remaining = nextGroups.some(g => Array.isArray(g.rules) && g.rules.length > 0);
    const nextSpec: Specification = {
      ...spec,
      monitoring_snapshot: remaining
        ? {
            ...snapshot,
            profile_id: undefined,
            profileId: undefined,
            phaseBindings: Object.fromEntries(Object.entries(nextBindings).filter(([id])=>ids.has(id))),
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
              groups: nextGroups.map(g=>({...g,rules:(g.rules as Json[]).map(r=>applyPhaseRuleBinding(r,nextBindings[String(r.rule_id)] as PhaseRuleBinding|undefined))})),
            },
          }
        : { ...snapshot, profile_id: undefined, profileId: undefined, profile: undefined, phaseBindings: undefined, sourceByRule: undefined, reportByRule: undefined, step_scoped_guards: [] },
    };
    onUpdate(reviewedRuleId ? markAiItemReviewed(nextSpec, reviewedRuleId, true) : nextSpec);
  };

  const createRule = (before = false, owner='') => {
    if (busy || adding || latest.current !== spec) return;
    if (missingProfile) {
      setMonitorFeedback(monitorLoading ? '正在读取原判读准则，请稍后重试。' : '未找到原判读准则，请先恢复引用。');
      return;
    }
    const { groups, rule } = insertProcessRule(materializeRules().groups, activeRuleId || monitoring.rules.at(-1)?.id || '', before);
    if (owner) rule.judgement_interval.requirement = 'HOLD';
    const sources = { ...asJson(snapshot.sourceByRule), [rule.rule_id]: {profileName:'本细则', groupName:'过程判读'} };
    newRuleId.current = rule.rule_id;
    const next=owner?{...bindings,[rule.rule_id]:{phase_id:owner,end_mode:'PHASE_END'}}:bindings;
    writeReferencedGroups(groups,monitoring.guardRecords,sources,rule,undefined,next);
    pickRule(rule.rule_id);
  };

  const changeScope=(binding?:PhaseRuleBinding)=>{
    if(!activeRule)return;
    const next={...bindings};
    if(binding)next[activeRuleId]=binding;else delete next[activeRuleId];
    writeReferencedGroups(materializeRules().groups,monitoring.guardRecords.filter(g=>!binding||g.rule_id!==activeRuleId),undefined,undefined,undefined,next,activeRuleId);
  };
  const commitRule = (rule: Json) => {
    if (latest.current !== spec || rule.rule_id !== activeRuleId) return;
    const next = materializeRules().groups.map(group => {
      const rules: Json[] = Array.isArray(group.rules) ? group.rules : [];
      return {...group, rules: rules.map(r => r.rule_id === rule.rule_id ? rule : r)};
    });
    writeReferencedGroups(next, monitoring.guardRecords, asJson(snapshot.sourceByRule), rule, undefined, bindings, String(rule.rule_id));
  };

  const addReferencedRules = (picked: PickedMonitorRule[]) => {
    setRulePickerOpen(false);
    if (!picked.length) return;
    const { groups } = materializeRules();
    const first = groups.find(g => Array.isArray(g.rules) && g.rules.some((r:Json)=>r.rule_id === activeRuleId)) ?? groups[0];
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
    const nextGroups = groups.map(g => g === first ? { ...first, rules: nextRules } : g);
    const mapped:Json={...bindings};
    if(referencePhase)for(const item of picked)mapped[String(item.rule.rule_id)]={phase_id:referencePhase,end_mode:'PHASE_END'};
    writeReferencedGroups(nextGroups, monitoring.guardRecords, nextSources,undefined,undefined,mapped);
    setReferencePhase('');
    pickRule(String(picked[0].rule.rule_id));
    setShowMonitor(true);
  };

  const applyRules = (action: RuleAction) => {
    if (busy || adding || missingProfile || latest.current !== spec) return;
    const next = changeProcessRules(materializeRules().groups, monitoring.rules, ruleGroup, action, snapshot, monitoring.guardRecords);
    if (!next) return;
    writeReferencedGroups(next.groups, next.guards, next.sources, undefined, next.reports, next.bindings);
    chooseRules(next.selection, action === 'delete' ? false : selectingRules || next.selection.ids.size > 1);
    requestAnimationFrame(() => selectedRuleRow.current?.scrollIntoView({ block: 'nearest' }));
  };
  const deleteRules = () => applyRules('delete');
  const copyRules = () => applyRules('copy');
  const moveRules = (direction: -1 | 1) => applyRules({ direction });

  // Both tabs use the same click, menu and drag gestures, but keep independent selections.
  const rowGroup = showMonitor ? ruleGroup : group;
  const chooseRows = showMonitor ? chooseRules : chooseSteps;
  const ruleIndex = new Map(monitoring.rules.map((r,i)=>[r.id,i]));
  const visibleGroups: AuthorGroup[] = showMonitor
    ? processRuleGroups(materializeRules().groups, monitoring.rules).flatMap((g,i,all) => {
        if (!g.grouped || !g.rules.length) return [];
        const ids = g.rules.map(r=>r.id);
        const start = ruleIndex.get(ids[0])!;
        return [{id:g.id,name:g.name,start,end:start+ids.length-1,ids,up:i>0,down:i+1<all.length}];
      })
    : stepGroups(steps).map(g=>({...g,up:g.start>0,down:g.end+1<steps.length}));
  const membership = new Map(visibleGroups.flatMap(g=>g.ids.map(id=>[id,g] as const)));
  const foldKey = (id:string) => (showMonitor?'rules/':'steps/')+id;
  const expandGroup = (id:string) => setFolded(prev=>{
    const next = new Set(prev); next.delete(foldKey(id)); return next;
  });
  const groupedRow = (id:string,index:number,children:React.ReactNode) => {
    const g = membership.get(id);
    const hidden = !!g && folded.has(foldKey(g.id));
    return <React.Fragment key={id}>
      {g?.start === index && <GroupHeader group={g} collapsed={hidden} insert={dropAt===index}
        count={g.ids.filter(key=>rowGroup.ids.has(key)).length} manage={()=>setGroupDialog({id:g.id})}
        toggle={()=>hidden ? expandGroup(g.id) : setFolded(prev=>new Set(prev).add(foldKey(g.id)))}/>}
      {!hidden && <li className={g?'vt-author-member':undefined} data-insert-index={index} data-insert={dropAt === index && g?.start!==index}>
        {children}
      </li>}
    </React.Fragment>;
  };
  const openGrouping = () => setGroupDialog({});
  const applyGrouping = (action:GroupAction) => {
    if (busy || adding || latest.current !== spec) return;
    if (action.kind === 'select') {
      const ids = visibleGroups.find(g=>g.id===action.groupId)?.ids;
      if (!ids?.length) return;
      expandGroup(action.groupId);
      chooseRows({active:ids[0],anchor:ids[0],ids:new Set(ids)});
    } else if (showMonitor) {
      if (missingProfile) return;
      const next = changeRuleGroups(materializeRules().groups, monitoring.rules, ruleGroup,
        action.kind==='move' && !action.groupId ? {...action,groupId:ungroupedRuleId} : action, snapshot);
      if (next) {
        writeReferencedGroups(next.groups, monitoring.guardRecords, next.sources);
        expandGroup(next.groupId);
      }
    } else {
      const next = action.kind==='create' ? createStepGroup(steps,group,action.name)
        : action.kind==='rename' ? renameStepGroup(steps,action.groupId,action.name)
        : action.kind==='dissolve' ? dissolveStepGroup(steps,action.groupId)
        : action.kind==='shift' ? moveStepGroup(steps,action.groupId,action.direction)
        : moveToStepGroup(steps,group,action.groupId);
      applySteps(next);
      if (action.kind==='move' || action.kind==='shift') expandGroup(action.groupId);
    }
    requestAnimationFrame(()=>editor.current?.querySelector('.vt-test-step-select[aria-current]')?.scrollIntoView({block:'nearest'}));
  };
  const groupButton = <button type="button" disabled={busy || adding || !rowGroup.ids.size || (showMonitor && missingProfile)}
    aria-haspopup="dialog" title="新建分组或移动选中项" onClick={openGrouping}>分组</button>;
  const showRowMenu = (id: string, trigger: HTMLButtonElement, x: number, y: number) => {
    if (busy || adding || draggedRowId) return;
    if (!rowGroup.ids.has(id)) chooseRows(singleStep(id));
    else chooseRows({ ...rowGroup, active: id }, showMonitor ? selectingRules : !!selecting);
    setStepMenu({ stepId: id, x, y, trigger });
  };
  const rowProps = (id: string): React.ButtonHTMLAttributes<HTMLButtonElement> => ({
    title: '单击编辑，Ctrl 逐项多选，Shift 连续选择',
    'aria-pressed': rowGroup.ids.has(id),
    'aria-current': rowGroup.active === id ? (showMonitor ? 'true' : 'step') : undefined,
    'aria-haspopup': 'menu',
    'aria-expanded': !stepMenu?.blank && stepMenu?.stepId === id,
    onContextMenu(event) {
      event.preventDefault();
      event.stopPropagation();
      showRowMenu(id, event.currentTarget, event.clientX, event.clientY);
    },
    onKeyDown(event) {
      if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      showRowMenu(id, event.currentTarget, rect.left + 20, rect.bottom);
    },
    onMouseDown(event) {
      if (event.button !== 0 || !isStepGesture(event)) return;
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.focus({ preventScroll: true });
    },
    draggable: !busy && !adding,
    onDragStart(event) {
      if (isStepGesture(event)) { event.preventDefault(); return; }
      event.dataTransfer.setData('text/plain', id);
      event.dataTransfer.effectAllowed = 'move';
      if (!rowGroup.ids.has(id)) chooseRows(singleStep(id));
      setDraggedRowId(id);
    },
    onDragEnd() { setDraggedRowId(''); markDrop(); },
    onClick(event) {
      event.preventDefault();
      event.stopPropagation();
      if (!showMonitor) setCopyNote('');
      const rows = showMonitor ? [...allRuleIds] : steps.map(step => step.step_id);
      const previous = showMonitor ? currentRules?.value : !atEnd && (matchesEditor || current) ? group : undefined;
      const next = pickAuthorRow(rows, previous, id, event);
      chooseRows(next.value, next.selecting);
    },
  });
  const listProps: React.FieldsetHTMLAttributes<HTMLFieldSetElement> = {
    className: 'vt-test-step-rows', disabled: busy || adding,
    onDragOver(event) {
      if (!draggedRowId || busy || adding) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'move';
      markDrop(undefined, dropIndex(event));
    },
    onDragLeave(event) {
      if (draggedRowId && (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget))) markDrop();
    },
    onDrop(event) {
      if (!draggedRowId) return;
      event.preventDefault();
      event.stopPropagation();
      markDrop();
      setDraggedRowId('');
      if (!rowGroup.ids.has(draggedRowId)) return;
      if (showMonitor) applyRules({ at: dropIndex(event) });
      else applySteps(dropSteps(steps, group, dropIndex(event)));
    },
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
        <AiSummaryPill spec={spec} onlyAi={onlyAi} onToggleOnlyAi={() => setOnlyAi(value => !value)}
          onReviewAll={() => onUpdate(markAllAiReviewed(spec))} busy={busy}/>
      </div>
      <div role="group" aria-label="配置">
        <button className="vt-command-toggle" aria-expanded={inserting} disabled={busy || adding}
          title="指令协议与 BIN 指令" onClick={inserting ? closeLibrary : () => setDrawer('library')}>指令库</button>
        <details className="vt-test-file-menu" onBlur={event => {
          if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
        }} onKeyDown={event => { if (event.key === 'Escape') event.currentTarget.open = false; }}>
          <summary aria-label="文件" title="文件 · 版本、导入和删除草稿">
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 20 20" fill="currentColor">
              <circle cx="4" cy="10" r="1.6"/><circle cx="10" cy="10" r="1.6"/><circle cx="16" cy="10" r="1.6"/>
            </svg>
          </summary>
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
          disabled={busy || !!waiting || !spec.name.trim() || (!steps.length && !pure && !autonomous) || missingEnd}>{published && !dirty ? '查看发布版' : '送审'}</button>
      </div>
    </div>
    {resources.routeError && <p role="alert" className="vt-test-inline-alert">
      指令接口与封装读取失败，{resources.routeError}
      <button type="button" disabled={busy} onClick={() => resources.refreshFiles?.()}>重新加载</button>
    </p>}
    {(problem || referenceWarning) && <p role="alert" className="vt-test-inline-alert">{problem || referenceWarning}</p>}
    {aiItemOf(spec, '$') && !aiItemOf(spec, '$')?.reviewed && <div className="vt-ai-doc-banner">
      <AiEvidenceCard spec={spec} itemKey="$" subject="细则总览" busy={busy}
        onToggleReviewed={reviewed => onUpdate(markAiItemReviewed(spec, '$', reviewed))}/>
    </div>}
    <div className="vt-test-author-workspace" onDragEnd={() => markDrop()}>
    <div className="vt-test-edit-layout" data-has-detail={outline || showMonitor || atEnd || steps.length > 0}
      data-dropping={dropAt !== undefined} data-append={dropAt === (showMonitor ? monitoring.rules.length : steps.length)}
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
        <div className="vt-phase-switch" role="group" aria-label="编制视图">
          <button type="button" aria-pressed={outline} title="按阶段同时查看顺序步骤和监视规则，切换视图不会更改细则"
            onClick={()=>setOutline(true)}>按阶段</button>
          <button type="button" aria-pressed={!outline&&!showMonitor} title="单独编排发令、单步判读和说明，支持多选及拖动排序"
            onClick={()=>{setOutline(false);setPhaseId('');setShowMonitor(false);setEditingEnd(false)}}>执行步骤</button>
          <button type="button" aria-pressed={!outline&&showMonitor} title="单独编辑持续监视、限时达标等过程判读规则"
            onClick={()=>{setOutline(false);setPhaseId('');setShowMonitor(true);setEditingEnd(false)}}>过程判读</button>
        </div>
        {outline?<fieldset className="vt-phase-nav" disabled={busy||adding}>
          <PhaseOutline spec={spec} rules={monitoring.rules} focus={phaseId} stepId={!focused&&!atEnd&&!showMonitor?stepId:''}
            ruleId={showMonitor?activeRuleId:''} end={atEnd&&!showMonitor} endLabel={describeEnd(end)} onlyAi={onlyAi}
            update={onUpdate} pick={pickPhase} selectStep={setSelectedId} selectRule={pickRule} selectEnd={()=>{pickPhase('');setEditingEnd(true);setPicked(undefined)}}
            addRule={id=>createRule(false,id)} templates={()=>setTemplateScope('')}/>
        </fieldset>:<>
        {!showMonitor ? <>
          <div className="vt-test-step-tools" role="group" aria-label="编辑步骤">
            <button disabled={busy || adding} aria-label="插入步骤" onClick={() => insert()}>插入<span className="vt-tool-detail">步骤</span></button>
            <button className="vt-batch-commands" aria-label="批量插入指令" title="批量插入指令" aria-haspopup="dialog"
              disabled={busy || adding} onClick={() => setBatchOpen(true)}>
              <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" aria-hidden="true">
                <path d="M3 4h14M3 9h8M3 14h5M15 10v8m-4-4h8"/>
              </svg>
            </button>
            {groupButton}
            <button disabled={busy||adding||!group.ids.size} title="把选中步骤移入新阶段，排在尚未分阶段的步骤前" onClick={groupSelection}>划为阶段</button>
            <button disabled={busy || adding || !selected} onClick={duplicate}>复制</button>
            <button disabled={busy || adding || !selected} onClick={remove}>删除</button>
            <button disabled={busy || adding || !canMoveUp} aria-label="上移步骤" title="上移步骤" onClick={() => reorder(-1)}>↑</button>
            <button disabled={busy || adding || !canMoveDown} aria-label="下移步骤" title="下移步骤" onClick={() => reorder(1)}>↓</button>
          </div>
          <fieldset {...listProps}>
            {steps.length ? <ol className="vt-test-step-list" aria-label="步骤列表" {...blankMenuProps}>{steps.map((step, index) => {
                const ai = aiItemOf(spec, step.step_id);
                if (onlyAi && !ai) return null;
                return groupedRow(step.step_id, index,
                <button type="button" className="vt-test-step-select" data-selected={group.ids.has(step.step_id)}
                  data-ai-row={ai ? (ai.reviewed ? 'reviewed' : ai.blocking ? 'blocking' : 'unreviewed') : undefined}
                  {...rowProps(step.step_id)} title={'第 '+step.sequence+' 步 · '+(step.step_name||'未命名步骤')+' · Ctrl 多选，Shift 连选'}>
                <span><strong>{step.step_name || '未命名步骤'}<AiBadge item={ai} compact/></strong><small>{stepKinds[step.step_kind]}
                  {resources.binDiagnostics?.byStep.get(step.step_id)?.map((issue, n) =>
                    <span key={n} className="vt-bin-issue" data-tone={issue.kind === 'changed' ? 'warn' : 'bad'}
                      title={issue.label + ' · ' + issue.message}> · {issue.kind === 'changed' ? '内容变化' : issue.kind === 'missing' ? '文件缺失' : '引用异常'}</span>)}
                </small></span>
              </button>
            );})}</ol> : <div className="vt-test-empty-list" role="group" aria-label="步骤列表" {...blankMenuProps}><Empty title="细则还没有步骤" actions={<><button onClick={() => setBatchOpen(true)}>选择遥控指令</button><button onClick={() => insert('VERDICT')}>添加判读步骤</button></>}>可将遥控协议、单条指令或 BIN 文件拖到这里。</Empty></div>}
          </fieldset>
          <button type="button" className="vt-end-row" aria-current={atEnd ? 'step' : undefined} disabled={busy || adding}
            data-incomplete={missingEnd} title={describeEnd(end)}
            data-ai-row={aiItemOf(spec, 'end_strategy') ? (aiItemOf(spec, 'end_strategy')?.reviewed ? 'reviewed' : aiItemOf(spec, 'end_strategy')?.blocking ? 'blocking' : 'unreviewed') : undefined}
            onClick={() => {
              (select ?? setFallbackId)('');
              setEditingEnd(true); setStepMenu(undefined); setCopyNote(''); setPicked(undefined);
            }}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
              <path d="M3 15V2c3-3 6 3 10 0v7c-4 3-7-3-10 0"/>
            </svg>
            <strong>结束步</strong><AiBadge item={aiItemOf(spec, 'end_strategy')} compact/><span>{describeEnd(end)}</span>
          </button>
        </> : <>
          <div className="vt-test-step-tools" role="group" aria-label="编辑过程判读">
            <button type="button" disabled={busy || adding} onClick={() => createRule()}><span className="vt-tool-detail">+ </span>新建</button>
            <button disabled={busy || adding || missingProfile} onClick={() => setRulePickerOpen(true)}>引用<span className="vt-tool-detail">…</span></button>
            {groupButton}
            <button disabled={busy || adding || !activeRule} onClick={copyRules}>复制</button>
            <button disabled={busy || adding || !activeRule} onClick={deleteRules}>删除</button>
            <button disabled={busy || adding || !ruleUp} aria-label="上移规则" title="上移规则" onClick={() => moveRules(-1)}>↑</button>
            <button disabled={busy || adding || !ruleDown} aria-label="下移规则" title="下移规则" onClick={() => moveRules(1)}>↓</button>
          </div>
          <fieldset {...listProps}>
            {monitoring.rules.length ? (
              <ol className="vt-test-step-list" aria-label="过程判读规则列表" {...blankMenuProps}>
                {monitoring.rules.map((rule, index) => {
                  const ai = aiItemOf(spec, rule.id);
                  if (onlyAi && !ai) return null;
                  return groupedRow(rule.id, index,
                    <button type="button" className="vt-test-step-select"
                      ref={rule.id === activeRuleId ? selectedRuleRow : undefined} data-rule-id={rule.id}
                      data-selected={ruleGroup.ids.has(rule.id)}
                      data-ai-row={ai ? (ai.reviewed ? 'reviewed' : ai.blocking ? 'blocking' : 'unreviewed') : undefined}
                      {...rowProps(rule.id)}
                      title={[rule.name,rule.summary,hasVerdict(rule.requirement)?ACTION_LABELS[rule.action]??rule.action:'','Ctrl 多选，Shift 连选'].filter(Boolean).join(' · ')}>
                      <span>
                        <strong>{rule.name || '未命名规则'}<AiBadge item={ai} compact/></strong>
                        <small>{REQ_LABELS[rule.requirement] ?? rule.requirement}</small>
                      </span>
                    </button>
                  );
                })}
              </ol>
            ) : (
              <div className="vt-test-empty-list" role="group" aria-label="过程判读规则列表" {...blankMenuProps} style={{ alignItems: 'center', justifyContent: 'center', padding: 16 }}>
                <span>暂无过程判读规则</span>
              </div>
            )}
          </fieldset>
        </>}
        </>}
      </div>
      <AuthoringDivider/>
      <div className="vt-test-editor-pane">
        {templateScope!==undefined&&templateCall&&<PhaseTemplates spec={snapshot.profile||!snapshot.profile_id?spec:{...spec,monitoring_snapshot:{...snapshot,profile:materializeRules().profile}}} focus={templateScope} call={templateCall}
          close={()=>setTemplateScope(undefined)} insert={(next,id)=>{onUpdate(next);setTemplateScope(undefined);pickPhase(id);if(!id)setShowMonitor(true)}}/>}
        {focused?<fieldset className="vt-test-step-config" disabled={busy||adding}><ResourceFocus.Provider value={spec.model_id}>
          <PhaseEditor phase={focused} spec={spec} update={onUpdate} select={pickPhase} definitions={definitions} browse={browse}
            validate={resources.validateCriterion} reference={id=>{setReferencePhase(id);setRulePickerOpen(true)}} addRule={id=>createRule(false,id)} addStep={addPhaseStep} saveTemplate={setTemplateScope}/>
        </ResourceFocus.Provider></fieldset>:showMonitor && selectingRules ? (
          <div className="vt-test-step-config">
            <section className="vt-test-inspector" aria-label="已选规则">
              <header><strong role="status">已选 {ruleGroup.ids.size} 条规则</strong></header>
              <div className="vt-test-inspector-body">
                <div className="vt-test-hint">使用左侧工具栏或右键菜单批量操作。单击一条规则可返回编辑。</div>
                {!!ruleGroup.ids.size && <table className="vt-test-table">
                  <thead><tr><th>序号</th><th>规则名称</th><th>判读内容</th><th>判读模式</th></tr></thead>
                  <tbody>{monitoring.rules.map((rule, i) => ruleGroup.ids.has(rule.id) &&
                    <tr key={rule.id}><td>{i + 1}</td><td>{rule.name}</td><td>{rule.summary}</td>
                      <td>{REQ_LABELS[rule.requirement] ?? rule.requirement}</td></tr>)}</tbody>
                </table>}
              </div>
            </section>
          </div>
        ) : showMonitor ? (
          <fieldset className="vt-test-step-config" disabled={busy || adding}>
            <ResourceFocus.Provider value={spec.model_id}>
            <GlobalMonitoring unplaced={0} busy={busy} monitoring={monitoring}
              warning={spec.telemetry_interruption_warning} browse={browse} onReportChange={updateReport}
              open={showMonitor} feedback={monitorFeedback} activeRuleId={activeRuleId}
              phaseName={spec.phases?.find(p=>p.phase_id===bindings[activeRuleId]?.phase_id)?.name}
              onCopyRule={copyRules}
              onOpenPicker={()=>{setReferencePhase(bindings[activeRuleId]?.phase_id??'');setRulePickerOpen(true)}} onCreateRule={() => createRule()} canReference={!missingProfile}
              onRemoveRule={deleteRules}
              updateWarning={telemetry_interruption_warning => patch({ telemetry_interruption_warning })}
              onClose={() => setShowMonitor(false)}>
              {activeRule && <>
                <div className="vt-ai-pane-card">
                  <AiEvidenceCard spec={spec} itemKey={activeRule.id} subject="过程判读" busy={busy}
                    onToggleReviewed={reviewed => onUpdate(markAiItemReviewed(spec, activeRule.id, reviewed))}/>
                </div>
                <ProcessRuleEditor
                schedule={!!spec.phases?.length && <RuleScope phases={spec.phases} binding={bindingFor(activeRuleId)} change={changeScope}/>}
                phaseBound={!!bindings[activeRuleId]} key={spec.specification_id + '/' + activeRule.id + JSON.stringify(bindings[activeRuleId])}
                existing={activeRule} definitions={definitions} browseRule={browseRule}
                nameRef={ruleName} onSaveDraft={onSave} commit={commitRule}/>
              </>}
            </GlobalMonitoring>
            </ResourceFocus.Provider>
          </fieldset>
        ) : atEnd ? (
          <fieldset className="vt-test-step-config" disabled={busy || adding}>
            <ResourceFocus.Provider value={spec.model_id}>
              <div className="vt-ai-pane-card">
                <AiEvidenceCard spec={spec} itemKey="end_strategy" subject="结束策略" busy={busy}
                  onToggleReviewed={reviewed => onUpdate(markAiItemReviewed(spec, 'end_strategy', reviewed))}/>
              </div>
              <EndStep key={spec.specification_id} value={end} pure={pure} definitions={definitions} browse={browse}
                validate={resources.validateCriterion} update={end_strategy => onUpdate(markAiItemReviewed({...spec, end_strategy, endStrategy:undefined}, 'end_strategy', true))}/>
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
        ) : selected ? <fieldset className="vt-test-step-config" disabled={busy || adding}><ResourceFocus.Provider value={spec.model_id}>
          <div className="vt-ai-pane-card">
            <AiEvidenceCard spec={spec} itemKey={selected.step_id} subject={`第 ${selected.sequence} 步`} busy={busy}
              onToggleReviewed={reviewed => onUpdate(markAiItemReviewed(spec, selected.step_id, reviewed))}/>
          </div>
          <StepEditor key={JSON.stringify([spec.specification_id, selected.step_id])} step={selected} update={edit}
          tools={outline&&<div className="vt-phase-fields vt-phase-scope vt-step-tools">
          <label><span>所属阶段</span><select disabled={busy} value={selected.phase_id??''} onChange={e=>{
            const id=e.target.value;
            edit({...selected,phase_id:id||undefined,step_group:undefined,
              dispatch:!id&&selected.dispatch?.anchor==='ANCHOR_PHASE'?{...selected.dispatch,anchor:'PREVIOUS_STEP'}:selected.dispatch});
          }}><option value="">未分阶段</option>{phaseOptions(spec.phases??[])}</select></label>
          {!selected.phase_id&&<button disabled={busy||adding} title="把当前步骤移入新阶段，排在未分阶段步骤前" onClick={groupSelection}>划为阶段</button>}
          <button disabled={busy} onClick={()=>insert()}>插入步骤</button><button disabled={busy} onClick={duplicate}>复制</button>
          <button disabled={busy} onClick={remove}>删除</button></div>}
          resources={{ ...resources, protocols, catalog, commandActions, stepTargets: steps.slice(selectedIndex + 1).map(step => ({ id: step.step_id, label: step.sequence + '. ' + (step.step_name || stepKinds[step.step_kind]) })) }} definitions={definitions}
          browse={browse}/></ResourceFocus.Provider></fieldset>
          : outline?<div className="vt-phase-start"><strong>从第一步开始</strong><p>先写顺序步骤，或按试验过程划分阶段。全程判读与步骤同时运行。</p>
            <div><button className="vt-test-primary" onClick={()=>addPhaseStep('','COMMAND')}>添加发令</button>
            <button onClick={()=>addPhaseStep('','VERDICT')}>添加单步判读</button>
            <button onClick={()=>createRule()}>添加全程判读</button></div></div>
          : steps.length > 0 && <Empty title="未选中步骤">单击编辑，按住 Ctrl 逐项选择，按住 Shift 选择连续步骤。</Empty>}
      </div>
    </div>
    {groupDialog && !busy && !adding && <AuthorGroupDialog rules={showMonitor} groups={visibleGroups}
      current={visibleGroups.find(g=>g.id===groupDialog.id)} selection={rowGroup.ids}
      continuous={showMonitor || canGroupSteps(steps,group)} apply={applyGrouping} close={()=>setGroupDialog(undefined)}/>}
    {rulePickerOpen && !busy && !adding && (
      <MonitorRulePickerDialog profiles={monitorProfiles} existingIds={allRuleIds}
        loading={monitorLoading} feedback={monitorFeedback}
        onConfirm={addReferencedRules} onClose={() => {setRulePickerOpen(false);setReferencePhase('')}}/>
    )}
    {batchOpen && !busy && !adding && (selecting || selected?.step_kind !== 'COMMAND') &&
      <CommandDialog resources={{ ...resources, protocols, catalog, commandActions }} close={commandActions.closeToolbar}/>}
    {stepMenu && showMonitor && !busy && !adding && (stepMenu.blank || activeRuleId === stepMenu.stepId) &&
      <StepContextMenu target={stepMenu} groupRows={openGrouping} index={activeRuleIndex} count={monitoring.rules.length} close={closeStepMenu}
        rules={{ reference: () => setRulePickerOpen(true), disabled: missingProfile }}
        selectedCount={ruleGroup.ids.size} canMoveUp={ruleUp} canMoveDown={ruleDown}
        insertAt={at => createRule(at === activeRuleIndex)} duplicate={copyRules} remove={deleteRules} reorder={moveRules}/>}
    {stepMenu && !showMonitor && !busy && !adding && (stepMenu.blank || selected?.step_id === stepMenu.stepId) &&
      <StepContextMenu target={stepMenu} groupRows={openGrouping} index={selectedIndex} count={steps.length} close={closeStepMenu}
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
