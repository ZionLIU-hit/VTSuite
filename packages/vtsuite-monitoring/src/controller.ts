import { copy, newProfile, newRule, uid, persistableProfile, MonitoringProfileValueError, type Json, type MonitoringEditLocation } from './model.js';

export type Call = (op: string, args: Json) => Promise<Json>;
export const monitorEventIdentity = (event: Json) => `${event.profile_id ?? ''}\u001f${event.event_id ?? ''}`;

export interface MonitorState {
  modelId: string;
  profiles: Json[];
  templates: Json[];
  folders: string[];
  selected: string;
  runtime: Json;
  workspace: Json;
  protocol?: Json;
  eventFocusId?: string;
  agentExpanded: boolean;
  events: Json[];
  eventCategory: string;
  eventScope: string;
  eventProfileFilter: string;
  selectedEventIds: string[];
  explorerTab: 'activity' | 'profiles' | 'templates';
  libraryQuery: string;
  phase: 'idle' | 'loading' | 'ready' | 'error';
  error: string;
  busy: string;
  editor?: Json;
  errorLocation?: MonitoringEditLocation;
  composer?: Json;
  dialog?: Json;
  browsing: boolean;
  view: string;
  binding: Json;
  ruleFilter: string;
  followLatest: boolean;
}

const profileMutations = new Set(['save', 'remove', 'bind']);
const templateMutations = new Set(['template.save', 'template.update', 'template.remove', 'template.folder', 'template.import', 'template.instantiate']);
const controlOperations = new Set(['start', 'pause', 'resume', 'stop', 'stopAll', 'acknowledge', 'clearEvents']);
const bindingIndependentOperations = new Set(['list', 'templates']);
const uiResultOperations = new Set(['get', 'validate', 'bind', 'save', 'remove', 'start', 'pause', 'resume', 'stop', 'stopAll', 'acknowledge', 'clearEvents', 'events', 'sessions', 'export', 'exportEvents', 'import', 'template.save', 'template.update', 'template.remove', 'template.folder', 'template.import', 'template.export', 'template.instantiate', 'pick_import', 'pick_save']);
const editorResultOperations = new Set(['get', 'validate', 'bind', 'save', 'template.save', 'template.update']);
const abortRequest = () => Object.assign(new Error('该监视请求的型号、准则或协议上下文已变化。'), { name: 'AbortError' });
const isAbortError = (error: unknown) => error instanceof Error && error.name === 'AbortError';

export class MonitorController {
  private listeners = new Set<() => void>();
  private states = new Map<string, MonitorState>();
  private state: MonitorState;
  private selectionVersion = 0;
  private eventVersion = 0;
  private pollVersions = new Map<string, number>();
  private polls = new Set<string>();
  private busyTokens = new Map<string, { token: symbol; label: string }[]>();

  constructor(readonly call: Call) { this.state = this.fresh(''); }

  fresh(modelId: string): MonitorState {
    return {
      modelId, profiles: [], templates: [], folders: [], selected: '', runtime: {},
      workspace: { sessions: [], activeCount: 0, activeAlarmCount: 0, latestSessionPendingAlarmCount: 0, historicalPendingAlarmCount: 0 },
      agentExpanded: false, events: [], eventCategory: 'important', eventScope: 'all', eventProfileFilter: '',
      selectedEventIds: [], explorerTab: 'profiles', libraryQuery: '', phase: 'idle', error: '', busy: '',
      browsing: false, view: 'overview', binding: {}, ruleFilter: 'all', followLatest: true,
    };
  }

  getSnapshot = () => this.state;
  getRequestVersion = () => this.selectionVersion;
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  private emit() { this.listeners.forEach(fn => fn()); }
  private forModel(modelId: string) { return modelId === this.state.modelId ? this.state : this.states.get(modelId) ?? this.fresh(modelId); }

