import { retainedPanel } from './retained-panel.js';
import { notifyCommandChange, watchCommandChanges } from './command-notifications.js';
import { useSearchHighlight, ClearSearch } from './search-highlight.js';
import { createWindowBridge } from './window-bridge-client.js';
import { ownedPanel, PanelOwnership, panelGroup } from './panel-ownership.js';
import { commandDragProps, libraryCommandDrag } from './command-drag.js';
import { FloatingMessage, FloatingMessages } from './floating-messages.js';
import { defaultCategoryDirectory, groupRegisteredFiles } from './registered-directory.js';
import { FirmwareGroup } from './firmware-group.js';
import { UnavailableSources } from './unavailable-sources.js';
import { directoryFileActions } from './directory-file-actions.js';
import { categoryPaths, COMMAND_CATEGORY, isProtocolDirectory, RESOURCE_CATEGORIES, RESOURCE_KINDS, RESOURCE_KIND_LABELS, resourceCategory, type ResourceKind } from '../../vtsuite-library/src/resource-kinds.js';
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type { PropsRuntime, PropsRenderSlots, PropsRenderFactories } from '@deepseek-ai/dsh-client-ui-slots';
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client';
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client';
import type {} from '@deepseek-ai/dsh-api-remotes/client';
import type { ISessions, SessionReference } from '@deepseek-ai/dsh-api-session-controller/client';
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client';
import type { UiModel, UiSource, UiResource, UiResult } from './remote.js';
import { uiResourceId as resourceId } from './remote.js';
import { ProtocolImportDialog, type ImportProtocolFile, type ImportProtocolTarget } from './resource-import-dialogs.js';
import type { EventRequest } from '../../vtsuite-events/src/types.js';
import { EventPanel } from '../../vtsuite-events/src/client.js';
import type { VTSuiteWorkbench } from './workbench.js';
import type { ModelCommunicationSettings } from '../../vtsuite-library/src/catalog/communication-settings.js';
import type { DirectoryBrowseChild as BrowseChild } from './directory-browser.js';
import styles from './styles.css';
import typography from './typography.css';
import workbenchHeader from './workbench-header.css';
import { registerSharedSidebar } from './shared-sidebar.js';
import { SatelliteMark } from './icons.js';
import { NativeAgentPane } from './agent.js';
import { pickDesktopFile } from './pickers.js';
import { applyInitialStandaloneBounds, formatStandaloneTitle, getStandaloneWindow, getWindowId, isStandaloneWindow } from './standalone-window.js';
import type {} from './workbench.js';
import { FishLogo } from '@deepseek-ai/dsh-client-ui-primitives';

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap { 'vtsuite.agent': { kind: 'single'; scope: 'session' } }
}
declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap { vtsuiteLibraryAgent: unknown }
}
const PANEL = 'vtsuite-library' as MainPanelId;
const CATEGORIES: readonly string[] = RESOURCE_CATEGORIES;
const FIRMWARE_CATEGORY = '固件与符号';
const FIRMWARE_EXTENSIONS = new Set(['.out', '.elf', '.axf']);
const isFirmware = (source: UiSource) => source.type === 'file' && FIRMWARE_EXTENSIONS.has(source.absolutePath.match(/\.[^.\\/]+$/)?.[0]?.toLocaleLowerCase() ?? '');
type Dialog = { kind: 'organize'; model: UiModel } | { kind: 'model'; model?: UiModel } | { kind: 'copy-model'; model: UiModel } | { kind: 'root'; model: UiModel } | { kind: 'source'; modelId: string; type: 'file' | 'directory'; source?: UiSource; category?: string; draft?: { path: string; name: string; resourceKind: ResourceKind } } | { kind: 'remove-unavailable'; model: UiModel; sources: UiSource[] } | { kind: 'remove-source'; source: UiSource } | { kind: 'remove-model'; model: UiModel } | null;
interface ViewState { directoryRevision: number; models: UiModel[]; sources: UiSource[]; selectedId: string; loading: boolean; busy: boolean; error: string; notice: string; dialog: Dialog; results: UiResource[]; searchStatus: string; preview: string; previewResourceId: string; sidebarCollapsed: boolean; authorListHidden?: boolean; searchOpen: boolean; nextOffset: number | null; communicationRevisionByModel: Record<string, string>; catalogPath?: string;
  catalogSelection?: { source: string; candidates: {path:string; source:string}[] };
  runtimeIdentity?: { profileId:string; instanceId:string; pid?:number; state:string };
}
type Call = (operation: string, args: Record<string, unknown>) => Promise<UiResult>;
interface PanelWebView {
  postMessage(value: string): void;
  addEventListener(name: 'message', callback: (e: MessageEvent) => void): void;
  removeEventListener(name: 'message', callback: (e: MessageEvent) => void): void;
}
// WebView2 also hosts ordinary DSH Web pages. Only VTSuite.Panel gets native
// placement bounds in its launch payload and handles the close handshake.
const nativeView = () => getStandaloneWindow()?.bounds
  ? (window as Window & { chrome?: { webview?: PanelWebView } }).chrome?.webview
  : undefined;
function isWebPage() {
  return /^https?:$/.test(window.location.protocol) && !('dshDesktop' in window) && !nativeView();
}

export class LibraryController {
  mainScrollTop = 0;
  resourceQuery = '';
  private activeSearchQuery = '';
  private searchEpoch = 0;
  private readEpoch = 0;
  agentExpanded = !isStandaloneWindow() && window.innerWidth >= 1240;
  private state: ViewState = { directoryRevision: 0, models: [], sources: [], selectedId: '', loading: true, busy: false, error: '', notice: '', dialog: null, results: [], searchStatus: '', preview: '', previewResourceId: '', sidebarCollapsed: false, searchOpen: false, nextOffset: null, communicationRevisionByModel: {} };
  private listeners = new Set<() => void>();
  private refreshTask?: Promise<void>;
  private refreshDirectories = false;
  private catalogRevision?: string;
  private contentRevision?: string;
  private modelRevision = 0;
  private checkingCatalog = false;
  private noticeTimer?: ReturnType<typeof setTimeout>;
  private generation = 0;
  private connected = true;
  readonly call: Call;
  constructor(request: Call) {
    this.call = async (operation, args) => {
      const generation = this.generation;
      if (!this.connected || this.windows.closed) throw new Error(this.state.error || '当前窗口已暂停。');
      const result = await request(operation, args);
      if (generation !== this.generation || this.windows.closed) throw new Error('连接已变化，请重新核对。');
      return result;
    };
  }
  connectionChanged(connected: boolean) {
    if (this.windows.closed) return;
    this.generation++;
    this.connected = connected;
    this.refreshTask = undefined;
    this.checkingCatalog = false;
    if (connected) return this.refresh();
    this.patch({error:'与后台连接中断，正在重连…'});
  }
  freeze(reason: string) {
    if (this.windows.closed) return;
    this.generation++;
    this.windows.stop();
    this.windowError(reason);
  }
  private accepts(result: UiResult) {
    const expected = this.windows.backend || this.windows.config?.backendInstanceId;
    if (expected && result.backendInstanceId && result.backendInstanceId !== expected)
      this.freeze('后台服务已重启，请重新打开 VTSuite。');
    return this.connected && this.windows.acceptsRevision(result) &&
      typeof result.backendInstanceId === 'string' && !!result.backendInstanceId && Array.isArray(result.windows) &&
      Number(result.modelRevision ?? 0) >= this.modelRevision;
  }
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  patch(patch: Partial<ViewState>) {
    if (Object.prototype.hasOwnProperty.call(patch, 'notice')) {
      clearTimeout(this.noticeTimer);
      this.noticeTimer = patch.notice ? setTimeout(() => this.patch({ notice: '' }), 3000) : undefined;
    }
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }
  dispose() { this.connected = false; this.generation++; clearTimeout(this.noticeTimer); this.listeners.clear(); }
  publishCommunicationRevision(modelId: string, settings: ModelCommunicationSettings) {
    if (!modelId || !settings.revision || this.state.communicationRevisionByModel[modelId] === settings.revision) return;
    notifyCommandChange(modelId, 'routes');
    this.patch({ communicationRevisionByModel: { ...this.state.communicationRevisionByModel, [modelId]: settings.revision } });
  }
  private publishing = false;
  readonly windows = new PanelOwnership(() => { if (!this.publishing) this.patch({}); });
  readonly windowClientId = this.windows.clientId;
  private switching = false;
  windowNotify?: (text: string, error: boolean) => void;
  private windowError(error: string) {
    this.patch({ error });
    this.windowNotify?.(error, true);
  }
  showOwnedPanel: (id: string) => void = () => {};
  isPanelOwner(panelId: string) { return this.windows.owner(panelId); }
  detachedWindow(panelId: string) { return this.windows.find(panelId); }
  private readonly panelLeaves = new Map<string, (go: () => void) => void>();
  beforePanelLeave(id: string, ask: (go: () => void) => void) {
    this.panelLeaves.set(id, ask);
    return () => { if (this.panelLeaves.get(id) === ask) this.panelLeaves.delete(id); };
  }
  navigateFrom(id: string | null, go: () => void) {
    const ask = id && this.panelLeaves.get(id);
    if (ask) ask(go); else go();
  }
  registerPanelGuard(panelId: string, check: () => string | undefined) { return this.windows.register(panelId, check); }
  beforePanelTransfer(panelId: string, save: () => Promise<void>) { return this.windows.before(panelId, save); }
  windowContext() { return { ...this.windows.context(), modelRevision: this.modelRevision }; }

  async checkWindowOwner(panelId: string, modelId: string) {
    const result = await this.call('window_list', {});
    if (!this.accepts(result)) throw new Error('窗口状态已过期，请核对后重新操作。');
    this.windows.accept(result);
    if (this.switching || !this.isPanelOwner(panelId) || !modelId || modelId !== this.state.selectedId ||
        result.backendInstanceId !== this.windows.backend || result.modelRevision !== this.modelRevision ||
        modelId !== result.activeModelId) throw new Error('当前窗口或型号已变更，请核对后重新操作。');
  }

  private applySelection(id: string, snapshot: Partial<ViewState> = {}) {
    this.searchEpoch++;
    this.readEpoch++;
    this.patch({ ...snapshot, selectedId: id, results: [], searchStatus: '', preview: '', previewResourceId: '', error: '', notice: '', searchOpen: false, nextOffset: null });
  }

  syncWindows(result: UiResult, heartbeat = false, snapshot?: Partial<ViewState>) {
    if (!this.accepts(result) || this.switching) return false;
    const revision = Number(result.modelRevision ?? 0);
    const id = String(result.activeModelId ?? '');
    const models = snapshot?.models ?? this.state.models;
    if (this.windows.suspended && this.state.selectedId && id && id !== this.state.selectedId) {
      this.freeze('暂停期间型号已切换，请在主窗口重新打开。');
      return false;
    }
    if (this.state.selectedId && id && id !== this.state.selectedId) {
      const reason = this.windows.guard();
      if (reason) {
        const warning = '主窗口已切换型号，当前仍在原型号。' + reason;
        if (this.state.error !== warning) this.windowError(warning);
        return false;
      }
    }
    const selected = id && models.some(m => m.id === id) ? id : '';
    const changing = !!selected && selected !== this.state.selectedId;
    // Publish the catalog, active model and ownership in one notification.
    this.publishing = changing || !!snapshot;
    try { this.windows.accept(result, heartbeat); }
    finally { this.publishing = false; }
    if (this.windows.closed) return false;
    if (selected || snapshot) this.modelRevision = revision;
    if (snapshot) {
      this.catalogRevision = typeof result.catalogRevision === 'string' ? result.catalogRevision : undefined;
      this.contentRevision = typeof result.contentRevision === 'string' ? result.contentRevision : undefined;
    }
    if (changing || (snapshot && this.state.selectedId && !models.some(m => m.id === this.state.selectedId)))
      this.applySelection(selected, snapshot);
    else if (snapshot) this.patch(snapshot);
    return true;
  }

  async select(id: string) {
    if (this.windows.closed || this.switching || this.windows.config || (id === this.state.selectedId && this.modelRevision)) return;
    const blocked = this.windows.guard() || this.windows.all.find(w => w.guardReason)?.guardReason;
    if (blocked) { this.windowError(blocked); return; }
    this.switching = true;
    try {
      const result = await this.call('window_set_model', { modelId: id, expectedModelRevision: this.modelRevision });
      if (!this.accepts(result)) return;
      this.windows.accept(result);
      const revision = Number(result.modelRevision ?? 0);
      if (revision < this.modelRevision || (result.activeModelId && result.activeModelId !== id)) return;
      this.modelRevision = revision;
      this.applySelection(id);
    } catch (error) {
      this.windowError(message(error));
    } finally { this.switching = false; }
  }

