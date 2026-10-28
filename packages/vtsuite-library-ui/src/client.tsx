import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type { PropsRuntime, PropsRenderSlots, PropsRenderFactories } from '@deepseek-ai/dsh-client-ui-slots';
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client';
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client';
import type {} from '@deepseek-ai/dsh-api-remotes/client';
import type { ISessions, SessionReference } from '@deepseek-ai/dsh-api-session-controller/client';
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client';
import { libraryRemote, type UiModel, type UiSource, type UiResource, type UiResult } from './remote.js';
import styles from './styles.css';
import { registerSharedSidebar } from './shared-sidebar.js';
import { SatelliteMark } from './icons.js';
import { FishLogo } from '@deepseek-ai/dsh-client-ui-primitives';

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap { 'vtsuite.agent': { kind: 'single'; scope: 'session' } }
}
declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap { vtsuiteLibraryAgent: unknown }
}
const PANEL = 'vtsuite-library' as MainPanelId;
const CATEGORIES = ['协议与配置', '工程资料', '代码与脚本', '试验数据'];
type Dialog = { kind: 'model'; model?: UiModel } | { kind: 'root'; model: UiModel } | { kind: 'source'; modelId: string; type: 'file' | 'directory'; source?: UiSource; category?: string } | { kind: 'remove-source'; source: UiSource } | { kind: 'remove-model'; model: UiModel } | null;
interface ViewState { models: UiModel[]; sources: UiSource[]; selectedId: string; loading: boolean; busy: boolean; error: string; notice: string; dialog: Dialog; results: UiResource[]; searchStatus: string; preview: string; previewResourceId: string; sidebarCollapsed: boolean; searchOpen: boolean; nextOffset: number | null }
type Call = (operation: string, args: Record<string, unknown>) => Promise<UiResult>;
export class LibraryController {
  mainScrollTop = 0;
  resourceQuery = '';
  private activeSearchQuery = '';
  private searchEpoch = 0;
  private readEpoch = 0;
  agentExpanded = window.innerWidth >= 1240;
  private state: ViewState = { models: [], sources: [], selectedId: '', loading: true, busy: false, error: '', notice: '', dialog: null, results: [], searchStatus: '', preview: '', previewResourceId: '', sidebarCollapsed: false, searchOpen: false, nextOffset: null };
  private listeners = new Set<() => void>();
  private refreshTask?: Promise<void>;
  constructor(readonly call: Call) {}
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  patch(patch: Partial<ViewState>) { this.state = { ...this.state, ...patch }; for (const listener of this.listeners) listener(); }
  select(id: string) { this.searchEpoch++; this.readEpoch++; this.patch({ selectedId: id, results: [], searchStatus: '', preview: '', previewResourceId: '', error: '', notice: '', searchOpen: false, nextOffset: null }); }
  refresh() {
    if (this.refreshTask) return this.refreshTask;
    this.refreshTask = (async () => {
      try {
        const result = await this.call('snapshot', {});
        const models = result.models ?? [], sources = result.sources ?? [];
        this.patch({ models, sources, loading: false, selectedId: models.some(m => m.id === this.state.selectedId) ? this.state.selectedId : models[0]?.id ?? '' });
      } catch (error) { this.patch({ loading: false, error: message(error) }); }
      finally { this.refreshTask = undefined; }
    })();
    return this.refreshTask;
  }
  async perform(operation: string, args: Record<string, unknown>, notice: string, closeDialog = false) {
    if (this.state.busy) return;
    this.patch({ busy: true, error: '', notice: '' });
    try {
      const result = await this.call(operation, args);
      if (this.refreshTask) await this.refreshTask;
      await this.refresh();
      if (['model_create', 'project_initialize'].includes(operation) && result.modelId) this.select(result.modelId);
      this.patch({ notice: result.gitStatus ? `${notice} ${result.gitStatus}` : result.status === 'OPEN_REQUEST_ACCEPTED' ? '系统已接收请求，请检查实际打开的窗口。' : notice, ...(closeDialog ? { dialog: null } : {}) });
    } catch (error) { this.patch({ error: message(error) }); }
    finally { this.patch({ busy: false }); }
  }
  async search(query: string, offset = 0) {
    const epoch = ++this.searchEpoch;
    this.readEpoch++;
    if (offset) query = this.activeSearchQuery;
    else this.activeSearchQuery = query;
    const modelId = this.state.selectedId;
    this.patch({ error: '', preview: '', previewResourceId: '', searchOpen: true });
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
function pickDesktopFile(): Promise<string | null> | undefined {
  const bridge = (globalThis as unknown as { __DSH_HOST_PATHS__?: { pathFor(file: File): string } }).__DSH_HOST_PATHS__;
  if (!bridge) return;
  return new Promise((resolve, reject) => {
    // Desktop's official webUtils bridge supplies the real local path. No file
    // content is read, uploaded or registered until the operator saves the form.
    const picker = document.createElement('input'); picker.type = 'file';
    picker.oncancel = () => resolve(null);
    picker.onchange = () => {
      try { const file = picker.files?.[0]; const selected = file ? bridge.pathFor(file) : null; if (file && !selected) throw new Error('Desktop 未返回真实文件路径，请手动输入。'); resolve(selected); }
      catch (error) { reject(error); }
    };
    picker.click();
  });
}
function Glyph({ kind }: { kind: 'model' | 'chat' | 'file' | 'directory' }) {
  if (kind === 'model') return <SatelliteMark/>;
  if (kind === 'chat') return <FishLogo size={22}/>;
  return <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">{kind === 'directory' ? <path d="M3 6h7l2 3h9v11H3V6z"/> : <path d="M6 3h8l4 4v14H6V3zM14 3v5h4M9 12h6M9 16h6"/>}</svg>;
}

export const inject = ['slots', 'layout', 'remote', 'sessions', 'conversation', 'uiConversation', 'uiWorkspace'];
export async function apply(root: Context) {
  await root.remote.$mount(libraryRemote).catch(error => { console.error('[VTSuite] Remote mount failed', error); throw error; });
  root.inject(['remote.vtsuiteLibrary'], mountUi);
}
function mountUi(root: Context) {
  // Host and Client both augment Cordis Context in the workspace typecheck.
  // The browser half explicitly selects the documented Client sessions face.
  const ctx = root as unknown as Omit<Context, 'sessions'> & { sessions: ISessions };
  const remote = ctx.remote as unknown as { vtsuiteLibrary: { request(operation: string, args: Record<string, unknown>): Promise<{ ok: boolean; value?: UiResult; error?: { message: string; code: string } }> } };
  const call: Call = async (operation, args) => {
    const response = await remote.vtsuiteLibrary.request(operation, args);
    if (!response.ok) throw new Error(response.error?.message ?? 'Host 连接失败，请刷新或重启开发 Profile。');
    const result = response.value!;
    if (!['OK', 'PARTIAL_RESULT', 'OPEN_REQUEST_ACCEPTED'].includes(result.status)) throw new Error(`${result.status}：${result.message ?? '操作未完成'}`);
    return result;
  };
  const controller = new LibraryController(call);
  ctx.effect(() => { const style = document.createElement('style'); style.dataset.pluginCss = '@vtsuite/library-ui'; style.textContent = styles; document.head.append(style); return () => style.remove(); });

  function EmbeddedAgent(props: PropsRuntime<'vtsuite.agent'> & PropsRenderFactories) {

    return <div className="vt-native-agent">{props.renderFactorySlot('conversation.content', { variant: 'embedded', phase: 'active', hero: false })}</div>;
  }

  function Workspace(props: PropsRuntime<'main'> & PropsRenderSlots<'vtsuite.agent'> & PropsRenderFactories) {
    const state = useLibrary(controller), model = state.models.find(m => m.id === state.selectedId);
    const mainScroll = useRef<HTMLElement>(null);
    const searchAnchor = useRef<HTMLElement>(null);
    const searchPopup = useRef<HTMLElement>(null);
    const [popupLayout, setPopupLayout] = useState({ height: 300, above: false, left: 0, width: 300, top: 0, bottom: 0 });
    useLayoutEffect(() => { if (mainScroll.current) mainScroll.current.scrollTop = controller.mainScrollTop; }, []);
    const sources = state.sources.filter(source => source.modelId === state.selectedId);
    const [agentExpanded, setAgentExpanded] = useState(controller.agentExpanded), [query, setQuery] = useState(controller.resourceQuery);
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
    const [reference, setReference] = useState<SessionReference>(), [agentError, setAgentError] = useState('');
    const [sessionRequest, setSessionRequest] = useState<{ epoch: number; modelId?: string; createNew?: boolean; sessionId?: string }>({ epoch: 0 });
    useEffect(() => { controller.agentExpanded = agentExpanded; }, [agentExpanded]);
    const consumedRequests = useRef(new Set<number>());
    const [history, setHistory] = useState<{ sessionId: string; legacy: boolean }[]>([]);
    useEffect(() => {
      if (!model) { setReference(undefined); return; }
      let cancelled = false, retained: SessionReference | undefined;
      setReference(undefined); setAgentError('');
      (async () => {
        const explicit = sessionRequest.modelId === model.id && !consumedRequests.current.has(sessionRequest.epoch);
        if (explicit) consumedRequests.current.add(sessionRequest.epoch);
        const result = await controller.call('agent_session', { modelId: model.id, createNew: explicit && !!sessionRequest.createNew, ...(explicit && sessionRequest.sessionId ? { sessionId: sessionRequest.sessionId } : {}) });
        if (cancelled || !result.sessionId) return;
        const acquired = ctx.sessions.retain(result.sessionId as never, { source: 'vtsuiteLibraryAgent' }); retained = acquired;
        await acquired.ready;
        if (cancelled) { acquired.release(); return; }
        setReference(acquired);
        const resultHistory = await controller.call('agent_sessions', { modelId: model.id });
        if (!cancelled) setHistory(resultHistory.sessions ?? []);
      })().catch(error => { if (!cancelled) setAgentError(message(error)); });
      return () => { cancelled = true; retained?.release(); };
    }, [model?.id, model?.workspaceId, sessionRequest.epoch]);
    const switchSession = (sessionId?: string) => {
      controller.patch({ notice: '原会话和文字草稿已保留，可在会话列表中恢复。' });
      setSessionRequest(value => ({ epoch: value.epoch + 1, modelId: model?.id, ...(sessionId ? { sessionId } : { createNew: true }) }));
    };
    const accessible = sources.filter(s => s.exists).length;
    const status = !sources.length ? '暂无资料' : accessible !== sources.length ? '部分不可访问' : model?.hasFiles ? '资料可访问' : model?.contentUnknown ? '资料状态待检查' : '目录已就绪';
    const statusClass = accessible !== sources.length ? 'warning' : model?.hasFiles ? '' : 'neutral';
    const add = (type: 'file' | 'directory', category?: string) => model && controller.patch({ dialog: { kind: 'source', modelId: model.id, type, category } });
    const pickDirectory = () => {
      const desktop = (globalThis as unknown as { __DSH_DIRECTORY_PICKER__?: { pick(): Promise<string | null> } }).__DSH_DIRECTORY_PICKER__;
      return desktop ? desktop.pick() : ctx.uiWorkspace.pickDirectory();
    };
    return <div className="vt-workbench" data-agent-expanded={agentExpanded} data-testid="library-workbench">
      <main className="vt-main" ref={mainScroll} onScroll={event => { controller.mainScrollTop = event.currentTarget.scrollTop; }} aria-label="综合库工作区">
        <header className="vt-page-header"><div><p className="vt-breadcrumb">综合库 / 型号</p><h1>{model?.name ?? '型号库'}</h1><div className="vt-model-meta"><span>{model?.code || '未填写型号编码'}</span><span>{sources.length} 项资料来源</span><span className={'vt-status ' + statusClass}>{status}</span></div>{model?.rootPath && <code className="vt-root-path" title={model.rootPath}>{model.rootPath}</code>}</div><div className="vt-header-actions"><button onClick={() => setAgentExpanded(value => !value)} aria-pressed={agentExpanded}>DSH Agent</button>{model && <><button onClick={() => controller.patch({ dialog: { kind: 'model', model } })}>编辑型号</button>{!model.rootPath && <button onClick={() => controller.patch({ dialog: { kind: 'root', model } })}>设置主文件夹</button>}<button onClick={() => add('file')}>＋ 添加文件</button><button className="vt-primary" onClick={() => add('directory')}>＋ 添加目录</button></>}</div></header>
        {state.error && <div className="vt-alert" role="alert">{state.error}<button aria-label="关闭错误提示" onClick={() => controller.patch({ error: '' })}>×</button></div>}{state.notice && <div className="vt-notice" role="status">{state.notice}<button aria-label="关闭操作提示" onClick={() => controller.patch({ notice: '' })}>×</button></div>}
        {!model ? <section className="vt-empty"><SatelliteMark size={40}/><h2>{state.loading ? '正在读取综合库' : '先创建一个型号'}</h2><p>选择主文件夹，集中管理资料与型号会话。</p><button className="vt-primary" onClick={() => controller.patch({ dialog: { kind: 'model' } })}>新建型号</button></section> : <>
          {model.description && <p className="vt-description">{model.description}</p>}
          <section className="vt-summary" aria-label="资料概况"><strong>资料概况</strong><span>文件 <b>{sources.filter(s => s.type === 'file').length}</b></span><span>目录 <b>{sources.filter(s => s.type === 'directory').length}</b></span><span>可访问 <b>{accessible}</b></span><span>不可访问 <b>{sources.length - accessible}</b></span><small>文件名搜索 · 按需正文读取</small></section>
          <section className="vt-search vt-floating-search" ref={searchAnchor} onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); controller.patch({ searchOpen: false }); } }}>
            <form onSubmit={event => { event.preventDefault(); void controller.search(query); }}><input aria-label="搜索资料文件名" placeholder="搜索文件名、相对路径或标签" value={query} onChange={event => { setQuery(event.target.value); controller.resourceQuery = event.target.value; }}/><button className="vt-primary" type="submit">搜索文件</button></form>
            {state.searchOpen && <section className="vt-search-popup" ref={searchPopup} {...{ popover: 'auto' }} aria-label="文件搜索结果" style={{ maxHeight: popupLayout.height, left: popupLayout.left, width: popupLayout.width, ...(popupLayout.above ? { top: 'auto', bottom: popupLayout.bottom } : { top: popupLayout.top, bottom: 'auto' }) }}><header><strong>{state.searchStatus || '正在搜索…'}</strong><button aria-label="关闭搜索结果" onClick={() => controller.patch({ searchOpen: false })}>×</button></header><div className="vt-search-scroll">{state.results.map(resource => <article className="vt-search-result" key={resource.resourceId}><div><strong>{resource.filename}</strong><code>{resource.absolutePath}</code></div><button onClick={() => void controller.read(resource)}>读取正文</button><button onClick={() => void controller.perform('resource_open', { resourceId: resource.resourceId }, '')}>打开</button><button onClick={() => void controller.perform('resource_locate', { resourceId: resource.resourceId, revealInExplorer: true }, '')}>定位</button>{state.previewResourceId === resource.resourceId && state.preview && <pre className="vt-preview" aria-label={`资料正文 ${resource.filename}`}>{state.preview}</pre>}</article>)}</div>{state.nextOffset !== null && <footer><span>已显示 {state.results.length} 项</span><button onClick={() => void controller.search(query, state.nextOffset!)}>查看全部 / 加载更多</button></footer>}</section>}
          </section>
          <section className="vt-resources"><header className="vt-section-title"><h2>工程资源</h2><button onClick={() => void controller.refresh()}>↻ 刷新资料</button></header>{CATEGORIES.map(category => { const entries = sources.filter(source => (CATEGORIES.includes(source.category) ? source.category : '工程资料') === category); return <section className="vt-resource-group" key={category}><header><h3>{category}<span>{entries.length}</span></h3><button aria-label={`添加${category}`} onClick={() => add('file', category)}>＋ 添加</button></header>{entries.length ? entries.map(source => <article className="vt-source" key={source.id}><span className="vt-source-icon"><Glyph kind={source.type}/></span><div className="vt-source-detail"><div><strong>{source.displayName || source.absolutePath.split(/[\\/]/).at(-1)}</strong><span className={'vt-status ' + (source.exists ? '' : 'warning')}>{source.exists ? '可访问' : '不可访问'}</span><small>{source.type === 'directory' ? '目录' : '文件'}</small></div><code title={source.absolutePath}>{source.absolutePath}</code>{source.tags.length > 0 && <small>{source.tags.join(' / ')}</small>}</div><div className="vt-source-actions"><button aria-label={`打开 ${source.displayName || source.absolutePath}`} disabled={state.busy || !source.exists} onClick={() => void controller.perform('source_open', { sourceId: source.id }, '系统已接收打开请求。')}>打开</button><button aria-label={`定位 ${source.displayName || source.absolutePath}`} disabled={state.busy || !source.exists} onClick={() => void controller.perform('source_locate', { sourceId: source.id }, '系统已接收定位请求。')}>定位</button><button aria-label={`修改 ${source.displayName || source.absolutePath}`} onClick={() => controller.patch({ dialog: { kind: 'source', modelId: model.id, type: source.type, source } })}>修改</button><button className="vt-danger" aria-label={`取消登记 ${source.displayName || source.absolutePath}`} onClick={() => controller.patch({ dialog: { kind: 'remove-source', source } })}>取消登记</button></div></article>) : <p className="vt-group-empty">尚未登记{category}，可添加文件或目录。</p>}</section>; })}</section>
        </>}
      </main>
      <aside className="vt-agent" aria-label="型号 Agent"><header><div><strong>{model?.name ?? '型号'} · DSH Agent</strong><small>{history.find(item => item.sessionId === reference?.sessionId)?.legacy ? '旧会话 · 原工作目录保留' : model?.workspaceId ? '型号工作区会话' : '旧会话保留，可设置主文件夹'}</small></div><button aria-label="收起 Agent" onClick={() => setAgentExpanded(false)}>×</button></header>
        <div className="vt-agent-toolbar"><button disabled={!reference} onClick={() => reference && ctx.uiWorkspace.openSession(reference.sessionId)}>在 DSH 中打开</button><button disabled={!model?.workspaceId || (!reference && !agentError)} onClick={() => switchSession()}>新会话</button><select disabled={!reference} aria-label="型号会话历史" value={reference?.sessionId ?? ''} onChange={event => switchSession(event.target.value)}><option value="" disabled>选择会话</option>{history.map((item, index) => <option key={item.sessionId} value={item.sessionId}>{item.legacy ? '旧会话' : `会话 ${index + 1}`} · {item.sessionId.replace(/^session-/, '').slice(0, 8)}</option>)}</select></div>
        {agentError ? <div className="vt-agent-empty"><p role="alert">{agentError}</p>{model && !model.rootPath && <button onClick={() => controller.patch({ dialog: { kind: 'root', model } })}>设置主文件夹</button>}</div> : reference ? <props.SessionProvider session={reference}>{props.renderSlot('vtsuite.agent', {})}</props.SessionProvider> : <div className="vt-agent-empty">{model ? '正在连接原生会话…' : '请先选择或创建型号'}</div>}
      </aside>
      {state.dialog && <Editor dialog={state.dialog} state={state} controller={controller} pickDirectory={pickDirectory}/>}
    </div>;
  }

  function DshRoute() { useEffect(() => ctx.layout.selectPanel(null), []); return null; }
  ctx.slots.inject('main', function* () {
    yield ctx.slots.register({ name: 'main', key: PANEL, children: { 'vtsuite.agent': { kind: 'single', scope: 'session' } } }, Workspace);
    yield ctx.slots.register({ name: 'main', key: 'vtsuite-dsh' }, DshRoute);
  });
  ctx.slots.inject('vtsuite.agent', () => ctx.slots.register({ name: 'vtsuite.agent' }, EmbeddedAgent));
  ctx.slots.inject('sidebar.panellist', function* () {
    yield ctx.slots.register({ name: 'sidebar.panellist', id: PANEL, order: -100, label: '型号' }, () => <Glyph kind="model"/>);
    yield ctx.slots.register({ name: 'sidebar.panellist', id: 'vtsuite-dsh', order: -99, label: 'DSH' }, () => <Glyph kind="chat"/>);
  });
  registerSharedSidebar(ctx, controller, PANEL);
  const sync = () => {
    if (ctx.layout.panelInfo.getSnapshot().activePanelId === PANEL) {
      ctx.layout.closeRightbar();
      void controller.refresh();
    }
  };
  ctx.effect(() => { const off = ctx.layout.panelInfo.subscribe(sync); sync(); const timer = setInterval(() => { if (ctx.layout.panelInfo.getSnapshot().activePanelId === PANEL && !controller.getSnapshot().busy) void controller.refresh(); }, 3000); return () => { off(); clearInterval(timer); }; });
}