  patch(patch: Partial<MonitorState>, modelId = this.state.modelId) {
    if (!modelId) return;
    const state = { ...this.forModel(modelId), ...patch, modelId };
    this.states.set(modelId, state);
    if (this.state.modelId === modelId) { this.state = state; this.emit(); }
  }

  selectModel(modelId: string) {
    if (this.state.modelId === modelId) return;
    if (this.state.modelId) this.states.set(this.state.modelId, this.state);
    this.selectionVersion++;
    this.eventVersion++;
    this.state = this.states.get(modelId) ?? this.fresh(modelId);
    this.state = { ...this.state, modelId };
    this.states.set(modelId, this.state);
    this.emit();
    if (modelId) void this.refresh(modelId);
  }

  isLocked(modelId = this.state.modelId) {
    const state = this.forModel(modelId);
    const selected = state.profiles.find(profile => profile.profile_id === state.selected);
    return ['RUNNING', 'PAUSED'].includes(String(state.runtime?.state ?? selected?.runtime?.state));
  }

  isProfileLocked(profileId: string, modelId = this.state.modelId) {
    const state = this.forModel(modelId);
    const profile = state.profiles.find(value => value.profile_id === profileId);
    return ['RUNNING', 'PAUSED'].includes(String(profile?.runtime?.state ?? (state.selected === profileId ? state.runtime?.state : 'STOPPED')));
  }

  private editLocked(op: string, args: Json, modelId: string) {
    if (controlOperations.has(op) || op === 'events' || op === 'workspace' || op === 'status' || op === 'sessions' || op === 'get' || op === 'list' || op === 'templates' || op === 'validate' || op === 'template.instantiate') return false;
    if (profileMutations.has(op)) {
      const target = String(args.profile?.profile_id ?? args.profileId ?? '');
      return target ? this.isProfileLocked(target, modelId) : this.isLocked(modelId);
    }
    return templateMutations.has(op) ? this.isLocked(modelId) : false;
  }

  async request(op: string, args: Json = {}, modelId = this.state.modelId): Promise<Json> {
    if (!modelId) throw new Error('请先在型号库选择型号。');
    if (this.state.modelId !== modelId) throw abortRequest();
    if (this.editLocked(op, args, modelId)) throw new Error('当前准则正在运行或已暂停，配置编辑已锁定。');
    const state = this.forModel(modelId), selectionVersion = this.selectionVersion, eventVersion = this.eventVersion;
    const binding = { resourceId: state.binding?.resource_id, version: state.binding?.version };
    const dialog = state.dialog, editor = state.editor;
    let requestArgs = args, profileToValidate: Json | undefined;
    if (op === 'save' && args.profile) {
      profileToValidate = persistableProfile(args.profile);
      requestArgs = { ...args, profile: profileToValidate };
    } else if (op === 'template.save' && args.template?.profile) {
      profileToValidate = persistableProfile(args.template.profile);
      requestArgs = { ...args, template: { ...args.template, profile: profileToValidate } };
    } else if (op === 'template.update' && args.profile) {
      profileToValidate = persistableProfile(args.profile);
      requestArgs = { ...args, profile: profileToValidate };
    }
    if (profileToValidate) {
      const validation = await this.request('validate', { profile: profileToValidate }, modelId);
      const errors: string[] = validation.validation?.errors ?? [];
      if (errors.length) throw this.makeValidationError(validation.validation, profileToValidate);
    }
    const result = await this.call(op, { ...requestArgs, modelId });
    if (this.state.modelId !== modelId || this.selectionVersion !== selectionVersion) throw abortRequest();
    const current = this.forModel(modelId);
    if (!bindingIndependentOperations.has(op)
      && (current.binding?.resource_id !== binding.resourceId || current.binding?.version !== binding.version)) throw abortRequest();
    if (uiResultOperations.has(op) && current.dialog !== dialog) throw abortRequest();
    if (editorResultOperations.has(op) && current.editor !== editor) throw abortRequest();
    if (op === 'events' && this.eventVersion !== eventVersion) throw abortRequest();
    if (result.status !== 'OK') throw new Error(result.message ?? result.status);
    return result;
  }