  private popups = new Map<string, Window>();
  private launching = new Set<string>();
  async openPluginWindow(pluginId: string, label: string, screenPoint?: { x: number; y: number }) {
    const group = panelGroup(pluginId);
    if (this.windows.closed || this.windows.config || this.launching.has(group) || this.switching) return;
    this.launching.add(group);
    const web = isWebPage();
    const existing = this.detachedWindow(pluginId);
    let popup: Window | null = null;
    try {
      if (!existing) {
        const guard = this.windows.guard(pluginId);
        if (guard) throw new Error(guard);
        // Reserve during the mouse gesture, before any asynchronous save or RPC.
        if (web) {
          const point = screenPoint ? ',left=' + Math.round(screenPoint.x - 100) + ',top=' + Math.round(screenPoint.y - 40) : '';
          popup = window.open('about:blank', '_blank', 'popup,width=1240,height=820,resizable=yes' + point);
          if (!popup) throw new Error('浏览器已拦截独立窗口，请允许当前 DSH 站点弹出窗口。');
          popup.opener = null;
          popup.document.title = label;
        }
        await this.windows.prepare(pluginId);
        if (popup?.closed) return;
        this.windows.setPending(pluginId, true);
      } else if (web) {
        this.popups.get(group)?.focus();
      }
      const result = await this.call('window_open', {
        pluginId, label, presentation: web ? 'web' : 'desktop', modelId: this.state.selectedId,
        ...(screenPoint ? { screenX: screenPoint.x, screenY: screenPoint.y } : {}),
      });
      this.syncWindows(result);
      if (web && !result.reused) {
        try {
          if (!popup || popup.closed || typeof result.webHash !== 'string' || !result.webHash.startsWith('#vtsuite-window='))
            throw new Error('独立窗口已关闭，请重试。');
          const url = new URL(window.location.href);
          url.search = '';
          url.hash = result.webHash;
          popup.location.replace(url.href);
          this.popups.set(group, popup);
          popup = null;
        } catch (error) {
          this.syncWindows(await this.call('window_cancel', { windowId: result.windowId, backendInstanceId: result.backendInstanceId }));
          throw error;
        }
      }
      this.patch({ error: '', notice: result.reused ? '已请求定位「' + label + '」' : '正在打开「' + label + '」' });
      return result;
    } catch (error) { this.windowError(message(error)); }
    finally {
      popup?.close();
      if (this.windows.pending(pluginId)) this.windows.setPending(pluginId, false);
      this.launching.delete(group);
    }
  }

  async returnPanel() {
    const config = this.windows.config;
    if (!config || !this.isPanelOwner(config.pluginId)) return;
    try {
      await this.windows.prepare(config.pluginId);
      this.windows.setPending(config.pluginId, true);
      await this.call('window_close', this.windows.context());
      this.windows.stop();
      // The desktop host parks or closes the shell after switching ownership.
      if (!nativeView()) window.close();
    } catch (error) {
      nativeView()?.postMessage('vtsuite:close-cancelled');
      this.windows.setPending(config.pluginId, false);
      this.patch({ error: message(error) });
    }
  }

  async scanBinLibraries(modelId: string) {
    const result = await this.call('scan_bin_libraries', { modelId });
    notifyCommandChange(modelId, 'bins');
    const errors = Array.isArray(result.errors) ? result.errors.map(String) : [];
    if (result.skipped) errors.push(`跳过 ${result.skipped} 个缺少主控索引的 BIN，请用「导入指令库」导入完整目录。`);
    return { scanned: Number(result.scanned), errors };
  }
  async refreshResources(modelId: string) {
    await this.refresh();
    // A general refresh must not reopen commands the user deliberately unloaded.
    if (this.state.selectedId === modelId) notifyCommandChange(modelId, 'bins');
  }
  async loadBinDirectory(source: UiSource, relativePath: string) {
    if (source.resourceKind !== 'command_library' || source.type !== 'directory' ||
        source.modelId !== this.state.selectedId) return;
    try {
      const result = await this.call('bin_workset_open', {
        modelId: source.modelId, resourceId: resourceId(source.id, relativePath),
      });
      notifyCommandChange(source.modelId, 'bins');
      if (source.modelId === this.state.selectedId) this.patch({ notice: `已加载 ${Number(result.openedCount)} 个 BIN。` });
    } catch (error) { if (source.modelId === this.state.selectedId) this.patch({ error: message(error) }); }
    await this.refresh();
  }
  refresh(refreshDirectories = true) {
    if (this.windows.closed || !this.connected) return Promise.resolve();
    this.refreshDirectories ||= refreshDirectories;
    if (this.refreshTask) return this.refreshTask;
    const generation = this.generation;
    this.refreshTask = (async () => {
      try {
        const result = await this.call('snapshot', { refreshDirectories: this.refreshDirectories });
        if (generation !== this.generation) return;
        const changeDirectories = this.refreshDirectories || result.catalogRevision !== this.catalogRevision || result.contentRevision !== this.contentRevision;
        const models = result.models ?? [], sources = result.sources ?? [];
        const catalogPath = typeof result.catalogPath === 'string' ? result.catalogPath : undefined;
        if (!this.syncWindows(result, false, { models, sources, catalogPath, loading: false,
          catalogSelection: result.catalogSelection as ViewState['catalogSelection'],
          runtimeIdentity: result.runtimeIdentity as ViewState['runtimeIdentity'],
          ...(this.state.error === '与后台连接中断，正在重连…' ? {error:''} : {}),
          directoryRevision: this.state.directoryRevision + (changeDirectories ? 1 : 0) })) return;
        if (!this.windows.config && !models.some(m => m.id === result.activeModelId)) {
          const preferred = models.find(m => m.id === this.state.selectedId) ?? models[0];
          if (preferred || result.activeModelId) await this.select(preferred?.id ?? '');
        }
      } catch (error) {
        if (generation === this.generation && !this.windows.closed) this.patch({ loading:false, error:message(error) });
      } finally {
        if (generation === this.generation) { this.refreshDirectories = false; this.refreshTask = undefined; }
      }
    })();
    return this.refreshTask;
  }
  async checkCatalog() {
    if (!this.connected || this.windows.closed || this.checkingCatalog || this.refreshTask || this.state.busy) return;
    const generation = this.generation;
    this.checkingCatalog = true;
    try {
      const result = await this.call('catalog_status', {});
      if (generation !== this.generation || this.refreshTask || !this.accepts(result)) return;
      if (result.catalogRevision !== this.catalogRevision) {
        if (!this.state.busy) await this.refresh();
      } else this.syncWindows(result);
    } catch {
      // The next poll can recover from a transient connection error.
    } finally { if (generation === this.generation) this.checkingCatalog = false; }
  }
  async perform(operation: string, args: Record<string, unknown>, notice: string, closeDialog = false) {
    if (this.state.busy) return;
    this.patch({ busy: true, error: '', notice: '' });
    try {
      const result = await this.call(operation, args);
      if (result.cancelled === true) return;
      if (operation === 'firmware_select' && typeof args.modelId === 'string')
        notifyCommandChange(args.modelId, 'firmware');
      if (this.refreshTask) await this.refreshTask;
      await this.refresh();
      if (['model_create', 'project_initialize'].includes(operation) && result.modelId) await this.select(result.modelId);
      const detail = operation === 'project_organize' || operation === 'source_unregister_unavailable' ? result.message : operation === 'model_copy' ? `已创建独立型号、六个标准目录和新 DSH 工作区；复制 ${result.copiedSourceCount ?? 0} 项主目录外引用，未复制历史会话。` : undefined;
      const skipped = operation === 'model_copy' && Array.isArray(result.skippedModelRootSources) && result.skippedModelRootSources.length ? ` 主目录内 ${result.skippedModelRootSources.length} 项资料未复制，请在副本中重新登记。` : '';
      this.patch({ notice: result.gitStatus ? `${notice} ${result.gitStatus}` : detail ? detail + skipped : result.status === 'OPEN_REQUEST_ACCEPTED' ? '系统已接收请求，请检查实际打开的窗口。' : notice, ...(closeDialog ? { dialog: null } : {}) });
      return result;
    } catch (error) { this.patch({ error: message(error) }); }
    finally { this.patch({ busy: false }); }
  }
  get resultQuery() { return this.activeSearchQuery; }
  clearSearch() {
    this.searchEpoch++;
    this.readEpoch++;
    this.resourceQuery = this.activeSearchQuery = '';
    this.patch({ searchOpen: false, results: [], searchStatus: '', nextOffset: null, preview: '', previewResourceId: '' });
  }
  async search(query: string, offset = 0) {
    const epoch = ++this.searchEpoch;
    this.readEpoch++;
    if (offset) query = this.activeSearchQuery;
    else this.activeSearchQuery = query;
    const modelId = this.state.selectedId;
    this.patch({ error: '', preview: '', previewResourceId: '', searchOpen: true, ...(!offset && { results: [], searchStatus: '', nextOffset: null }) });
    try {
      const result = await this.call('resource_search', { query, modelId, limit: offset ? 100 : 50, offset });
      if (epoch !== this.searchEpoch || modelId !== this.state.selectedId) return;
      const results = offset ? [...this.state.results, ...(result.results ?? [])] : result.results ?? [];
      const warnings = result.reasons?.filter(reason => reason !== 'MAX_RESULTS') ?? [];
      this.patch({ results, nextOffset: result.nextOffset ?? null, searchStatus: warnings.length ? `部分结果：${warnings.join('、')}` : result.nextOffset != null ? `已找到 ${results.length} 个文件，可继续加载` : `找到 ${results.length} 个文件` });
    } catch (error) { if (epoch === this.searchEpoch) this.patch({ error: message(error) }); }
  }
  async read(resource: UiResource) {
    const epoch = ++this.readEpoch, modelId = this.state.selectedId;
    this.patch({ error: '', preview: '', previewResourceId: resource.resourceId });
    try { const result = await this.call('resource_read', { resourceId: resource.resourceId, maxChars: 8000 }); if (epoch === this.readEpoch && modelId === this.state.selectedId) this.patch({ preview: result.text ?? '' }); }
    catch (error) { if (epoch === this.readEpoch) this.patch({ error: message(error) }); }
  }
  async bindSession(modelId: string, sessionId: string) {
    await this.call('session_bind', { modelId, sessionId });
    if (this.refreshTask) await this.refreshTask;
    await this.refresh();
  }
}
function message(error: unknown) { return error instanceof Error ? error.message : String(error); }
function useLibrary(controller: LibraryController) { return useSyncExternalStore(controller.subscribe, controller.getSnapshot); }
function Glyph({ kind }: { kind: 'file' | 'directory' }) {
  return <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">{kind === 'directory' ? <path d="M3 6h7l2 3h9v11H3V6z"/> : <path d="M6 3h8l4 4v14H6V3zM14 3v5h4M9 12h6M9 16h6"/>}</svg>;
}