function Editor({ dialog, state, controller, pickDirectory }: { dialog: NonNullable<Dialog>; state: ViewState; controller: LibraryController; pickDirectory(): Promise<string | null> }) {
  const [error, setError] = useState('');
  const [name, setName] = useState(dialog.kind === 'model' ? dialog.model?.name ?? '' : ''), [code, setCode] = useState(dialog.kind === 'model' ? dialog.model?.code ?? '' : ''), [description, setDescription] = useState(dialog.kind === 'model' ? dialog.model?.description ?? '' : '');
  const [rootPath, setRootPath] = useState(''), [initializeGit, setInitializeGit] = useState(false);
  const [path, setPath] = useState(dialog.kind === 'source' ? dialog.source?.absolutePath ?? '' : ''), [displayName, setDisplayName] = useState(dialog.kind === 'source' ? dialog.source?.displayName ?? '' : ''), [category, setCategory] = useState(dialog.kind === 'source' ? dialog.source?.category || dialog.category || '工程资料' : '工程资料'), [tags, setTags] = useState(dialog.kind === 'source' ? dialog.source?.tags.join(', ') ?? '' : ''), [type, setType] = useState<'file' | 'directory'>(dialog.kind === 'source' ? dialog.type : 'file');
  const title = dialog.kind === 'model' ? dialog.model ? '编辑型号' : '新建型号' : dialog.kind === 'root' ? '设置主文件夹' : dialog.kind === 'source' ? dialog.source ? '修改资料登记' : type === 'directory' ? '添加目录' : '添加文件' : dialog.kind === 'remove-model' ? '取消型号登记' : '取消资料登记';
  const close = () => !state.busy && controller.patch({ dialog: null });
  const choose = async (file = false) => {
    try { const value = file ? await (pickDesktopFile() ?? controller.call('pick_file', {}).then(result => result.path)) : await pickDirectory(); if (value) setPath(value); }
    catch (reason) { setError(message(reason)); }
  };
  async function submit(event: React.FormEvent) {
    event.preventDefault(); setError('');
    if (dialog.kind === 'root' || dialog.kind === 'model' && !dialog.model) {
      if (dialog.kind === 'model' && !name.trim()) return setError('请输入型号名称。');
      if (!rootPath.trim()) return setError('请输入或选择主文件夹，可填写准备创建的新目录。');
      await controller.perform('project_initialize', { ...(dialog.kind === 'root' ? { modelId: dialog.model.id } : { name, code, description }), rootPath, initializeGit }, '型号主文件夹与工作区已就绪。', true);
    } else if (dialog.kind === 'model') {
      if (!name.trim()) return setError('请输入型号名称。');
      await controller.perform('model_update', { modelId: dialog.model!.id, name, code, description }, '型号已保存。', true);
    } else if (dialog.kind === 'source') {
      if (!path.trim()) return setError('请输入 Windows Host 上的真实绝对路径。');
      await controller.perform(dialog.source ? 'source_update' : 'source_register', { ...(dialog.source ? { sourceId: dialog.source.id } : { modelId: dialog.modelId }), path, displayName, category, tags: tags.split(/[,，]/).map(t => t.trim()).filter(Boolean) }, '资料已登记，原始文件保持不变。', true);
    } else if (dialog.kind === 'remove-model') await controller.perform('model_remove', { modelId: dialog.model.id }, '型号与资料引用已取消登记，原始文件及会话仍保留。', true);
    else await controller.perform('source_unregister', { sourceId: dialog.source.id }, '已取消登记，原始文件仍在原位置。', true);
  }
  return <div className="vt-modal-backdrop" onKeyDown={event => { if (event.key === 'Escape') close(); }}><section className="vt-dialog" role="dialog" aria-modal="true" aria-labelledby="vt-dialog-title"><header><h2 id="vt-dialog-title">{title}</h2><button aria-label="关闭编辑窗口" onClick={close}>×</button></header><form onSubmit={event => void submit(event)}>
    {dialog.kind === 'model' && <><label>型号名称 *<input autoFocus required aria-label="型号名称" value={name} onChange={event => setName(event.target.value)} maxLength={256}/></label><label>型号编码<input aria-label="型号编码" value={code} onChange={event => setCode(event.target.value)} maxLength={128}/></label><label>型号说明<textarea aria-label="型号说明" value={description} onChange={event => setDescription(event.target.value)} maxLength={2048}/></label>{dialog.model?.rootPath && <p className="vt-form-help">主文件夹：{dialog.model.rootPath}</p>}</>}
    {(dialog.kind === 'root' || dialog.kind === 'model' && !dialog.model) && <><label>主文件夹 *<div className="vt-path-input"><input required aria-label="主文件夹" value={rootPath} onChange={event => setRootPath(event.target.value)} placeholder="例如 D:\Projects\TW2"/><button type="button" onClick={() => void pickDirectory().then(value => { if (value) setRootPath(value); }).catch(reason => setError(message(reason)))}>选择目录…</button></div></label><p className="vt-form-help">可选择已有目录，或填写要创建的新目录。保留已有资料，并关联型号工作区。</p><label className="vt-checkbox"><input type="checkbox" checked={initializeGit} onChange={event => setInitializeGit(event.target.checked)}/>初始化本地 Git 仓库</label><p className="vt-form-help">仅初始化本地仓库，不提交或推送。主目录外登记的资料不自动纳入此仓库。</p></>}
    {dialog.kind === 'source' && <><label>资料类型<select aria-label="资料类型" value={type} onChange={event => setType(event.target.value as 'file' | 'directory')}><option value="file">文件</option><option value="directory">目录</option></select></label><label>Windows 本地路径<div className="vt-path-input"><input autoFocus aria-label="Windows 本地路径" value={path} onChange={event => setPath(event.target.value)} placeholder={type === 'directory' ? String.raw`例如 D:\资料\技术文档` : String.raw`例如 D:\资料\设计说明.docx`}/><button type="button" onClick={() => void choose(type === 'file')}>{type === 'file' ? '选择文件…' : '选择目录…'}</button></div></label><p className="vt-form-help">只登记引用，不复制、移动或修改原始资料。主目录外的资料不会自动纳入型号 Git。</p><label>显示名称<input aria-label="资料显示名称" value={displayName} onChange={event => setDisplayName(event.target.value)}/></label><label>资料分类<select aria-label="资料分类" value={category} onChange={event => setCategory(event.target.value)}>{!CATEGORIES.includes(category) && <option>{category}</option>}{CATEGORIES.map(c => <option key={c}>{c}</option>)}</select></label><label>标签<input aria-label="资料标签" value={tags} onChange={event => setTags(event.target.value)} placeholder="使用逗号分隔"/></label></>}
    {(dialog.kind === 'remove-model' || dialog.kind === 'remove-source') && <p>确认取消“{dialog.kind === 'remove-model' ? dialog.model.name : dialog.source.displayName || dialog.source.absolutePath}”的登记？<strong>原始文件、目录和会话不会删除。</strong></p>}
    {(error || state.error) && <p className="vt-form-error" role="alert">{error || state.error}</p>}<footer>{dialog.kind === 'model' && dialog.model && <button className="vt-danger vt-left" type="button" onClick={() => controller.patch({ dialog: { kind: 'remove-model', model: dialog.model! } })}>取消型号登记</button>}<button type="button" onClick={close} disabled={state.busy}>取消</button><button className={dialog.kind.startsWith('remove') ? 'vt-danger-solid' : 'vt-primary'} type="submit" disabled={state.busy}>{state.busy ? '正在保存…' : dialog.kind.startsWith('remove') ? '确认取消登记' : dialog.kind === 'model' && !dialog.model ? '创建型号' : '保存'}</button></footer>
  </form></section></div>;
}