  private makeValidationError(validation: Json, profile: Json) {
    const errors: string[] = validation?.errors ?? [];
    const error = new Error(errors.join('\n') || '监视准则校验失败。');
    const issues: Json[] = Array.isArray(validation?.issues) ? validation.issues : [];
    const rules: Json[] = profile.groups?.flatMap((group: Json) => group.rules ?? []) ?? [];
    const supportedSections = new Set(['assertion', 'start', 'end']);
    const supportedFields = new Set(['telemetry', 'telemetry_id', 'telemetry_ids', 'value', 'lower', 'upper', 'raw_target', 'raw_lower', 'raw_upper']);
    let resolved: MonitoringEditLocation | undefined;
    for (const issue of issues) {
      if (issue.severity !== 'error') continue;
      const location = issue.location;
      if (!location || !supportedSections.has(location.section) || !supportedFields.has(location.field)
        || typeof location.ruleId !== 'string' || typeof location.criterionId !== 'string') continue;
      const rule = rules.find(value => value.rule_id === location.ruleId);
      if (!rule || location.ruleName && location.ruleName !== rule.name) continue;
      const criteria: Json[] = location.section === 'assertion' ? rule.assertion?.criteria ?? [] : rule.judgement_interval?.[location.section]?.criteria ?? [];
      const criterion = criteria.find(value => value.criterion_id === location.criterionId);
      if (!criterion) continue;
      const ids: string[] = criterion.calculation?.telemetry_ids ?? (criterion.telemetry_id ? [criterion.telemetry_id] : []);
      if (location.telemetryId && !ids.includes(location.telemetryId)) continue;
      const field = location.field === 'telemetry_id' || location.field === 'telemetry_ids' ? 'telemetry' : location.field;
      resolved = {
        ruleId: rule.rule_id, ruleName: rule.name, criterionId: criterion.criterion_id,
        section: location.section, field, ...(location.telemetryId ? { telemetryId: location.telemetryId } : {}),
      } satisfies MonitoringEditLocation;
      break;
    }
    return Object.assign(error, { location: resolved, hasNativeErrorIssues: issues.some(issue => issue.severity === 'error') });
  }

  async run(label: string, fn: () => Promise<void>, modelId = this.state.modelId) {
    if (!modelId) return;
    const active = this.busyTokens.get(modelId) ?? [];
    if (active.some(item => item.label === label) || (active.length > 0 && label !== '读取监视准则')) return;
    const token = Symbol(label), version = this.selectionVersion;
    active.push({ token, label });
    this.busyTokens.set(modelId, active);
    this.patch({ busy: label, error: '', errorLocation: undefined }, modelId);
    try { await fn(); }
    catch (error) {
      if (isAbortError(error)) return;
      if (this.state.modelId === modelId && this.selectionVersion === version) {
        const message = error instanceof Error ? error.message : String(error);
        const state = this.forModel(modelId), rules = state.editor?.profile?.groups?.flatMap((g: Json) => g.rules) ?? [];
        const nativeValidationError = error as Error & { location?: MonitoringEditLocation; hasNativeErrorIssues?: boolean };
        const location = error instanceof MonitoringProfileValueError ? error.location : nativeValidationError.location ?? (nativeValidationError.hasNativeErrorIssues ? undefined : this.locateNativeCriterionError(message, state.editor?.profile));
        const targetRule = location?.ruleId ? rules.find((rule: Json) => rule.rule_id === location.ruleId)
          : nativeValidationError.hasNativeErrorIssues ? undefined
          : rules.find((rule: Json) => rule.name && (message.includes('“' + rule.name + '”') || message.includes(rule.name + '：')));
        const nextEditor = targetRule && state.editor ? this.editorAtLocation(state.editor, targetRule, location) : undefined;
        this.patch({ error: message, errorLocation: location, ...(nextEditor ? { editor: nextEditor } : {}) }, modelId);
      }
    } finally {
      const pending = (this.busyTokens.get(modelId) ?? []).filter(item => item.token !== token);
      if (pending.length) { this.busyTokens.set(modelId, pending); this.patch({ busy: pending.at(-1)!.label }, modelId); }
      else { this.busyTokens.delete(modelId); this.patch({ busy: '' }, modelId); }
    }
  }