export function mountLibrary(root: Context, { eventsEnabled, disabled, initializeLibrary }: {
  eventsEnabled: boolean; disabled?: string[]; initializeLibrary?: (controller: LibraryController) => void;
}) {
  // Host and Client both augment Cordis Context in the workspace typecheck.
  // The browser half explicitly selects the documented Client sessions face.
  const ctx = root as unknown as Omit<Context, 'sessions'> & { sessions: ISessions };
  const remote = ctx.remote as unknown as { vtsuiteLibrary: { request(operation: string, args: Record<string, unknown>): Promise<{ ok: boolean; value?: UiResult; error?: { message: string; code: string } }> } };
  const call: Call = async (operation, args) => {
    const response = await remote.vtsuiteLibrary.request(operation, args);
    if (!response.ok) throw new Error(response.error?.message ?? 'Host 连接失败，请刷新或重启开发 Profile。');
    const result = response.value!;
    if (operation === 'communication.review' && result.status === 'REVIEW_REQUIRED') return result;
    if (!['OK', 'PARTIAL_RESULT', 'OPEN_REQUEST_ACCEPTED', 'IMPORT_REVIEW_REQUIRED'].includes(result.status)) throw new Error(`${result.status}：${result.message ?? '操作未完成'}`);
    return result;
  };
  const controller = new LibraryController(call);
  initializeLibrary?.(controller);
  const events = ctx.remote as unknown as {
    vtsuiteEvents: { request(operation: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ ok: boolean; value?: Awaited<ReturnType<EventRequest>>; error?: { message: string } }> };
  };
  const requestEvents: EventRequest = async (operation, args, signal) => {
    const result = await events.vtsuiteEvents.request(operation, args, signal);
    if (!result.ok || !result.value) throw new Error(result.error?.message ?? '事件记录服务连接失败。');
    return result.value;
  };
  const pickEventDirectory = () => {
    const desktop = (globalThis as unknown as { __DSH_DIRECTORY_PICKER__?: { pick(): Promise<string | null> } }).__DSH_DIRECTORY_PICKER__;
    return desktop ? desktop.pick() : ctx.uiWorkspace.pickDirectory();
  };
  const EventLog: VTSuiteWorkbench['EventLog'] = !eventsEnabled ? () => null : props => <EventPanel {...props} request={requestEvents} onPickDirectory={pickEventDirectory}
    onHistory={event => {
      const history = workbench.links?.history;
      if (!history) { notify('请先启用历史查询。', true); return; }
      if (props.modelId !== controller.getSnapshot().selectedId || (event.modelId && event.modelId !== props.modelId)) {
        notify('记录与当前型号不一致，未转入历史查询。', true);
        return;
      }
      history.fromEvent({...event, modelId:props.modelId});
    }}/>;
  const workbench: VTSuiteWorkbench = { library: controller, EventLog, disabled: new Set(disabled) };
  let bridgeNotice: { text: string; error: boolean } | undefined;
  const listeners = new Set<() => void>();
  const notify = (text: string, error: boolean) => {
    bridgeNotice = text ? { text, error } : undefined;
    for (const listener of listeners) listener();
  };
  controller.windowNotify = notify;
  const bridge = createWindowBridge(workbench, notify);
  workbench.links = bridge.links;
  ctx.provide('vtsuiteWorkbench', workbench);
  ctx.effect(() => bridge.start());
  function WindowNotice() {
    const notice = useSyncExternalStore(fn => { listeners.add(fn); return () => listeners.delete(fn); }, () => bridgeNotice);
    if (!notice) return null;
    return <FloatingMessages><FloatingMessage text={notice.text} tone={notice.error ? 'error' : 'info'}
      dismiss={() => notify('', false)} timeout={notice.error ? 8000 : 2200}/></FloatingMessages>;
  }
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'vtsuite-window-notice' }, WindowNotice));
  ctx.effect(() => { const style = document.createElement('style'); style.dataset.pluginCss = '@vtsuite/library-ui'; style.textContent = typography + styles + workbenchHeader; document.head.append(style); return () => style.remove(); });

  function EmbeddedAgent(props: PropsRuntime<'vtsuite.agent'> & PropsRenderFactories) {

    return <div className="vt-native-agent">{props.renderFactorySlot('conversation.content', { variant: 'embedded', phase: 'active', hero: false })}</div>;
  }

  function DshSessionContext(props: { sessionId: string | undefined }) {
    const sessionId = props.sessionId;
    const sessionIdRef = useRef(sessionId); sessionIdRef.current = sessionId;
    const panel = useRef<HTMLDetailsElement>(null);
    const trigger = useRef<HTMLElement>(null);
    const closePanel = () => { panel.current?.removeAttribute('open'); };
    const [context, setContext] = useState<{ linked: boolean; model?: { modelId: string; name: string; rootPath?: string | null }; sources?: { sourceId: string; name: string; category: string; path: string; exists: boolean }[]; errorCode?: string; message?: string }>();
    const [gitStatus, setGitStatus] = useState<UiResult>();
    const [models, setModels] = useState<UiModel[]>([]), [targetModelId, setTargetModelId] = useState(''), [busy, setBusy] = useState(false);
    const refresh = async () => {
      if (!sessionId) { setContext(undefined); return; }
      const requestedSessionId = sessionId;
      try { const result = await controller.call('agent_context', { sessionId: requestedSessionId }); if (sessionIdRef.current === requestedSessionId) setContext({ linked: result.linked === true, model: result.contextModel as { modelId: string; name: string; rootPath?: string | null } | undefined, sources: result.contextSources as unknown as { sourceId: string; name: string; category: string; path: string; exists: boolean }[] | undefined, errorCode: result.errorCode as string | undefined, message: result.message }); }
      catch (error) { if (sessionIdRef.current === requestedSessionId) setContext({ linked: false, errorCode: 'CONTEXT_UNAVAILABLE', message: message(error) }); }
    };
    const refreshModels = async () => { try { const result = await controller.call('model_list', {}); setModels(result.models ?? []); } catch { setModels([]); } };
    const refreshGit = async () => {
      if (!sessionId) { setGitStatus(undefined); return; }
      const requestedSessionId = sessionId;
      try { const result = await controller.call('project_git_diagnose', { sessionId: requestedSessionId }); if (sessionIdRef.current === requestedSessionId) setGitStatus(result); }
      catch (error) { if (sessionIdRef.current === requestedSessionId) setGitStatus({ status: 'OK', available: false, gitState: 'STATUS_READ_FAILED', target: { kind: 'session', sessionId: requestedSessionId, workingDirectory: null }, message: message(error) }); }
    };
    useEffect(() => { closePanel(); setTargetModelId(''); setContext(undefined); setGitStatus(undefined); if (!sessionId) return; void refresh(); void refreshModels(); }, [sessionId]);
    useEffect(() => {
      const outside = (event: PointerEvent) => {
        if (panel.current?.open && event.target instanceof Node && !panel.current.contains(event.target)) closePanel();
      };
      document.addEventListener('pointerdown', outside, true);
      window.addEventListener('blur', closePanel);
      return () => {
        document.removeEventListener('pointerdown', outside, true);
        window.removeEventListener('blur', closePanel);
      };
    }, []);
    const rebind = async () => {
      if (!sessionId || !targetModelId || busy) return;
      setBusy(true);
      try { await controller.call('session_bind', { modelId: targetModelId, sessionId }); await refresh(); }
      catch (error) { setContext({ linked: false, errorCode: 'REBIND_FAILED', message: message(error) }); }
      finally { setBusy(false); }
    };
    if (!sessionId) return null;
    const canRebind = context?.errorCode === 'MODEL_CONTEXT_REQUIRED' || context?.errorCode === 'SESSION_MODEL_REBIND_REQUIRED';
    const target = gitStatus?.target as { workingDirectory?: string | null } | undefined;
    const gitStateText = gitStatus?.gitState === 'BRANCH' ? `分支 ${String(gitStatus.branch ?? '未知')}${gitStatus.hasUncommittedChanges ? ` · ${String(gitStatus.changedCount ?? 0)} 项未提交修改` : ' · 工作区干净'}` : gitStatus?.gitState === 'NO_INITIAL_COMMIT' ? '仓库尚未首次提交' : gitStatus?.gitState === 'DETACHED_HEAD' ? '当前为分离 HEAD' : gitStatus?.gitState === 'NOT_A_REPOSITORY' ? '此会话工作目录不是 Git 仓库' : gitStatus?.gitState === 'SESSION_CWD_UNAVAILABLE' ? '无法读取此 DSH 会话的实际工作目录' : gitStatus?.gitState === 'STATUS_READ_FAILED' ? `Git 状态读取失败：${String(gitStatus.message ?? '')}` : '正在读取 Git 状态…';
    return <details ref={panel} className="vt-session-model-context"
      onToggle={event => {
        if (event.currentTarget.open) { void refreshModels(); void refreshGit(); }
      }}
      onBlur={event => {
        if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) closePanel();
      }}
      onKeyDown={event => {
        if (event.key !== 'Escape' || !event.currentTarget.open) return;
        event.stopPropagation();
        closePanel();
        trigger.current?.focus();
      }}>
      <summary ref={trigger}>{context?.linked && context.model ? `关联型号：${context.model.name} · 查看上下文` : '当前会话未关联型号 · 查看关联'}</summary>
      <div className="vt-session-context-body">
        <section className="vt-session-context-section" aria-label="型号关联">
          <strong>型号关联</strong>
          {context?.linked && context.model ? <>
            <span>{context.model.name} · {context.sources?.length ?? 0} 项登记资料</span>
            <code>{context.model.rootPath || '尚未设置型号主目录'}</code>
            {context.sources?.map(source => <div key={source.sourceId} className={'vt-session-source' + (source.exists ? '' : ' is-missing')}>
              <span>{source.name} · {source.category}</span>
              <code>{source.path}</code>
            </div>)}
          </> : <>
            {context?.errorCode === 'SESSION_MODEL_REBIND_REQUIRED' && models.length > 0 && <p>{context.message}</p>}
            {canRebind && models.length > 0 ? <div className="vt-session-rebind">
              <select aria-label="选择要关联的型号" value={targetModelId} onChange={event => setTargetModelId(event.target.value)}>
                <option value="">选择要关联的型号</option>
                {models.map(model => <option key={model.id} value={model.id}>{model.name}{model.code ? ` · ${model.code}` : ''}</option>)}
              </select>
              <button disabled={!targetModelId || busy} onClick={() => void rebind()}>{busy ? '正在绑定…' : '关联型号'}</button>
            </div> : <p>{canRebind ? '请先在型号工作台创建型号。' : context?.message ?? '正在读取当前会话关联…'}</p>}
          </>}
        </section>
        <section className="vt-session-context-section vt-session-git-state" aria-label="DSH 会话工作目录 Git 状态">
          <strong>当前会话工作目录</strong>
          <code>{target?.workingDirectory ?? (gitStatus ? '不可用' : '读取中…')}</code>
          <span>{gitStateText}</span>
          {typeof gitStatus?.repoRoot === 'string' && <div className="vt-session-repo"><small>Git 仓库</small><code>{gitStatus.repoRoot}</code></div>}
        </section>
      </div>
    </details>;
  }

  function Workspace(props: PropsRuntime<'main'> & PropsRenderSlots<'vtsuite.agent' | 'vtsuite.model-file-create' | 'vtsuite.model-file-import'> & PropsRenderFactories) {
    const state = useLibrary(controller), model = state.models.find(m => m.id === state.selectedId);
    const [categoryMenu, setCategoryMenu] = useState<{category:string;x:number;y:number}>();
    const [categoryDialog, setCategoryDialog] = useState<{action:'create'|'rename'|'remove';category:string;name:string}>();

    const [resourceMenu, setResourceMenu] = useState<{ source: UiSource; x: number; y: number }>();
    const [copyResource, setCopyResource] = useState<{source:UiSource;destinationId:string;filename:string;error?:string}>();
    const resourceMenuElement = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
      const element = resourceMenuElement.current;
      if (!resourceMenu || !element) return;
      element.setAttribute('popover', 'manual');
      if (!element.matches(':popover-open')) element.showPopover();
      const bounds = element.getBoundingClientRect();
      element.style.left = Math.max(4, Math.min(resourceMenu.x, window.innerWidth - bounds.width - 4)) + 'px';
      element.style.top = Math.max(4, Math.min(resourceMenu.y, window.innerHeight - bounds.height - 4)) + 'px';
    }, [resourceMenu]);
    const openResourceMenu = (event: React.MouseEvent, source: UiSource) => {
      event.preventDefault();
      event.stopPropagation();
      setCategoryMenu(undefined);
      newResource.current?.removeAttribute('open');
      const anchor = event.currentTarget.getBoundingClientRect();
      setResourceMenu({ source, x: event.clientX || anchor.left, y: event.clientY || anchor.bottom });
    };
    const newResource = useRef<HTMLDetailsElement>(null);
    useEffect(() => {
      const pointer = (event: PointerEvent) => {
        if (!(event.target instanceof Element) || !event.target.closest('.vt-resource-context')) { setResourceMenu(undefined); setCategoryMenu(undefined); }
        if (event.target instanceof Node && !newResource.current?.contains(event.target)) newResource.current?.removeAttribute('open');
      };
      const key = (event: KeyboardEvent) => {
        if (event.key === 'Escape') { setResourceMenu(undefined); setCategoryMenu(undefined); newResource.current?.removeAttribute('open'); }
      };
      document.addEventListener('pointerdown',pointer);
      document.addEventListener('keydown',key);
      return () => { document.removeEventListener('pointerdown',pointer); document.removeEventListener('keydown',key); };
    }, []);
    useEffect(()=>setResourceMenu(undefined),[state.selectedId]);
    const mainScroll = useRef<HTMLElement>(null);
    const searchAnchor = useRef<HTMLElement>(null);
    const searchPopup = useRef<HTMLElement>(null);
    const [popupLayout, setPopupLayout] = useState({ height: 300, above: false, left: 0, width: 300, top: 0, bottom: 0 });
    useLayoutEffect(() => { if (mainScroll.current) mainScroll.current.scrollTop = controller.mainScrollTop; }, []);
    const sources = state.sources.filter(source => source.modelId === state.selectedId);
    const regularSources = sources.filter(source => !isFirmware(source));
    const resourceTree = groupRegisteredFiles(regularSources);
    const categories = categoryPaths([...CATEGORIES, ...(model?.telemetryCategories ?? []), ...regularSources.map(resourceCategory)]);
    const childrenByCategory = new Map<string, string[]>();
    for (const category of categories) {
      const parent = category.slice(0, Math.max(0, category.lastIndexOf('/')));
      const siblings = childrenByCategory.get(parent) ?? [];
      siblings.push(category);
      childrenByCategory.set(parent, siblings);
    }
    const [agentExpanded, setAgentExpanded] = useState(controller.agentExpanded), [query, setQuery] = useState(controller.resourceQuery);
    const highlight = useSearchHighlight(controller.resultQuery);
    const [collapsedGroups, setCollapsedGroups] = useState<string[]>([]);
    const [expandedDirectories, setExpandedDirectories] = useState<Set<string>>(() => new Set());
    const [directoryCounts, setDirectoryCounts] = useState<Map<string, number>>(() => new Map());
    const updateDirectoryCount = useCallback((key: string, count: number | undefined) => {
      setDirectoryCounts(counts => {
        if (counts.get(key) === count) return counts;
        const next = new Map(counts);
        if (count === undefined) next.delete(key);
        else next.set(key, count);
        return next;
      });
    }, []);
    const [firmwareStatus, setFirmwareStatus] = useState<UiResult | undefined>();
    const [gitStatus, setGitStatus] = useState<UiResult | undefined>();
    const [protocolImport, setProtocolImport] = useState<{ sourceName: string; sourceFiles: ImportProtocolFile[]; targets: ImportProtocolTarget[]; initialSourceResourceId?: string } | null>(null);
    useEffect(() => {
      if (!model) { setCollapsedGroups([]); setGitStatus(undefined); return; }
      try { const raw = localStorage.getItem(`vtsuite.resource-groups.${model.id}`); setCollapsedGroups(raw ? JSON.parse(raw) as string[] : []); }
      catch { setCollapsedGroups([]); }
      let current = true;
      void controller.call('project_git_diagnose', { modelId: model.id }).then(value => { if (current) setGitStatus(value); }).catch(error => { if (current) setGitStatus({ status: 'STATUS_READ_FAILED', message: message(error) }); });
      return () => { current = false; };
    }, [model?.id]);
    useEffect(() => setFirmwareStatus(undefined), [model?.id]);
    useEffect(() => {
      if (!model) return;
      let revision = 0;
      const refresh = async () => {
        const ticket = ++revision;
        try {
          const result = await controller.call('firmware_status', { modelId: model.id });
          if (ticket === revision) setFirmwareStatus(result);
        } catch (error) {
          if (ticket === revision) setFirmwareStatus({ status: 'TC_UNAVAILABLE', message: message(error) });
        }
      };
      void refresh();
      const stop = watchCommandChanges(model.id, kind => { if (kind === 'firmware') void refresh(); });
      return () => { ++revision; stop?.(); };
    }, [model?.id, state.directoryRevision]);
    const toggleGroup = (category: string) => {
      if (!model) return;
      const next = collapsedGroups.includes(category) ? collapsedGroups.filter(value => value !== category) : [...collapsedGroups, category];
      setCollapsedGroups(next);
      try { localStorage.setItem(`vtsuite.resource-groups.${model.id}`, JSON.stringify(next)); } catch { /* Storage can be disabled by the host profile. */ }
    };
    useLayoutEffect(() => {
      if (!state.searchOpen) return;
      const update = () => {
        const rect = searchAnchor.current?.getBoundingClientRect();
        if (!rect) return;
        const below = window.innerHeight - rect.bottom - 24;
        const above = rect.top - (mainScroll.current?.getBoundingClientRect().top ?? 0) - 16;
        const placeAbove = below < 180 && above > below;
        setPopupLayout({ height: Math.max(120, Math.min(460, placeAbove ? above : below)), above: placeAbove, left: rect.left, width: rect.width, top: rect.bottom + 6, bottom: window.innerHeight - rect.top + 6 });
      };
      update();
      const popup = searchPopup.current;
      const dismiss = (event: Event) => { if ((event as Event & { newState: string }).newState === 'closed') controller.patch({ searchOpen: false }); };
      popup?.addEventListener('toggle', dismiss);
      popup?.showPopover();
      const observer = new ResizeObserver(update);
      if (mainScroll.current) observer.observe(mainScroll.current);
      const main = mainScroll.current;
      main?.addEventListener('scroll', update, { passive: true });
      window.addEventListener('resize', update);
      return () => { observer.disconnect(); popup?.removeEventListener('toggle', dismiss); main?.removeEventListener('scroll', update); window.removeEventListener('resize', update); };
    }, [state.searchOpen, agentExpanded]);
    useEffect(() => { controller.agentExpanded = agentExpanded; }, [agentExpanded]);
    const accessible = sources.filter(s => s.exists).length;
    const status = !sources.length ? '暂无资料' : accessible !== sources.length ? '部分不可访问' : model?.hasFiles ? '资料可访问' : model?.contentUnknown ? '资料状态待检查' : '目录已就绪';
    const statusClass = accessible !== sources.length ? 'warning' : model?.hasFiles ? '' : 'neutral';
    const add = (type: 'file' | 'directory', category?: string) => model && controller.patch({ dialog: { kind: 'source', modelId: model.id, type, category } });
    const openProtocolImport = async (source: UiSource) => {
      if (!model) return;
      try {
        const result = await controller.call('protocol_import_targets', { modelId: model.id });
        if (result.status !== 'OK') throw new Error(result.message ?? result.status);
        const allSources = (result.sourceFiles as ImportProtocolFile[] | undefined) ?? [];
        const sourceFiles = allSources.filter(file => source.type === 'file' ? file.resourceId === resourceId(source.sourceId, '') : file.sourceId === source.sourceId);
        const targets = (result.targets as ImportProtocolTarget[] | undefined) ?? [];
        if (!sourceFiles.length) throw new Error('此目录中没有可导入的 XML 或 JSON 协议文件。');
        if (!targets.length) throw new Error('请先在“协议与配置”中登记一个 JSON 协议库，作为明确的合并目标。');
        setProtocolImport({ sourceName: source.displayName || source.absolutePath.split(/[\\/]/).at(-1) || '协议来源', sourceFiles, targets, ...(source.type === 'file' ? { initialSourceResourceId: resourceId(source.sourceId, '') } : {}) });
      } catch (error) { controller.patch({ error: message(error) }); }
    };
    const pickDirectory = () => {
      const desktop = (globalThis as unknown as { __DSH_DIRECTORY_PICKER__?: { pick(): Promise<string | null> } }).__DSH_DIRECTORY_PICKER__;
      return desktop ? desktop.pick() : ctx.uiWorkspace.pickDirectory();
    };
    const openRegisteredResource = (source: UiSource) => {
      const id = resourceId(source.id);
      const { telemetryResource, telecommandResource } = bridge.links;
      if (source.type === 'file' && source.resourceKind === 'tm_protocol' && telemetryResource) {
        const action = source.telemetryKind === 'set' ? 'load' : source.telemetryKind === 'external' ? 'import' : 'edit';
        telemetryResource(action, id, source.absolutePath);
      } else if (source.type === 'file' && source.resourceKind === 'tc_protocol' && telecommandResource) {
        telecommandResource('edit', id, source.displayName || source.absolutePath);
      } else {
        void controller.perform('source_open', { sourceId: source.id }, '系统已接收打开请求。');
      }
    };
    const renderSource = (source: UiSource, nested = false, striped = false): React.ReactNode => {
      const catalogKindLabel = RESOURCE_KIND_LABELS[source.resourceKind ?? 'unspecified'];
      const kindLabel = source.telemetryKind === 'set' ? '遥测协议集' : source.telemetryKind === 'invalid' ? '遥测格式错误' : catalogKindLabel;
      const tags = source.tags.filter(tag => tag !== catalogKindLabel && tag !== kindLabel);
      if (!model) return null;
      const directory = source.type === 'directory';
      const expandable = directory && source.exists;
      const expanded = expandable && expandedDirectories.has(source.id);
      const filename = source.absolutePath.split(/[\\/]/).at(-1) || source.absolutePath;
      const label = source.displayName || filename;
      const canImport = source.resourceKind === 'tc_protocol' && (directory || /\.(json|xml)$/i.test(source.absolutePath));
      const drag = directory ? undefined : libraryCommandDrag(source, resourceId(source.id));
      return <article className={'vt-source' + (nested ? ' vt-registered-child' : '') + (striped ? ' vt-source-striped' : '')} key={source.id} onContextMenu={event => openResourceMenu(event, source)}>
        {!expandable && <span className="vt-source-icon"><Glyph kind={source.type}/></span>}
        <div className="vt-source-detail" {...commandDragProps(drag)}>
          <div>{expandable
            ? <button type="button" className="vt-directory-toggle" title={label} aria-expanded={expanded}
                onClick={() => setExpandedDirectories(current => {
                  const next = new Set(current);
                  if (next.has(source.id)) next.delete(source.id);
                  else next.add(source.id);
                  return next;
                })}>
                <span className="vt-directory-chevron" aria-hidden="true">{expanded ? '▾' : '▸'}</span>
                <Glyph kind="directory"/>
                <strong title={source.absolutePath}>{label}</strong>
              </button>
            : <strong title={source.absolutePath}>{label}</strong>}
            <span className={'vt-status ' + (source.exists && source.documentValid !== false ? '' : 'warning')}>{!source.exists ? '不可访问' : source.documentValid === false ? '格式错误' : '可访问'}</span>
            <small title={source.documentError}>{directory ? '目录' : '文件'} · {kindLabel}{source.documentError ? ' · ' + source.documentError : ''}</small></div>
          {nested && source.resourceKind === 'command_library' && label !== filename && <small>{filename}</small>}
          {!nested && (source.resourceKind === 'test_specification' || source.resourceKind === 'command_library')
            && <small title={source.absolutePath}>{source.absolutePath}</small>}
          {tags.length > 0 && <small>{tags.join(' / ')}</small>}
        </div>
        <div className="vt-source-actions">
          <button aria-label={'资源操作 ' + label} title="资源操作" aria-haspopup="menu" onClick={event => openResourceMenu(event, source)}>⋯</button>
          {source.telemetryKind === 'set' && bridge.links.telemetryResource &&
            <button onClick={() => bridge.links.telemetryResource?.('add-source', resourceId(source.id), label)}>添加遥测协议…</button>}
          {canImport && <button disabled={!source.exists} onClick={() => void openProtocolImport(source)}>合并导入协议…</button>}
          <button aria-label={'打开 ' + label} disabled={state.busy || !source.exists} onClick={() => openRegisteredResource(source)}>{directory ? '打开文件夹' : '打开文件'}</button>
          <button aria-label={'定位 ' + label} onClick={() => void controller.perform('source_locate', { sourceId: source.id }, '系统已接收定位请求。')}>{directory ? '定位文件夹' : '定位文件'}</button>
          <button aria-label={'修改 ' + label} onClick={() => controller.patch({ dialog: { kind: 'source', modelId: model.id, type: source.type, source } })}>修改</button>
          <button className="vt-danger" aria-label={'取消登记 ' + label} onClick={() => controller.patch({ dialog: { kind: 'remove-source', source } })}>取消登记</button>
        </div>
        {expanded && <DirectoryPreview key={`${source.modelId}:${source.id}`} source={source} controller={controller}
          registered={state.sources} renderRegistered={(file, index) => renderSource(file, true, index % 2 === 1)}
          openResource={bridge.links.telemetryResource}/>}
      </article>;
    };
    const renderResourceGroup = (category: string): React.ReactNode => {
      if (!model) return null;
      const roots = resourceTree.topLevel.filter(source => resourceCategory(source) === category);
      const primary = defaultCategoryDirectory(roots, model.rootPath, category);
      const entries = roots.filter(source => source.exists && source.id !== primary?.id);
      const collapsed = collapsedGroups.includes(category);
      const children = childrenByCategory.get(category) ?? [];
      const primaryCount = primary?.exists ? directoryCounts.get(directoryBrowseKey(primary, '')) : 0;
      const count = primaryCount === undefined ? undefined : entries.length + children.length + primaryCount;
      return <section className="vt-resource-group" key={category}>
        <header onContextMenu={event => {
          if (primary) { openResourceMenu(event, primary); return; }
          event.preventDefault();
          setCategoryMenu({ category, x: Math.min(event.clientX, window.innerWidth - 190), y: Math.min(event.clientY, window.innerHeight - 180) });
        }}>
          <button className="vt-group-toggle" aria-expanded={!collapsed} onClick={() => toggleGroup(category)}>
            <span aria-hidden="true">{collapsed ? '▸' : '▾'}</span>
            <h3 title={primary?.absolutePath ?? category}>{category.split('/').at(-1)}{count !== undefined && <span>{count}</span>}</h3>
          </button>
          <div className="vt-resource-group-actions">
            {primary?.exists && (category === '试验数据' || category === '测试细则') &&
              <button className="vt-group-folder-action" title={primary.absolutePath}
                onClick={() => void controller.perform('source_open', { sourceId: primary.id }, '')}><Glyph kind="directory"/>打开文件夹</button>}
            {category === COMMAND_CATEGORY && model.rootPath && <button className="vt-group-folder-action" onClick={() => void controller.perform('model_commands_open', { modelId: model.id }, '')}><Glyph kind="directory"/>打开指令文件夹</button>}
            <button aria-label={`添加${category}`} onClick={() => add('file', category)}>＋ 添加</button>
          </div>
        </header>
        {primary?.exists && <DirectoryPreview key={directoryBrowseKey(primary, '')} source={primary} controller={controller} registered={state.sources}
          hidden={collapsed} suppressEmpty={entries.length > 0 || children.length > 0} onCount={updateDirectoryCount}
          renderRegistered={(file, index) => renderSource(file, true, index % 2 === 1)} openResource={bridge.links.telemetryResource}/>}
        {!collapsed && <>
          {primary && !primary.exists && <p className="vt-group-empty">默认目录不可访问，请在上方“不可访问的登记”中处理。</p>}
          {entries.length ? entries.map((source, index) => renderSource(source, false, index % 2 === 1)) : !roots.length && !children.length && <p className="vt-group-empty">尚未登记{category}，可添加文件或目录。</p>}
          {!!children.length && <div className="vt-resource-children">{children.map(renderResourceGroup)}</div>}
        </>}
      </section>;
    };
    return <div className="vt-workbench vt-message-anchor" data-agent-expanded={agentExpanded} data-testid="library-workbench">
      <FloatingMessages>
        {!state.dialog && <FloatingMessage text={state.error} tone="error" dismiss={() => controller.patch({ error: '' })}/>}
        <FloatingMessage text={state.notice} dismiss={() => controller.patch({ notice: '' })} timeout={5000}/>
      </FloatingMessages>
      <main className="vt-main" ref={mainScroll} onScroll={event => { controller.mainScrollTop = event.currentTarget.scrollTop; }} aria-label="综合库工作区">
        <header className="vt-page-header"><div><p className="vt-breadcrumb" title={state.catalogPath}>综合库 / 型号</p><h1>{model?.name ?? '型号库'}</h1><div className="vt-model-meta"><span>{model?.code || '未填写型号编码'}</span><span>{sources.length} 项资料来源</span><span className={'vt-status ' + statusClass}>{status}</span></div></div><div className="vt-header-actions"><button onClick={() => setAgentExpanded(value => !value)} aria-pressed={agentExpanded}>DSH Agent</button>{model && <><button onClick={() => controller.patch({ dialog: { kind: 'model', model } })}>型号设置</button>{!model.rootPath && <button onClick={() => controller.patch({ dialog: { kind: 'root', model } })}>设置主文件夹</button>}</>}</div></header>
        {!model ? <section className="vt-empty"><SatelliteMark size={40}/><h2>{state.loading ? '正在读取综合库' : '先创建一个型号'}</h2><p>选择主文件夹，集中管理资料与型号会话。</p><button className="vt-primary" onClick={() => controller.patch({ dialog: { kind: 'model' } })}>新建型号</button></section> : <>
          {model.description && <p className="vt-description">{model.description}</p>}
          <section className="vt-search vt-floating-search" ref={searchAnchor} onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); controller.patch({ searchOpen: false }); } }}>
            <form onSubmit={event => { event.preventDefault(); void controller.search(query); }}><input aria-label="搜索资料文件名" title="多个关键词用空格分隔" placeholder="搜索文件名、相对路径或标签" value={query} onChange={event => { setQuery(event.target.value); controller.resourceQuery = event.target.value; }}/><ClearSearch value={query} onClear={() => { setQuery(''); controller.clearSearch(); }}/><button className="vt-primary" type="submit">搜索文件</button></form>
            {state.searchOpen && <section className="vt-search-popup" ref={searchPopup} {...{ popover: 'auto' }} aria-label="文件搜索结果" style={{ maxHeight: popupLayout.height, left: popupLayout.left, width: popupLayout.width, ...(popupLayout.above ? { top: 'auto', bottom: popupLayout.bottom } : { top: popupLayout.top, bottom: 'auto' }) }}><header><strong>{state.searchStatus || '正在搜索…'}</strong><button aria-label="关闭搜索结果" onClick={() => controller.patch({ searchOpen: false })}>×</button></header><div className="vt-search-scroll">{state.results.map(resource => <article className="vt-search-result" key={resource.resourceId}><div><strong title={resource.absolutePath}>{highlight(resource.filename)}</strong><small>{resource.extension || "文件"}</small></div><button onClick={() => void controller.read(resource)}>读取正文</button><button onClick={() => void controller.perform('resource_open', { resourceId: resource.resourceId }, '')}>打开文件</button><button onClick={() => void controller.perform('resource_locate', { resourceId: resource.resourceId, revealInExplorer: true }, '')}>定位文件</button>{state.previewResourceId === resource.resourceId && state.preview && <pre className="vt-preview" aria-label={`资料正文 ${resource.filename}`}>{state.preview}</pre>}</article>)}</div>{state.nextOffset !== null && <footer><span>已显示 {state.results.length} 项</span><button onClick={() => void controller.search(query, state.nextOffset!)}>查看全部 / 加载更多</button></footer>}</section>}
          </section>
          <section className="vt-resources">
            <header className="vt-section-title" onContextMenu={event => {
              if (model) { event.preventDefault(); newResource.current?.setAttribute('open', ''); }
            }}>
              <h2>工程资源</h2>
              {model && <div className="vt-resource-toolbar">
                <details ref={newResource} className="vt-model-settings-menu vt-create-resource-menu">
                  <summary>文件</summary>
                  <div role="menu" aria-label="工程资源文件" onClick={event => {
                    if (event.target instanceof Element && event.target.closest('button')) newResource.current?.removeAttribute('open');
                  }}>
                    <div role="group" aria-label="添加已有资料">
                      <button role="menuitem" onClick={() => add('file')}>添加文件…</button>
                      <button role="menuitem" onClick={() => add('directory')}>添加目录…</button>
                    </div>
                    <div role="group" aria-label="新建文件">{props.renderSlot('vtsuite.model-file-create', {})}</div>
                    <div role="group" aria-label="导入文件">{props.renderSlot('vtsuite.model-file-import', {})}</div>
                    <div role="group" aria-label="分类管理">
                      <button role="menuitem" onClick={() => {
                        setCategoryDialog({ action: 'create', category: '', name: '' });
                      }}><svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><path d="M3 6h7l2 2h9v11H3z"/></svg> 新建分类…</button>
                    </div>
                  </div>
                </details>
                {model.rootPath && <button disabled={state.busy} onClick={() => controller.patch({ dialog: { kind: 'organize', model } })}>整理目录…</button>}
                <button onClick={() => void controller.refreshResources(model.id)}>↻ 刷新资料</button>
              </div>}
            </header>
            <UnavailableSources key={model.id} sources={resourceTree.topLevel} busy={state.busy} menu={openResourceMenu}
              edit={source => controller.patch({ dialog: { kind: 'source', modelId: model.id, type: source.type, source } })}
              unregisterAll={sources => controller.patch({ dialog: { kind: 'remove-unavailable', model, sources } })}
              unregister={source => controller.patch({ dialog: { kind: 'remove-source', source } })}/>
            {(childrenByCategory.get('') ?? []).map(renderResourceGroup)}
            <FirmwareGroup key={model.id} sources={sources.filter(isFirmware)} status={firmwareStatus}
              busy={state.busy} collapsed={collapsedGroups.includes(FIRMWARE_CATEGORY)} toggle={() => toggleGroup(FIRMWARE_CATEGORY)}
              pick={() => add('file', FIRMWARE_CATEGORY)}
              select={(source, forceReparse) => void controller.perform('firmware_select',
                { modelId: model.id, sourceId: source.id, forceReparse }, forceReparse ? '已重新解析当前固件。' : '已替换当前固件。')}
              locate={source => void controller.perform('source_locate', { sourceId: source.id }, '')}
              remove={source => controller.patch({ dialog: { kind: 'remove-source', source } })}
              menu={openResourceMenu}/>
          </section>
          {model.rootPath && <section className="vt-git-state" aria-label="型号主目录 Git 状态"><strong>型号主目录 Git 状态</strong><span>{gitStatus?.gitState === 'BRANCH' ? `分支 ${gitStatus.branch}${gitStatus.hasUncommittedChanges ? ` · ${gitStatus.changedCount} 项未提交修改` : ' · 工作区干净'}` : gitStatus?.gitState === 'NO_INITIAL_COMMIT' ? '尚未首次提交' : gitStatus?.gitState === 'DETACHED_HEAD' ? '当前确为分离 HEAD' : gitStatus?.gitState === 'NOT_A_REPOSITORY' ? '此目录不是 Git 仓库' : gitStatus?.gitState === 'STATUS_READ_FAILED' ? `读取状态失败：${gitStatus.message}` : '正在读取状态'}</span><button onClick={() => void controller.call('project_git_diagnose', { modelId: model.id }).then(setGitStatus).catch(error => setGitStatus({ status: 'STATUS_READ_FAILED', message: message(error) }))}>刷新状态</button></section>}
        </>}
      </main>
      <NativeAgentPane controller={controller} model={model} sessions={ctx.sessions} Provider={props.SessionProvider} renderConversation={() => props.renderSlot('vtsuite.agent', {})} openSession={id => ctx.uiWorkspace.openSession(id as never)} onClose={() => setAgentExpanded(false)} onConfigureModel={() => model && controller.patch({ dialog: { kind: 'root', model } })}/>
      {model && categoryMenu && <div className="vt-resource-context" role="menu" aria-label="分类操作" style={{left:categoryMenu.x,top:categoryMenu.y}}>
        <button role="menuitem" onClick={()=>{add('file',categoryMenu.category);setCategoryMenu(undefined);}}>添加文件…</button>
        {(['create','rename','remove'] as const).map(action=><button key={action} role="menuitem" disabled={action!=='create'&&CATEGORIES.includes(categoryMenu.category)} onClick={()=>{
          setCategoryDialog({action,category:categoryMenu.category,name:action==='rename'?categoryMenu.category.split('/').at(-1)??'':''});setCategoryMenu(undefined);
        }}>{action==='create'?'新建子分类…':action==='rename'?'重命名分类…':'删除分类…'}</button>)}
      </div>}
      {model && categoryDialog && <div className="vt-modal-backdrop"><section className="vt-dialog" role="dialog" aria-modal="true" aria-label="管理资源分类" onKeyDown={event=>{if(event.key==='Escape')setCategoryDialog(undefined);}}>
        <header><h2>{categoryDialog.action==='create'?'新建分类':categoryDialog.action==='rename'?'重命名分类':'删除分类？'}</h2></header>
        <form onSubmit={event=>{event.preventDefault();const request={modelId:model.id,...categoryDialog};void controller.call('resource_category_update',request).then(async()=>{setCategoryDialog(undefined);await controller.refresh();}).catch(error=>controller.patch({notice:error instanceof Error?error.message:String(error)}));}}>
          {categoryDialog.action==='remove'?<p>删除「{categoryDialog.category}」及其子分类，登记资源会移到上一级分类，原文件保留。</p>:<label>分类名称<input autoFocus value={categoryDialog.name} onChange={event=>setCategoryDialog({...categoryDialog,name:event.target.value})}/></label>}
          {state.notice && <p role="alert">{state.notice}</p>}
          <footer><button type="button" onClick={()=>setCategoryDialog(undefined)}>取消</button><button className="vt-primary" disabled={categoryDialog.action!=='remove'&&!categoryDialog.name.trim()}>确定</button></footer>
        </form>
      </section></div>}
      {model && resourceMenu && <div ref={resourceMenuElement} className="vt-resource-context vt-source-context" role="menu" aria-label="工程资源操作">
        {resourceMenu.source.type === 'file' && resourceMenu.source.resourceKind === 'tc_protocol' && bridge.links.telecommandResource && <>
          <button role="menuitem" disabled={!resourceMenu.source.exists} onClick={() => {
            const source = resourceMenu.source;
            setResourceMenu(undefined);
            bridge.links.telecommandResource?.('edit', resourceId(source.id), source.displayName || source.absolutePath.split(/[\\/]/).at(-1));
          }}>遥控专业编辑…</button>
          <button role="menuitem" disabled={!resourceMenu.source.exists} onClick={() => {
            const source = resourceMenu.source;
            setResourceMenu(undefined);
            bridge.links.telecommandResource?.('copy', resourceId(source.id), source.displayName || source.absolutePath.split(/[\\/]/).at(-1));
          }}>复制遥控协议库…</button>
        </>}
        {resourceMenu.source.telemetryKind && bridge.links.telemetryResource && <>
          {(resourceMenu.source.telemetryKind==='set' ? [['load','加载协议集'],['add-source','添加遥测协议…'],['sources','编辑协议集来源…'],['export','导出协议集…']] as const
            : resourceMenu.source.telemetryKind==='protocol' ? [['edit','编辑遥测协议…'],['export','导出遥测协议…']] as const
            : resourceMenu.source.telemetryKind==='external' ? [['import','导入遥测协议…']] as const : []).map(([action,label])=>
            <button key={action} role="menuitem" onClick={()=>{const id=resourceId(resourceMenu.source.id);setResourceMenu(undefined);bridge.links.telemetryResource?.(action,id,resourceMenu.source.displayName || resourceMenu.source.absolutePath.split(/[\\/]/).at(-1));}}>{label}</button>)}
          <button role="menuitem" onClick={()=>{
            const source=resourceMenu.source, name=source.absolutePath.split(/[\\/]/).at(-1)??source.displayName;
            const dot=name.lastIndexOf('.');
            setCopyResource({source,destinationId:sources.find(item=>item.exists&&isProtocolDirectory(item,'tm_protocol'))?.id??'',filename:name.slice(0,dot)+'-副本'+name.slice(dot)});
            setResourceMenu(undefined);
          }}>复制遥测资源…</button>
        </>}
        {resourceMenu.source.type === 'directory' && <button role="menuitem" onClick={() => {
          setResourceMenu(undefined); void controller.refreshResources(resourceMenu.source.modelId);
        }}>刷新目录</button>}
        {resourceMenu.source.exists && resourceMenu.source.type === 'directory' && resourceMenu.source.resourceKind === 'command_library' &&
          <button role="menuitem" onClick={() => {
            setResourceMenu(undefined); void controller.loadBinDirectory(resourceMenu.source, '');
          }}>加载此目录及子目录到指令工作集</button>}
        {resourceMenu.source.type === 'directory' && <button role="menuitem" onClick={() => {
          const category = resourceCategory(resourceMenu.source);
          setResourceMenu(undefined); setCategoryDialog({ action: 'create', category, name: '' });
        }}>新建子分类…</button>}
        <button role="menuitem" disabled={!resourceMenu.source.exists} onClick={() => {
          setResourceMenu(undefined);
          openRegisteredResource(resourceMenu.source);
        }}>{resourceMenu.source.type === 'directory' ? '打开文件夹' : '打开文件'}</button>
        <button role="menuitem" disabled={!resourceMenu.source.exists} onClick={()=>{setResourceMenu(undefined);void controller.perform('source_locate',{sourceId:resourceMenu.source.id},'系统已接收定位请求。');}}>{resourceMenu.source.type === 'directory' ? '定位文件夹' : '定位文件'}</button>
        <button role="menuitem" onClick={()=>{setResourceMenu(undefined);controller.patch({dialog:{kind:'source',modelId:model.id,type:resourceMenu.source.type,source:resourceMenu.source}});}}>修改登记 / 移动分类…</button>
        <button role="menuitem" onClick={()=>{setResourceMenu(undefined);controller.patch({dialog:{kind:'remove-source',source:resourceMenu.source}});}}>取消登记…</button>
      </div>}
      {copyResource && <div className="vt-modal-backdrop"><section className="vt-dialog" role="dialog" aria-modal="true" aria-label="复制遥测资源">
        <header><h2>复制遥测资源</h2></header>
        <form onSubmit={event=>{event.preventDefault();void controller.call('telemetry_resource_copy',{modelId:copyResource.source.modelId,sourceId:copyResource.source.id,destinationId:copyResource.destinationId,filename:copyResource.filename}).then(async()=>{setCopyResource(undefined);await controller.refresh();}).catch(error=>setCopyResource({...copyResource,error:error instanceof Error?error.message:String(error)}));}}>
          <label>目标目录<select value={copyResource.destinationId} onChange={event=>setCopyResource({...copyResource,destinationId:event.target.value})}><option value="">选择协议目录</option>{sources.filter(item=>item.exists&&isProtocolDirectory(item,'tm_protocol')).map(item=><option key={item.id} value={item.id}>{item.displayName||item.absolutePath}</option>)}</select></label>
          <label>文件名<input value={copyResource.filename} onChange={event=>setCopyResource({...copyResource,filename:event.target.value})}/></label>
          {copyResource.error && <p role="alert">{copyResource.error}</p>}
          <footer><button type="button" onClick={()=>setCopyResource(undefined)}>取消</button><button className="vt-primary" disabled={!copyResource.destinationId||!copyResource.filename.trim()}>复制</button></footer>
        </form>
      </section></div>}
      {state.dialog && <Editor dialog={state.dialog} state={state} controller={controller} pickDirectory={pickDirectory}/>}
      {model && protocolImport && <ProtocolImportDialog modelId={model.id} sourceFiles={protocolImport.sourceFiles} targets={protocolImport.targets} initialSourceResourceId={protocolImport.initialSourceResourceId} request={controller.call} onClose={() => setProtocolImport(null)} onComplete={text => { setProtocolImport(null); void controller.refresh(); controller.patch({ notice: text }); }}/>}

    </div>;
  }

  function DshRoute() { useEffect(() => ctx.layout.selectPanel(null), []); return null; }
  const MainWorkspace = ownedPanel(controller, PANEL, retainedPanel(ctx, controller, PANEL, Workspace));
  ctx.slots.inject('main', function* () {
    yield ctx.slots.register({ name: 'main', key: PANEL, children: {
      'vtsuite.model-file-create': { kind: 'list', scope: 'root' },
      'vtsuite.model-file-import': { kind: 'list', scope: 'root' },
      'vtsuite.agent': { kind: 'single', scope: 'session' },
    } }, MainWorkspace);
    yield ctx.slots.register({ name: 'main', key: 'vtsuite-dsh' }, DshRoute);
  });
  ctx.slots.inject('vtsuite.agent', () => ctx.slots.register({ name: 'vtsuite.agent' }, EmbeddedAgent));
  ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({ name: 'conversation.session.header.utilities', id: 'vtsuite-session-model-context', order: -100 }, DshSessionContext));
  ctx.slots.inject('conversation.hero.options', () => ctx.slots.register({ name: 'conversation.hero.options', id: 'vtsuite-hero-session-model-context', order: -100 }, DshSessionContext));
  ctx.slots.inject('sidebar.panellist', function* () {
    yield ctx.slots.register({ name: 'sidebar.panellist', id: PANEL, order: -100, label: '型号' }, ({ size }) => <SatelliteMark size={size}/>);
    yield ctx.slots.register({ name: 'sidebar.panellist', id: 'vtsuite-dsh', order: -99, label: 'DSH' }, () => <FishLogo size={22}/>);
  });
  registerSharedSidebar(ctx, controller, PANEL);
  const standalone = getStandaloneWindow();
  if (standalone) {
    if (!nativeView()) applyInitialStandaloneBounds(standalone);
    let target = standalone.pluginId;
    const ensureTargetPanel = () => {
      try {
        if (ctx.layout.panelInfo.getSnapshot().activePanelId !== target) ctx.layout.selectPanel(target as MainPanelId);
      } catch { /* slots.subscribe retries while the target plugin starts */ }
      ctx.layout.closeRightbar();
    };
    const updateStandaloneTitle = () => {
      const snap = controller.getSnapshot();
      const model = snap.models.find(m => m.id === snap.selectedId);
      const label = target === 'vtsuite-testing-run' ? '运行监视' : target === 'vtsuite-testing' ? '测试细则' : standalone.label;
      document.title = formatStandaloneTitle(label, 1, model?.name);
    };
    controller.showOwnedPanel = id => {
      if (panelGroup(id) !== panelGroup(standalone.pluginId)) return;
      target = id; ensureTargetPanel(); updateStandaloneTitle();
    };
    ctx.effect(() => {
      document.documentElement.dataset.vtsuiteStandalone = standalone.pluginId;
      updateStandaloneTitle();
      ensureTargetPanel();
      const offSlots = ctx.slots.subscribe('main', ensureTargetPanel);
      const offPanel = ctx.layout.panelInfo.subscribe(ensureTargetPanel);
      const offLib = controller.subscribe(updateStandaloneTitle);
      let pending = false, hidden = false, lastFocus = 0, lastOK = Date.now();
      const key = 'vtsuite.window.claim.' + standalone.windowId;
      let previousClientId: string | undefined;
      try {
        const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
        if (nav?.type === 'reload') previousClientId = window.sessionStorage.getItem(key) || undefined;
        else window.sessionStorage.removeItem(key);
      } catch { /* No storage means a reload must wait for a new window. */ }
      const heartbeat = async () => {
        if (pending || hidden || controller.windows.closed) return;
        pending = true;
        try {
          const result = await controller.call('window_heartbeat', {
            ...controller.windows.context(), pluginId: standalone.pluginId, previousClientId,
            modelId: controller.getSnapshot().selectedId, guardReason: controller.windows.guard() || '',
          });
          if (hidden) return;
          const recovering = !controller.isPanelOwner(standalone.pluginId);
          controller.windows.checkLease(Date.now() - lastOK);
          if (!controller.syncWindows(result, true)) return;
          lastOK = Date.now();
          if (recovering && controller.isPanelOwner(standalone.pluginId)) {
            previousClientId = undefined;
            try { window.sessionStorage.setItem(key, controller.windowClientId); } catch { /* optional */ }
            if (!controller.windows.guard()) controller.patch({ error: '' });
          }
          const entry = controller.detachedWindow(standalone.pluginId);
          if (entry && (entry.focusRevision ?? 0) > lastFocus) {
            lastFocus = entry.focusRevision!;
            controller.showOwnedPanel(entry.focusPluginId || entry.pluginId);
            window.focus();
          }
        } catch (error) {
          const reason = message(error);
          if (/WINDOW_(EXPIRED|OCCUPIED)|BACKEND_STOPPING/.test(reason)) controller.windows.stop();
          if (controller.windows.closed || Date.now() - lastOK > 9000) {
            controller.windows.suspend();
            controller.patch({ error: controller.windows.closed ? '窗口已失效，请在主窗口重新打开。' : '与后台连接中断，正在重连…' });
          }
        } finally { pending = false; }
      };
      void heartbeat();
      const timer = setInterval(() => {
        controller.windows.checkLease(Date.now() - lastOK);
        void heartbeat();
      }, 1500);
      const release = () => {
        if (hidden || controller.windows.closed) return;
        hidden = true;
        void controller.call('window_release', controller.windows.context()).catch(() => {});
      };
      const resume = () => { hidden = false; void heartbeat(); };
      const hostView = nativeView();
      const onHostMessage = (event: MessageEvent) => {
        if (event.data !== 'vtsuite:request-close') return;
        if (controller.windows.closed) hostView?.postMessage('vtsuite:close-approved');
        else if (!controller.isPanelOwner(standalone.pluginId)) hostView?.postMessage('vtsuite:close-cancelled');
        else void controller.returnPanel();
      };
      hostView?.addEventListener('message', onHostMessage);
      window.addEventListener('pagehide', release);
      window.addEventListener('pageshow', resume);
      window.addEventListener('focus', resume);
      return () => {
        delete document.documentElement.dataset.vtsuiteStandalone;
        offSlots(); offPanel(); offLib();
        clearInterval(timer);
        hostView?.removeEventListener('message', onHostMessage);
        window.removeEventListener('pagehide', release);
        window.removeEventListener('pageshow', resume);
        window.removeEventListener('focus', resume);
        release();
      };
    });
  } else {
    ctx.effect(() => {
      let previous: MainPanelId = PANEL;
      let current = ctx.layout.panelInfo.getSnapshot().activePanelId;
      let reading = false;
      const keepLocalPanel = () => {
        const active = ctx.layout.panelInfo.getSnapshot().activePanelId;
        if (current !== active) {
          if (current && controller.isPanelOwner(current)) previous = current;
          current = active;
        }
        if (!active || !controller.detachedWindow(active)) return;
        ctx.layout.selectPanel(previous !== active && controller.isPanelOwner(previous) ? previous : PANEL);
      };
      const off = controller.subscribe(keepLocalPanel);
      const offLayout = ctx.layout.panelInfo.subscribe(keepLocalPanel);
      const read = async () => {
        if (reading) return;
        reading = true;
        try { controller.syncWindows(await controller.call('window_list', {})); }
        catch { /* catalog polling also reconciles open windows */ }
        finally { reading = false; }
      };
      void read();
      const timer = setInterval(() => { if (controller.windows.attached) void read(); }, 1200);
      window.addEventListener('focus', read);
      return () => { off(); offLayout(); clearInterval(timer); window.removeEventListener('focus', read); };
    });
  }
  const sync = () => {
    if (ctx.layout.panelInfo.getSnapshot().activePanelId === PANEL) {
      ctx.layout.closeRightbar();
      void controller.refresh();
    } else if (controller.getSnapshot().notice) controller.patch({ notice: '' });
  };
  ctx.effect(() => {
    const off = ctx.layout.panelInfo.subscribe(sync);
    sync();
    if (ctx.layout.panelInfo.getSnapshot().activePanelId !== PANEL) void controller.refresh();
    const timer = setInterval(() => {
      if (ctx.layout.panelInfo.getSnapshot().activePanelId !== PANEL) {
        void controller.checkCatalog();
      } else if (!controller.getSnapshot().busy) {
        void controller.refresh(false);
      }
    }, 3000);
    // Files added by another host need not change the registration file.
    const refocus = () => {
      if (ctx.layout.panelInfo.getSnapshot().activePanelId === PANEL && !controller.getSnapshot().busy)
        void controller.refresh();
    };
    window.addEventListener('focus', refocus);
    return () => { window.removeEventListener('focus', refocus); off(); clearInterval(timer); controller.dispose(); };
  });
}