  private locateNativeCriterionError(message: string, profile?: Json): MonitoringEditLocation | undefined {
    if (!profile) return undefined;
    const rule = profile.groups?.flatMap((group: Json) => group.rules ?? []).find((value: Json) =>
      value.name && (message.includes(value.name + '：') || message.includes('“' + value.name + '”')));
    const telemetryId = /遥测不存在或不唯一[：:]\s*([^\s，。；;]+)/.exec(message)?.[1]
      ?? /计算输入\s+([^\s，。；;]+)\s+的类型不再兼容/.exec(message)?.[1];
    if (!rule || !telemetryId) return undefined;
    for (const section of ['assertion', 'start', 'end'] as const) {
      const criteria: Json[] = section === 'assertion' ? rule.assertion?.criteria ?? [] : rule.judgement_interval?.[section]?.criteria ?? [];
      const criterion = criteria.find(value => value.telemetry_id === telemetryId || value.calculation?.telemetry_ids?.includes(telemetryId));
      if (criterion) return { ruleId: rule.rule_id, ruleName: rule.name, criterionId: criterion.criterion_id, section, field: 'telemetry', telemetryId };
    }
    return undefined;
  }

  private editorAtLocation(editor: Json, rule: Json, location?: MonitoringEditLocation): Json {
    const next: Json = { ...editor, selected: rule.rule_id, selection: [] as string[] };
    if (!location?.criterionId || !['assertion', 'start', 'end'].includes(location.section)) return next;
    const criteria: Json[] = location.section === 'assertion' ? rule.assertion?.criteria ?? [] : rule.judgement_interval?.[location.section]?.criteria ?? [];
    const index = criteria.findIndex(criterion => criterion.criterion_id === location.criterionId
      || (!!location.telemetryId && (criterion.telemetry_id === location.telemetryId || criterion.calculation?.telemetry_ids?.includes(location.telemetryId))));
    if (index < 0) return next;
    if (location.section === 'start' || location.section === 'end')
      next.boundary = { which: location.section, value: copy(rule.judgement_interval[location.section]) };
    else next.boundary = undefined;
    next.criterion = { index, which: location.section, value: copy(criteria[index]), ruleId: rule.rule_id };
    return next;
  }

  async refresh(modelId = this.state.modelId) {
    if (!modelId) { this.patch({ phase: 'idle', error: '' }, modelId); return; }
    const version = this.selectionVersion;
    await this.run('读取监视准则', async () => {
      this.patch({ phase: 'loading' }, modelId);
      try {
        const [profiles, templates] = await Promise.all([
          this.request('list', {}, modelId), this.request('templates', {}, modelId),
        ]);
        if (this.state.modelId !== modelId || this.selectionVersion !== version) return;
        const current = this.forModel(modelId);
        const selected = profiles.profiles.some((value: Json) => value.profile_id === current.selected)
          ? current.selected : profiles.profiles[0]?.profile_id ?? '';
        const binding = profiles.binding ?? {};
        this.patch({
          profiles: profiles.profiles ?? [], templates: templates.templates ?? [], folders: templates.folders ?? [],
          binding, protocol: binding.resource_id ? { resourceId: binding.resource_id, version: binding.version } : undefined,
          selected, phase: 'ready', error: '',
        }, modelId);
        await this.poll(modelId, version);
      } catch (error) {
        if (!isAbortError(error) && this.state.modelId === modelId && this.selectionVersion === version)
          this.patch({ phase: 'error', error: error instanceof Error ? error.message : String(error) }, modelId);
        throw error;
      }
    }, modelId);
    if (this.state.modelId === modelId && this.selectionVersion !== version) await this.refresh(modelId);
  }

  async poll(modelId = this.state.modelId, selectionVersion = this.selectionVersion) {
    if (!modelId || this.state.modelId !== modelId || selectionVersion !== this.selectionVersion) return;
    const stateAtRequest = this.forModel(modelId), profileId = stateAtRequest.selected;
    const eventVersion = this.eventVersion;
    const filterProfileId = stateAtRequest.eventScope === 'all' ? ''
      : stateAtRequest.eventScope === 'selected' ? profileId : stateAtRequest.eventProfileFilter;
    const category = stateAtRequest.eventCategory;
    const key = `${modelId}\u001f${profileId}\u001f${eventVersion}`;
    if (this.polls.has(key)) return;
    this.polls.add(key);
    const requestVersion = (this.pollVersions.get(modelId) ?? 0) + 1;
    this.pollVersions.set(modelId, requestVersion);
    try {
      const [workspace, eventResult] = await Promise.all([
        this.request('workspace', {}, modelId),
        this.request('events', { ...(filterProfileId ? { filterProfileId } : {}), category, limit: 100 }, modelId),
      ]);
      if (this.state.modelId !== modelId || this.selectionVersion !== selectionVersion
        || this.pollVersions.get(modelId) !== requestVersion) return;
      const current = this.forModel(modelId), sessions = workspace.sessions ?? [];
      const profiles = current.profiles.map((profile: Json): Json => {
        const session = sessions.find((value: Json) => value.profileId === profile.profile_id);
        return { ...profile, runtime: session ? { ...profile.runtime, ...session } : { ...profile.runtime, state: 'STOPPED' } };
      });
      const selectedProfile = profiles.find(value => value.profile_id === profileId);
      const selectedSession = sessions.find((value: Json) => value.profileId === profileId);
      const runtime = selectedProfile
        ? { ...selectedProfile.runtime, ...(selectedSession ?? { profileId, state: 'STOPPED', rules: selectedProfile.runtime?.rules ?? [] }) }
        : { profileId, state: 'STOPPED', rules: [] };
      const eventPatch = eventVersion === this.eventVersion ? {
        events: eventResult.events ?? [],
        selectedEventIds: current.selectedEventIds.filter(identity => (eventResult.events ?? []).some((event: Json) => monitorEventIdentity(event) === identity && event.needs_acknowledgement === true && event.acknowledged !== true)),
      } : {};
      this.patch({ workspace, profiles, runtime, ...eventPatch }, modelId);
    } catch (error) {
      if (!isAbortError(error) && this.state.modelId === modelId && this.selectionVersion === selectionVersion && this.eventVersion === eventVersion)
        this.patch({ error: error instanceof Error ? error.message : String(error) }, modelId);
    } finally { this.polls.delete(key); }
  }

  select(id: string) {
    this.selectionVersion++;
    this.patch({ selected: id, runtime: {}, events: [], selectedEventIds: [], view: 'overview' });
    void this.poll(this.state.modelId, this.selectionVersion);
  }

  setExplorer(tab: MonitorState['explorerTab'], query = this.state.libraryQuery) { this.patch({ explorerTab: tab, libraryQuery: query }); }
  setRuleFilter(filter: string) { this.patch({ ruleFilter: filter }); }

  setEventScope(scope: string) {
    this.eventVersion++;
    const next = scope === 'all' ? { eventScope: 'all', eventProfileFilter: '' }
      : scope === 'selected' ? { eventScope: 'selected', eventProfileFilter: '' }
      : { eventScope: 'profile', eventProfileFilter: scope };
    this.patch({ ...next, selectedEventIds: [] });
    void this.poll(this.state.modelId, this.selectionVersion);
  }