type BrowsePage = { children: BrowseChild[]; nextCursor: string | null; totalChildren?: number; loading: boolean; error?: string };
type BrowseFileMenu = { child: BrowseChild; x: number; y: number; loading: boolean; kind?: string | null; name?: string; detail?: string };
type DirectoryCountHandler = (key: string, count: number | undefined) => void;

function directoryBrowseKey(source: UiSource, relativePath: string) {
  return `${source.modelId}\0${source.id}\0${source.absolutePath}\0${relativePath}`;
}

function DirectoryPreview({ source, controller, registered, renderRegistered, openResource, hidden, suppressEmpty, onCount }: {
  source: UiSource;
  controller: LibraryController;
  registered: UiSource[];
  renderRegistered(source: UiSource, index: number): React.ReactNode;
  openResource?: (action: 'load' | 'edit' | 'import' | 'sources' | 'export' | 'add-source', resourceId: string, name?: string) => void;
  hidden?: boolean;
  suppressEmpty?: boolean;
  onCount?: DirectoryCountHandler;
}) {
  return <div className="vt-directory-preview" hidden={hidden}>
    <div className="vt-directory-content">
      <DirectoryChildren rootSource={source} relativePath="" depth={0} expanded registered={registered}
        controller={controller} renderRegistered={renderRegistered} openResource={openResource} suppressEmpty={suppressEmpty} onCount={onCount}/>
    </div>
  </div>;
}