  setEventCategory(category: string, scope?: 'all' | 'selected') {
    this.eventVersion++;
    this.patch({ eventCategory: category, ...(scope === 'all' ? { eventScope: 'all', eventProfileFilter: '' } : scope === 'selected' ? { eventScope: 'selected', eventProfileFilter: '' } : {}), selectedEventIds: [] });
    void this.poll(this.state.modelId, this.selectionVersion);
  }

  focusEvent(profileId: string, eventId: string) {
    this.eventVersion++;
    this.patch({ eventScope: 'profile', eventProfileFilter: profileId, eventCategory: 'all', eventFocusId: eventId, selectedEventIds: [] });
    void this.poll(this.state.modelId, this.selectionVersion);
  }

  toggleEvent(identity: string, checked: boolean) {
    const event = this.state.events.find(value => monitorEventIdentity(value) === identity);
    if (!event?.needs_acknowledgement || event.acknowledged) return;
    const selected = new Set(this.state.selectedEventIds);
    checked ? selected.add(identity) : selected.delete(identity);
    this.patch({ selectedEventIds: [...selected] });
  }

  acknowledgeableEvents() {
    const selected = new Set(this.state.selectedEventIds);
    return this.state.events.filter(event => selected.has(monitorEventIdentity(event))
      && event.needs_acknowledgement === true && event.acknowledged !== true);
  }

  async acknowledgeSelected() {
    const modelId = this.state.modelId, selectionVersion = this.selectionVersion, events = this.acknowledgeableEvents();
    if (!modelId || !events.length) return;
    await this.run('确认告警', async () => {
      for (const event of events) await this.request('acknowledge', { profileId: event.profile_id, eventId: event.event_id, sessionId: event.session_id }, modelId);
      if (this.state.modelId === modelId && this.selectionVersion === selectionVersion) this.patch({ selectedEventIds: [] }, modelId);
      await this.poll(modelId, selectionVersion);
    }, modelId);
  }

  async acknowledgeAllFiltered() {
    const modelId = this.state.modelId, selectionVersion = this.selectionVersion;
    const events = this.state.events.filter(event => event.needs_acknowledgement === true && event.acknowledged !== true);
    if (!modelId || !events.length) return;
    await this.run('确认当前筛选的待确认告警', async () => {
      for (const event of events) await this.request('acknowledge', { profileId: event.profile_id, eventId: event.event_id, sessionId: event.session_id }, modelId);
      if (this.state.modelId === modelId && this.selectionVersion === selectionVersion) this.patch({ selectedEventIds: [] }, modelId);
      await this.poll(modelId, selectionVersion);
    }, modelId);
  }

  async clearEventDisplay() {
    const modelId = this.state.modelId, selectionVersion = this.selectionVersion;
    if (!modelId) return;
    await this.run('清空整型号事件显示', async () => {
      await this.request('clearEvents', {}, modelId);
      if (this.state.modelId === modelId && this.selectionVersion === selectionVersion) this.patch({ selectedEventIds: [] }, modelId);
      await this.poll(modelId, selectionVersion);
    }, modelId);
  }

  async controlProfile(profileId: string, op: string) {
    const modelId = this.state.modelId, selectionVersion = this.selectionVersion;
    if (!modelId) return;
    await this.run(op === 'stopAll' ? '停止所有监视' : '更新监视状态', async () => {
      await this.request(op, op === 'stopAll' ? {} : { profileId }, modelId);
      await this.refresh(modelId);
    }, modelId);
  }

  selectExplorerProfile(profileId: string) { this.select(profileId); this.patch({ explorerTab: 'activity' }); }