function DirectoryChildren({ rootSource, relativePath, depth, expanded = false, registered, controller, renderRegistered, openResource, suppressEmpty, onCount }: {
  rootSource: UiSource;
  relativePath: string;
  depth: number;
  expanded?: boolean;
  registered: UiSource[];
  controller: LibraryController;
  renderRegistered(source: UiSource, index: number): React.ReactNode;
  openResource?: (action: 'load' | 'edit' | 'import' | 'sources' | 'export' | 'add-source', resourceId: string, name?: string) => void;
  suppressEmpty?: boolean;
  onCount?: DirectoryCountHandler;
}) {
  const revision = useSyncExternalStore(controller.subscribe, () => controller.getSnapshot().directoryRevision);
  const loadedRevision = useRef(-1);
  const [page, setPage] = useState<BrowsePage>({ children: [], nextCursor: null, loading: false });
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => new Set());
  const [fileMenu, setFileMenu] = useState<BrowseFileMenu>();
  const requestId = useRef(0);
  const fileMenuRequest = useRef(0);
  const browsePath = directoryBrowseKey(rootSource, relativePath);
  const previousBrowsePath = useRef(browsePath);

  const readPage = async (cursor: string | null, replace: boolean, keepCount = 0) => {
    const currentRequest = ++requestId.current;
    setPage(previous => ({ ...previous, loading: true, error: undefined }));
    try {
      const nextChildren: BrowseChild[] = [];
      let nextCursor = cursor;
      let totalChildren: number;
      do {
        const result = await controller.call('source_children', {
          modelId: rootSource.modelId, sourceId: rootSource.id, relativePath,
          ...(nextCursor ? { cursor: nextCursor } : {}),
        });
        if (currentRequest !== requestId.current) return;
        if (result.status !== 'OK') throw new Error(result.message ?? '读取目录失败。');
        if (typeof result.totalChildren !== 'number') throw new Error('读取目录项目数失败。');
        totalChildren = result.totalChildren;
        if (Array.isArray(result.children)) nextChildren.push(...result.children as BrowseChild[]);
        const following = typeof result.nextCursor === 'string' ? result.nextCursor : null;
        if (following && following === nextCursor) throw new Error('目录分页没有前进。');
        nextCursor = following;
      } while (replace && nextCursor && nextChildren.length < keepCount);
      setPage(previous => {
        const merged = replace ? nextChildren : [...previous.children, ...nextChildren];
        return { children: [...new Map(merged.map(child => [child.browseId, child])).values()], nextCursor, totalChildren, loading: false };
      });
    } catch (error) {
      if (currentRequest !== requestId.current) return;
      setPage(previous => ({ ...previous, ...(replace ? { children: [], nextCursor: null, totalChildren: undefined } : {}), loading: false, error: message(error) }));
    }
  };

  useEffect(() => {
    if (previousBrowsePath.current !== browsePath) {
      previousBrowsePath.current = browsePath;
      loadedRevision.current = -1;
      requestId.current++;
      setPage({ children: [], nextCursor: null, loading: false });
    }
  }, [browsePath]);
  useEffect(() => { onCount?.(browsePath, page.totalChildren); }, [onCount, browsePath, page.totalChildren]);
  useEffect(() => {
    if (!expanded || loadedRevision.current === revision) return;
    loadedRevision.current = revision;
    void readPage(null, true, page.children.length);
  }, [expanded, browsePath, revision]);
  useEffect(() => () => {
    requestId.current++;
    loadedRevision.current = -1;
  }, []);
  useEffect(() => {
    if (!fileMenu) return;
    const pointer = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || !target.closest('.vt-browse-file-context')) { fileMenuRequest.current++; setFileMenu(undefined); }
    };
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') { fileMenuRequest.current++; setFileMenu(undefined); } };
    document.addEventListener('pointerdown', pointer);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointerdown', pointer);
      document.removeEventListener('keydown', key);
    };
  }, [fileMenu]);

  const matchingRegistered = (child: BrowseChild) => child.registeredSourceId
    ? registered.find(source => source.exists && source.id === child.registeredSourceId && source.modelId === rootSource.modelId)
    : undefined;
  const childTitle = (child: BrowseChild) => rootSource.absolutePath.replace(/[\\/]$/, '') + '/' + child.relativePath;
  const inspectFile = (child: BrowseChild) => controller.call('source_child_inspect', { modelId: rootSource.modelId, resourceId: child.resourceId });
  const openFile = async (child: BrowseChild, intent: 'open' | 'add-source' | 'sources' | 'export') => {
    if (!child.resourceId) return;
    try {
      const result = await inspectFile(child);
      if (result.status !== 'OK') throw new Error(result.message ?? '读取文件类型失败。');
      const kind = result.telemetryKind;
      if (kind === 'protocol' || kind === 'set' || kind === 'external') {
        if (intent === 'add-source' && kind !== 'protocol') throw new Error('只能将普通遥测协议加入协议集。');
        if (intent === 'sources' && kind !== 'set') throw new Error('只有遥测协议集可以编辑来源。');
        if (intent === 'export' && kind === 'external') throw new Error('原始导入文件不能作为正式遥测协议导出。');
        const action = intent === 'add-source' ? 'add-source' : intent === 'sources' ? 'sources' : intent === 'export' ? 'export' : kind === 'set' ? 'load' : kind === 'protocol' ? 'edit' : 'import';
        if (!openResource) throw new Error('遥测工作区尚未就绪，无法打开此遥测协议文件。');
        const name = typeof result.name === 'string' && result.name.trim() ? result.name : child.name;
        openResource(action, child.resourceId, name);
        return;
      }
      if (intent === 'add-source') throw new Error('此文件不是普通遥测协议，不能加入协议集。');
      await controller.perform('resource_open', { resourceId: child.resourceId }, '系统已接收打开请求。');
    } catch (error) {
      controller.patch({ error: message(error) });
    }
  };

  const showFileMenu = async (event: React.MouseEvent, child: BrowseChild) => {
    event.preventDefault();
    event.stopPropagation();
    if (!child.resourceId && !child.directory) return;
    const currentRequest = ++fileMenuRequest.current;
    const x = Math.max(4, Math.min(event.clientX, window.innerWidth - 260));
    const y = Math.max(4, Math.min(event.clientY, window.innerHeight - 210));
    setFileMenu({ child, x, y, loading: !child.directory });
    if (child.directory) return;
    try {
      const result = await inspectFile(child);
      if (result.status !== 'OK') throw new Error(result.message ?? '读取文件类型失败。');
      if (currentRequest !== fileMenuRequest.current) return;
      const detail = typeof result.reason === 'string' ? result.reason
        : result.documentValid === false && /\.json$/i.test(child.name) ? 'JSON 内容未识别为有效遥测协议。打开文件将使用默认程序。' : undefined;
      setFileMenu({ child, x, y, loading: false, kind: typeof result.telemetryKind === 'string' ? result.telemetryKind : null,
        name: typeof result.name === 'string' ? result.name : child.name, detail });
    } catch (error) {
      if (currentRequest !== fileMenuRequest.current) return;
      setFileMenu({ child, x, y, loading: false, kind: null, name: child.name, detail: message(error) });
    }
  };

  const useFileMenu = (intent: 'open' | 'add-source' | 'sources' | 'export') => {
    if (!fileMenu) return;
    const child = fileMenu.child;
    fileMenuRequest.current++;
    setFileMenu(undefined);
    void openFile(child, intent);
  };

  const locateFile = (child: BrowseChild) => {
    fileMenuRequest.current++;
    setFileMenu(undefined);
    if (child.resourceId) void controller.perform('resource_locate', { resourceId: child.resourceId, revealInExplorer: true }, '');
  };

  const registerFile = async (child: BrowseChild) => {
    setFileMenu(undefined);
    const modelId = rootSource.modelId;
    try {
      const inspected = await inspectFile(child);
      if (controller.getSnapshot().selectedId !== modelId) return;
      if (inspected.status !== 'OK' || typeof inspected.absolutePath !== 'string') {
        throw new Error(inspected.message ?? '无法读取待登记文件。');
      }
      const key = (path: string) => path.replaceAll('\\', '/').toLowerCase();
      const existing = controller.getSnapshot().sources.find(source =>
        source.modelId === modelId && key(source.absolutePath) === key(inspected.absolutePath as string));
      if (existing) {
        controller.patch({ dialog: { kind: 'source', modelId, type: 'file', source: existing } });
        return;
      }
      const kind: ResourceKind = /\.bin$/i.test(child.name) ? 'command_library'
        : inspected.telemetryKind === 'set' || inspected.telemetryKind === 'protocol'
          || inspected.telemetryKind === 'external' && rootSource.resourceKind !== 'tc_protocol' ? 'tm_protocol'
          : rootSource.resourceKind === 'tc_protocol' && /\.(json|xml|docx)$/i.test(child.name) ? 'tc_protocol' : 'unspecified';
      controller.patch({ dialog: { kind: 'source', modelId, type: 'file', category: resourceCategory(rootSource),
        draft: { path: inspected.absolutePath, name: child.name, resourceKind: kind } } });
    } catch (error) {
      controller.patch({ error: message(error) });
    }
  };

  const rows = page.children.map((child, index) => {
    const striped = index % 2 === 1;
    const registeredSource = matchingRegistered(child);
    if (registeredSource) return <React.Fragment key={child.browseId}>{renderRegistered(registeredSource, index)}</React.Fragment>;
    if (child.directory) {
      const childExpanded = expandedPaths.has(child.browseId);
      return <div className="vt-browse-directory" key={child.browseId}>
      <div className={'vt-browse-directory-row' + (striped ? ' vt-resource-striped' : '')} style={{ paddingInlineStart: Math.min(depth * 12, 240) }} onContextMenu={event => void showFileMenu(event, child)}>
        <button type="button" className="vt-directory-toggle" title={childTitle(child)} aria-expanded={childExpanded}
          onClick={() => setExpandedPaths(previous => {
            const next = new Set(previous);
            if (next.has(child.browseId)) next.delete(child.browseId);
            else next.add(child.browseId);
            return next;
          })}>
          <span className="vt-directory-chevron" aria-hidden="true">{childExpanded ? '▾' : '▸'}</span>
          <Glyph kind="directory"/>
          <strong>{rootSource.category === '试验数据' && child.relativePath === 'database' ? '数据库 (database)' : child.name}</strong>
        </button>
      </div>
      <div hidden={!childExpanded}>
        <DirectoryChildren rootSource={rootSource} relativePath={child.relativePath} depth={depth + 1} expanded={childExpanded}
          registered={registered} controller={controller} renderRegistered={renderRegistered} openResource={openResource}/>
      </div>
    </div>;
    }
    return <div className={'vt-browse-file' + (striped ? ' vt-resource-striped' : '')} key={child.browseId} style={{ paddingInlineStart: Math.min(depth * 12, 240) }} onContextMenu={event => void showFileMenu(event, child)}>
      <Glyph kind="file"/>
      <span title={childTitle(child)}
        {...commandDragProps(libraryCommandDrag(rootSource, child.resourceId, child.name))}>{child.name}</span>
      {child.resourceId && <>
        <button type="button" aria-label={`打开 ${child.name}`} onClick={() => void openFile(child, 'open')}>打开</button>
        <button type="button" aria-label={`定位 ${child.name}`} onClick={() => locateFile(child)}>定位</button>
      </>}
    </div>;
  });

  return <div className="vt-browse-children">
    {!page.children.length && page.loading ? <p>正在读取…</p> : null}
    {page.error && <p role="alert">{page.error}<button type="button" onClick={() => void readPage(page.children.length ? page.nextCursor : null, !page.children.length)}>重试</button></p>}
    {rows}
    {!suppressEmpty && !page.loading && !page.error && page.totalChildren === 0 && <p>此目录没有可显示的文件或目录。</p>}
    {page.nextCursor && <button type="button" className="vt-browse-more" disabled={page.loading} onClick={() => void readPage(page.nextCursor, false)}>{page.loading ? '正在读取…' : '加载更多'}</button>}
    {fileMenu && <div className="vt-resource-context vt-browse-file-context" role="menu" aria-label={`${fileMenu.child.name} 文件操作`} style={{ left: fileMenu.x, top: fileMenu.y }} onContextMenu={event => { event.preventDefault(); event.stopPropagation(); }}>
      {fileMenu.loading ? <span role="status">正在检查文件类型…</span> : <>
        {fileMenu.detail && <span className="vt-browse-file-context-detail" title={fileMenu.detail}>{fileMenu.detail}</span>}
        {fileMenu.child.directory ? <>
          <button role="menuitem" onClick={() => {
            setExpandedPaths(paths => new Set([...paths, fileMenu.child.browseId]));
            setFileMenu(undefined);
            void controller.refreshResources(rootSource.modelId);
          }}>刷新目录</button>
          {rootSource.resourceKind === 'command_library' && fileMenu.child.relativePath &&
            <button role="menuitem" onClick={() => {
              setFileMenu(undefined);
              void controller.loadBinDirectory(rootSource, fileMenu.child.relativePath);
            }}>加载此目录及子目录到指令工作集</button>}
        </> : <>
        {directoryFileActions(fileMenu.kind).map(action => <button key={action.label} role="menuitem" onClick={() => useFileMenu(action.intent)}>{action.label}</button>)}
        <button role="menuitem" onClick={() => locateFile(fileMenu.child)}>定位文件</button>
        <button role="menuitem" onClick={() => void registerFile(fileMenu.child)}>登记此文件…</button>
        </>}
      </>}
    </div>}
  </div>;
}

function Editor({ dialog, state, controller, pickDirectory }: { dialog: NonNullable<Dialog>; state: ViewState; controller: LibraryController; pickDirectory(): Promise<string | null> }) {
  const modelId = dialog.kind === 'source' ? dialog.modelId : undefined;
  const categoryOptions = categoryPaths([...CATEGORIES, FIRMWARE_CATEGORY,
    ...(state.models.find(item => item.id === modelId)?.telemetryCategories ?? []),
    ...state.sources.filter(item => item.modelId === modelId).map(resourceCategory)]);
  const [error, setError] = useState('');
  const initialModel = dialog.kind === 'model' || dialog.kind === 'copy-model' ? dialog.model : undefined;
  const [name, setName] = useState(dialog.kind === 'copy-model' ? `${dialog.model.name} 副本` : initialModel?.name ?? ''), [code, setCode] = useState(initialModel?.code ?? ''), [description, setDescription] = useState(initialModel?.description ?? '');
  const [rootPath, setRootPath] = useState(''), [initializeGit, setInitializeGit] = useState(false);
  const [path, setPath] = useState(dialog.kind === 'source' ? dialog.source?.absolutePath ?? dialog.draft?.path ?? '' : ''), [displayName, setDisplayName] = useState(dialog.kind === 'source' ? dialog.source?.displayName ?? dialog.draft?.name ?? '' : ''), [category, setCategory] = useState(dialog.kind === 'source' ? dialog.source ? resourceCategory(dialog.source) : dialog.category || '工程资料' : '工程资料'), [tags, setTags] = useState(dialog.kind === 'source' ? dialog.source?.tags.join(', ') ?? '' : ''), [type, setType] = useState<'file' | 'directory'>(dialog.kind === 'source' ? dialog.type : 'file');
  const [resourceKind, setResourceKind] = useState<ResourceKind>(dialog.kind === 'source' ? dialog.source?.resourceKind ?? dialog.draft?.resourceKind ?? (dialog.category === '测试细则' ? 'test_specification' : dialog.category === COMMAND_CATEGORY || dialog.category?.startsWith(COMMAND_CATEGORY + '/') ? 'command_library' : 'unspecified') : 'unspecified');
  const importingFirmware = dialog.kind === 'source' && !dialog.source && category === FIRMWARE_CATEGORY;
  const bulk = dialog.kind === 'remove-unavailable';
  const removing = bulk || dialog.kind === 'remove-model' || dialog.kind === 'remove-source';
  const sourcePath = dialog.kind === 'remove-source' ? dialog.source.absolutePath : '';
  const sourceName = dialog.kind === 'remove-source'
    ? (dialog.source.displayName === sourcePath ? '' : dialog.source.displayName) || sourcePath.split(/[\\/]/).filter(Boolean).at(-1) || sourcePath
    : '';
  const title = importingFirmware ? '导入当前固件' : bulk ? '取消所有不可访问的登记' : dialog.kind === 'organize' ? '整理型号目录' : dialog.kind === 'model' ? dialog.model ? '编辑型号' : '新建型号' : dialog.kind === 'copy-model' ? '复制型号配置' : dialog.kind === 'root' ? '设置主文件夹' : dialog.kind === 'source' ? dialog.source ? '修改资料登记' : type === 'directory' ? '添加目录' : '添加文件' : dialog.kind === 'remove-model' ? '取消型号登记' : '取消资料登记';
  const close = () => !state.busy && controller.patch({ dialog: null });
  const choose = async (file = false) => {
    try { const value = file ? await (pickDesktopFile() ?? controller.call('pick_file', {}).then(result => result.path)) : await pickDirectory(); if (value) setPath(value); }
    catch (reason) { setError(message(reason)); }
  };
  async function submit(event: React.FormEvent) {
    event.preventDefault(); setError('');
    if (bulk) {
      if (state.selectedId !== dialog.model.id) return setError('当前型号已变更，请返回并重新确认。');
      const entries = dialog.sources.map(({ id, absolutePath, type }) => ({ id, absolutePath, type }));
      await controller.perform('source_unregister_unavailable', { modelId: dialog.model.id, entries }, '已处理不可访问的登记。', true);
    } else if (dialog.kind === 'organize') {
      await controller.perform('project_organize', { modelId: dialog.model.id }, '目录已整理。', true);
    } else if (dialog.kind === 'copy-model') {
      if (!name.trim()) return setError('请输入副本型号名称。');
      if (!rootPath.trim()) return setError('请为副本选择独立主文件夹，避免两个型号共享工作区目录。');
      await controller.perform('model_copy', { sourceModelId: dialog.model.id, name, code, description, rootPath }, '型号配置已复制。', true);
    } else if (dialog.kind === 'root' || dialog.kind === 'model' && !dialog.model) {
      if (dialog.kind === 'model' && !name.trim()) return setError('请输入型号名称。');
      if (!rootPath.trim()) return setError('请输入或选择主文件夹，可填写准备创建的新目录。');
      await controller.perform('project_initialize', { ...(dialog.kind === 'root' ? { modelId: dialog.model.id } : { name, code, description }), rootPath, initializeGit }, '型号主文件夹与工作区已就绪。', true);
    } else if (dialog.kind === 'model') {
      if (!name.trim()) return setError('请输入型号名称。');
      await controller.perform('model_update', { modelId: dialog.model!.id, name, code, description }, '型号已保存。', true);
    } else if (dialog.kind === 'source') {
      if (!path.trim()) return setError('请输入 Windows Host 上的真实绝对路径。');
      if (category === FIRMWARE_CATEGORY && (type !== 'file' || !FIRMWARE_EXTENSIONS.has(path.trim().match(/\.[^.\\/]+$/)?.[0]?.toLocaleLowerCase() ?? ''))) return setError('固件与符号只登记 .out、.elf 或 .axf 文件。');
      if (importingFirmware) {
        const source = await controller.perform('source_register', { modelId: dialog.modelId, path, displayName,
          category, tags: tags.split(/[,，]/).map(t => t.trim()).filter(Boolean) }, '');
        if (source?.sourceId) await controller.perform('firmware_select',
          { modelId: dialog.modelId, sourceId: source.sourceId }, '已解析并更新当前固件。', true);
        return;
      }
      await controller.perform(dialog.source ? 'source_update' : 'source_register', { ...(dialog.source ? { sourceId: dialog.source.id } : { modelId: dialog.modelId }), path, displayName, category, resourceKind, tags: tags.split(/[,，]/).map(t => t.trim()).filter(Boolean) }, dialog.source ? '资料已更新' : '资料已登记', true);
    } else if (dialog.kind === 'remove-model') await controller.perform('model_remove', { modelId: dialog.model.id }, '型号与资料引用已取消登记，原始文件及会话仍保留。', true);
    else if (dialog.kind === 'remove-source') await controller.perform('source_unregister', { sourceId: dialog.source.id }, '已取消登记，原始文件仍在原位置。', true);
  }
  return <div className="vt-modal-backdrop" onKeyDown={event => { if (event.key === 'Escape') close(); }}><section className={removing ? 'vt-dialog vt-remove-dialog' : 'vt-dialog'} role="dialog" aria-modal="true" aria-labelledby="vt-dialog-title" aria-describedby={removing ? 'vt-remove-description' : undefined}><header><h2 id="vt-dialog-title">{title}</h2><button aria-label="关闭编辑窗口" onClick={close} disabled={state.busy}>×</button></header><form onSubmit={event => void submit(event)}>
    {importingFirmware && <p className="vt-form-help">解析成功后替换本型号的当前固件和符号。原文件保持不变。</p>}
    {dialog.kind === 'organize' && <div>
      <p>将“{dialog.model.name}”的旧文件整理到实际目录。请先停止录波、关闭历史查询和细则编辑。</p>
      <p className="vt-form-help">{dialog.model.rootPath}</p>
      <ul>
        <li>录波和协议快照移入 数据/database。</li>
        <li>旧草稿移入 测试细则，保留原文件名。</li>
        <li>已登记的独立生成文件按日期移入 指令/独立指令，运行时缓存只复制。</li>
      </ul>
      <p>保留外部自选路径，跳过重名或锁定的录波。请先备份型号目录。</p>
    </div>}
    {(dialog.kind === 'model' || dialog.kind === 'copy-model') && <><label>{dialog.kind === 'copy-model' ? '副本型号名称' : '型号名称'} *<input autoFocus required aria-label="型号名称" value={name} onChange={event => setName(event.target.value)} maxLength={256}/></label><label>型号编码<input aria-label="型号编码" value={code} onChange={event => setCode(event.target.value)} maxLength={128}/></label><label>型号说明<textarea aria-label="型号说明" value={description} onChange={event => setDescription(event.target.value)} maxLength={2048}/></label>{dialog.kind === 'model' && dialog.model &&
      <dl className="vt-catalog-info" aria-label="当前型号库">
        <dt>型号库文件</dt><dd>{state.catalogPath || '未获取到路径'}</dd>
        {state.catalogSelection && <><dt>选库来源</dt><dd>{state.catalogSelection.source}</dd>
          {!!state.catalogSelection.candidates.length && <>
            <dt>多库冲突</dt><dd role="alert">以下候选库未使用，请核对当前型号库。
              {state.catalogSelection.candidates.map(item => <div key={item.path}>{item.source} · {item.path}</div>)}</dd>
          </>}</>}
        {state.runtimeIdentity && <>
          <dt>Profile</dt><dd>{state.runtimeIdentity.profileId}</dd>
          <dt>运行实例</dt><dd>{state.runtimeIdentity.instanceId || '未启动'} · {state.runtimeIdentity.state}
            {state.runtimeIdentity.pid && ' · PID ' + state.runtimeIdentity.pid}
            <div>同库不同实例的事件、运行与工作集相互独立。</div></dd>
        </>}
        <dt>型号 ID</dt><dd>{dialog.model.id}</dd>
        <dt>主文件夹</dt><dd>{dialog.model.rootPath || '未设置'}</dd>
      </dl>}</>}
    {(dialog.kind === 'root' || dialog.kind === 'copy-model' || dialog.kind === 'model' && !dialog.model) && <><label>主文件夹 *<div className="vt-path-input"><input required aria-label="主文件夹" value={rootPath} onChange={event => setRootPath(event.target.value)} placeholder="例如 D:\Projects\TW2"/><button type="button" onClick={() => void pickDirectory().then(value => { if (value) setRootPath(value); }).catch(reason => setError(message(reason)))}>选择目录…</button></div></label><p className="vt-form-help">{dialog.kind === 'copy-model' ? '副本使用新的主目录和 DSH 工作区，不复制文件或历史会话。外部资料引用会创建新的登记 ID；主目录内资料需手动重新登记。' : '可选择已有目录，或填写要创建的新目录。保留已有资料，并关联型号工作区。'}</p>{dialog.kind !== 'copy-model' && <><label className="vt-checkbox"><input type="checkbox" checked={initializeGit} onChange={event => setInitializeGit(event.target.checked)}/>初始化本地 Git 仓库</label><p className="vt-form-help">仅初始化本地仓库，不提交或推送。主目录外登记的资料不自动纳入此仓库。</p></>}</>}
    {dialog.kind === 'source' && <><label>资料类型<select aria-label="资料类型" value={type} onChange={event => setType(event.target.value as 'file' | 'directory')}><option value="file">文件</option><option value="directory">目录</option></select></label><label>Windows 本地路径<div className="vt-path-input"><input autoFocus aria-label="Windows 本地路径" value={path} onChange={event => setPath(event.target.value)} placeholder={type === 'directory' ? String.raw`例如 D:\资料\技术文档` : String.raw`例如 D:\资料\设计说明.docx`}/><button type="button" onClick={() => void choose(type === 'file')}>{type === 'file' ? '选择文件…' : '选择目录…'}</button></div></label><label>显示名称<input aria-label="资料显示名称" value={displayName} onChange={event => setDisplayName(event.target.value)}/></label><label>资料用途<select aria-label="资料用途" value={resourceKind} onChange={event => setResourceKind(event.target.value as ResourceKind)}>{RESOURCE_KINDS.map(kind => <option key={kind} value={kind}>{RESOURCE_KIND_LABELS[kind]}{type === 'directory' && (kind === 'tc_protocol' || kind === 'tm_protocol') ? '目录' : ''}</option>)}</select></label><label>资料分类<select aria-label="资料分类" value={category} onChange={event => setCategory(event.target.value)}>{!categoryOptions.includes(category) && <option>{category}</option>}{categoryOptions.map(c => <option key={c}>{c}</option>)}</select></label><label>标签<input aria-label="资料标签" value={tags} onChange={event => setTags(event.target.value)} placeholder="使用逗号分隔"/></label></>}
    {bulk && <>
      <div className="vt-remove-target">
        <strong>{dialog.model.name} · {dialog.sources.length} 项不可访问的登记</strong>
        <ul className="vt-remove-paths">{dialog.sources.map(source => <li key={source.id}>{source.absolutePath}</li>)}</ul>
      </div>
      <p id="vt-remove-description" className="vt-remove-description">仅移除清单中仍不可访问的登记，保留磁盘文件。若目录只是暂时离线，请返回。</p>
    </>}
    {removing && !bulk && <>
      <div className="vt-remove-target">
        <strong>{dialog.kind === 'remove-model' ? dialog.model.name : sourceName}</strong>
        {sourcePath && sourcePath !== sourceName && <span>{sourcePath}</span>}
      </div>
      <p id="vt-remove-description" className="vt-remove-description">{dialog.kind === 'remove-model' ? '将移除型号和资料引用，保留本地文件及会话。' : '将从型号库移除此资料的引用，保留本地文件。'}</p>
    </>}
    {(error || state.error) && <p className="vt-form-error" role="alert">{error || state.error}</p>}
    <footer>
      {dialog.kind === 'model' && dialog.model && <button className="vt-danger vt-left" type="button" onClick={() => controller.patch({ dialog: { kind: 'remove-model', model: dialog.model! } })}>取消型号登记</button>}
      <button type="button" onClick={close} disabled={state.busy}>{removing ? '返回' : '取消'}</button>
      {removing
        ? <button className="vt-remove-confirm" type="submit" disabled={state.busy} aria-busy={state.busy}>{state.busy ? '正在取消登记…' : bulk ? '确认取消 ' + dialog.sources.length + ' 项登记' : '确认取消登记'}</button>
        : <button className="vt-primary" type="submit" disabled={state.busy}>{state.busy ? '正在保存…' : importingFirmware ? '解析并替换' : dialog.kind === 'model' && !dialog.model ? '创建型号' : dialog.kind === 'copy-model' ? '创建副本' : dialog.kind === 'organize' ? '开始整理' : '保存'}</button>}
    </footer>
  </form></section></div>;
}