  open(profile?: Json, template?: Json) {
    const profileId = profile?.profile_id;
    if (this.isLocked() || (profileId && this.isProfileLocked(profileId))) {
      this.patch({ error: '当前准则正在运行或已暂停，配置编辑已锁定。' });
      return;
    }
    const value = copy(profile ?? newProfile());
    if (template) { value.name = template.name; value.description = template.description ?? ''; }
    this.patch({ editor: { profile: value, selected: value.groups[0]?.rules[0]?.rule_id ?? value.groups[0]?.group_id, selection: [], dirty: false, template, criterion: undefined, boundary: undefined }, dialog: undefined, error: '' });
  }

  edit(patch: Json) {
    if (!this.state.editor) return;
    if (this.isLocked() && ('profile' in patch || patch.dirty === true)) return;
    this.patch({ editor: { ...this.state.editor, ...patch } });
  }

  modify(fn: (profile: Json) => void) {
    if (!this.state.editor || this.isLocked()) return;
    const profile = copy(this.state.editor.profile);
    fn(profile);
    this.edit({ profile, dirty: true });
    this.patch({ error: '', errorLocation: undefined });
  }

  async save(close = false) {
    const modelId = this.state.modelId, selectionVersion = this.selectionVersion, editor = this.state.editor;
    if (!editor || editor.criterion || editor.boundary || this.state.browsing || this.isLocked()) return;
    await this.run('保存准则', async () => {
      const profile = persistableProfile(editor.profile);
      if (editor.template) await this.request('template.save', { template: { ...editor.template, name: profile.name, description: profile.description, profile } }, modelId);
      else {
        const result = await this.request('save', { profile }, modelId);
        if (this.state.modelId === modelId && this.selectionVersion === selectionVersion) this.patch({ selected: result.profile.profile_id }, modelId);
      }
      if (this.state.modelId !== modelId || this.selectionVersion !== selectionVersion) return;
      this.patch({ editor: close ? undefined : { ...editor, dirty: false } }, modelId);
      await this.refresh(modelId);
    }, modelId);
  }

  async instantiate(templateId: string) {
    const modelId = this.state.modelId, selectionVersion = this.selectionVersion;
    if (!modelId || this.isLocked()) return;
    await this.run('读取模板匹配结果', async () => {
      const result = await this.request('template.instantiate', { templateId }, modelId);
      if (this.state.modelId === modelId && this.selectionVersion === selectionVersion)
        this.patch({ dialog: { kind: 'template-create', profile: result.profile, validation: result.validation, name: result.profile.name } }, modelId);
    }, modelId);
  }

  async control(op: string) {
    const modelId = this.state.modelId, profileId = this.state.selected;
    if (!modelId || !profileId) return;
    await this.run('更新监视状态', async () => {
      await this.request(op, { profileId }, modelId);
      await this.refresh(modelId);
    }, modelId);
  }

  compose(definitions: Json[], page: string) {
    if (this.isLocked()) { this.patch({ error: '当前准则正在运行或已暂停，无法从遥测创建规则草稿。' }); return; }
    this.patch({ composer: { definitions: copy([...new Map(definitions.map(definition => [definition.id, definition])).values()]), page, target: '', name: '新监视准则', groupId: '', groupName: '常规监视' } });
  }

  composed() {
    if (this.isLocked() || !this.state.composer) return;
    const composer = this.state.composer;
    const profile = copy(this.state.profiles.find(value => value.profile_id === composer.target) ?? newProfile());
    if (!composer.target) { profile.name = composer.name; profile.groups = []; }
    let group = profile.groups.find((value: Json) => value.group_id === composer.groupId);
    if (!group) { group = { group_id: uid('group'), name: composer.groupName || '常规监视', rules: [] }; profile.groups.push(group); }
    group.rules.push(...composer.definitions.map(newRule));
    this.patch({ composer: undefined });
    this.open(profile);
    this.edit({ selected: group.rules.at(-composer.definitions.length)?.rule_id, dirty: true });
  }
}
