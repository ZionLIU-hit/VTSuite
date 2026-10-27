import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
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

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap { 'vtsuite.agent': { kind: 'single'; scope: 'session' } }
}
declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap { vtsuiteLibraryAgent: unknown }
}
const PANEL = 'vtsuite-library' as MainPanelId;
const CATEGORIES = ['协议与配置', '工程资料', '代码与脚本', '试验数据'];
type Dialog = { kind: 'model'; model?: UiModel } | { kind: 'source'; modelId: string; type: 'file' | 'directory'; source?: UiSource; category?: string } | { kind: 'remove-source'; source: UiSource } | { kind: 'remove-model'; model: UiModel } | null;
interface ViewState { models: UiModel[]; sources: UiSource[]; selectedId: string; loading: boolean; busy: boolean; error: string; notice: string; dialog: Dialog; results: UiResource[]; searchStatus: string; preview: string }
type Call = (operation: string, args: Record<string, unknown>) => Promise<UiResult>;
export class LibraryController {
  private state: ViewState = { models: [], sources: [], selectedId: '', loading: true, busy: false, error: '', notice: '', dialog: null, results: [], searchStatus: '', preview: '' };
  private listeners = new Set<() => void>();
  private refreshTask?: Promise<void>;
  constructor(readonly call: Call) {}
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  patch(patch: Partial<ViewState>) { this.state = { ...this.state, ...patch }; for (const listener of this.listeners) listener(); }
  select(id: string) { this.patch({ selectedId: id, results: [], searchStatus: '', preview: '', error: '' }); }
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
      this.patch({ notice: result.status === 'OPEN_REQUEST_ACCEPTED' ? '系统已接收请求，请检查实际打开的窗口。' : notice, ...(closeDialog ? { dialog: null } : {}) });
      if (operation === 'model_create' && result.modelId) this.select(result.modelId);
    } catch (error) { this.patch({ error: message(error) }); }
    finally { this.patch({ busy: false }); }
  }
  async search(query: string) {
    this.patch({ error: '', preview: '' });
    try {
      const result = await this.call('resource_search', { query, modelId: this.state.selectedId, limit: 50 });
      this.patch({ results: result.results ?? [], searchStatus: result.status === 'PARTIAL_RESULT' ? `部分结果：${result.reasons?.join('、') || '存在不可访问条目'}` : `找到 ${result.results?.length ?? 0} 个文件` });
    } catch (error) { this.patch({ error: message(error) }); }
  }
  async read(resource: UiResource) {
    try { const result = await this.call('resource_read', { resourceId: resource.resourceId, maxChars: 8000 }); this.patch({ preview: result.text ?? '' }); }
    catch (error) { this.patch({ error: message(error) }); }
  }
  async bindSession(modelId: string, sessionId: string) {
    await this.call('session_bind', { modelId, sessionId });
    if (this.refreshTask) await this.refreshTask;
    await this.refresh();
  }
}
function message(error: unknown) { return error instanceof Error ? error.message : String(error); }
function useLibrary(controller: LibraryController) { return useSyncExternalStore(controller.subscribe, controller.getSnapshot); }
function Glyph({ kind }: { kind: 'model' | 'chat' | 'file' | 'directory' }) {
  return <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">{kind === 'model' ? <><path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z"/></> : kind === 'chat' ? <path d="M4 4h16v12H9l-5 4V4zM8 8h8M8 12h6"/> : kind === 'directory' ? <path d="M3 6h7l2 3h9v11H3V6z"/> : <path d="M6 3h8l4 4v14H6V3zM14 3v5h4M9 12h6M9 16h6"/>}</svg>;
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

  function ModelSidebar({ collapsed }: PropsRuntime<'sidebar'>) {
    const state = useLibrary(controller), [filter, setFilter] = useState('');
    const filtered = state.models.filter(model => `${model.name}\n${model.code}`.toLocaleLowerCase().includes(filter.toLocaleLowerCase()));
    return <div className="vt-sidebar" data-testid="model-sidebar" data-collapsed={collapsed}>
      <nav className="vt-rail" aria-label="VTSuite 导航"><span className="vt-monogram" title="VTSuite">VT</span><button className="vt-rail-link is-active" aria-label="型号" title="型号" onClick={() => ctx.layout.selectPanel(PANEL)}><Glyph kind="model"/><span>型号</span></button><button className="vt-rail-link" aria-label="DSH" title="DSH 原生对话" onClick={() => ctx.layout.selectPanel(null)}><Glyph kind="chat"/><span>DSH</span></button><button className="vt-rail-fold" aria-label={collapsed ? '展开型号资源管理器' : '收起型号资源管理器'} onClick={() => ctx.layout.toggleSidebar()}>{collapsed ? '›' : '‹'}</button><span className="vt-rail-bottom">0.2</span></nav>
      {!collapsed && <section className="vt-explorer" aria-label="型号资源管理器"><header><div><strong>VTSuite</strong><span>综合库</span></div><button aria-label="收起型号资源管理器" onClick={() => ctx.layout.toggleSidebar()}>‹</button></header><div className="vt-explorer-heading"><h2>型号</h2><span>{state.models.length}</span></div><input aria-label="搜索型号" placeholder="搜索名称或编码" value={filter} onChange={e => setFilter(e.target.value)}/><button className="vt-new-model" onClick={() => controller.patch({ dialog: { kind: 'model' } })}>＋ 新建型号</button><div className="vt-model-list">{filtered.map(model => <button className={'vt-model-row ' + (state.selectedId === model.id ? 'is-selected' : '')} key={model.id} aria-pressed={state.selectedId === model.id} onClick={() => controller.select(model.id)}><span className="vt-model-mark"><Glyph kind="model"/></span><span className="vt-model-label"><strong>{model.name}</strong><small>{model.code || '未填写编码'}</small></span><span className="vt-count" title="已登记资料数量">{model.sourceCount}</span></button>)}{!filtered.length && <p className="vt-muted vt-list-empty">{state.loading ? '正在读取型号…' : state.models.length ? '没有匹配的型号' : '还没有型号，点击上方新建。'}</p>}</div><footer><span>本机资料引用</span><button onClick={() => void controller.refresh()} aria-label="刷新型号和资料">↻ 刷新</button></footer></section>}
    </div>;
  }

  function EmbeddedAgent(props: PropsRuntime<'vtsuite.agent'> & PropsRenderFactories) {

    return <div className="vt-native-agent">{props.renderFactorySlot('conversation.content', { variant: 'embedded', phase: 'active', hero: false })}</div>;
  }

  function Workspace(props: PropsRuntime<'main'> & PropsRenderSlots<'vtsuite.agent'> & PropsRenderFactories) {
    const state = useLibrary(controller), model = state.models.find(m => m.id === state.selectedId);
    const sources = state.sources.filter(source => source.modelId === state.selectedId);
    const [agentExpanded, setAgentExpanded] = useState(window.innerWidth >= 1240), [query, setQuery] = useState('');
    const [reference, setReference] = useState<SessionReference>(), [agentError, setAgentError] = useState(''), [sessionRetry, setSessionRetry] = useState({ modelId: '', epoch: 0 });
    const sessionEpoch = sessionRetry.modelId === model?.id ? sessionRetry.epoch : 0;
    const consumedSessionRetry = useRef(0);
    useEffect(() => {
      if (!model) { setReference(undefined); return; }
      let cancelled = false, retained: SessionReference | undefined;
      setReference(undefined); setAgentError('');
      (async () => {
        const forceNew = sessionEpoch > consumedSessionRetry.current;
        if (forceNew) consumedSessionRetry.current = sessionEpoch;
        let sessionId = forceNew ? undefined : model.agentSessionId;
        if (!sessionId) {
          sessionId = await ctx.sessions.create({ cwd: sources.find(s => s.type === 'directory' && s.exists)?.absolutePath ?? ctx.remote.$host.home });
          await controller.bindSession(model.id, sessionId);
        }
        if (cancelled) return;
        const acquired = ctx.sessions.retain(sessionId as never, { source: 'vtsuiteLibraryAgent' }); retained = acquired;
        await acquired.ready;
        if (cancelled) { acquired.release(); return; }
        ctx.conversation.input.requestDraftInitialization(acquired.binding, { prompt: `当前型号：${model.name}；modelId=${model.id}。请使用 VTSuite 综合库工具处理本型号资料。`, whenDraftExists: 'keep' });
        setReference(acquired);
      })().catch(error => { if (!cancelled) setAgentError(message(error)); });
      return () => { cancelled = true; retained?.release(); };
      // A model has one durable Session. Snapshot refreshes do not replace its live binding.
    }, [model?.id, sessionEpoch]);
    const accessible = sources.filter(s => s.exists).length;
    const add = (type: 'file' | 'directory', category?: string) => model && controller.patch({ dialog: { kind: 'source', modelId: model.id, type, category } });
    return <div className="vt-workbench" data-agent-expanded={agentExpanded} data-testid="library-workbench">
      <main className="vt-main" aria-label="综合库工作区"><header className="vt-page-header"><div><p className="vt-breadcrumb">综合库 / 型号</p><h1>{model?.name ?? '型号库'}</h1><div className="vt-model-meta"><span>{model?.code || '未填写型号编码'}</span><span>{sources.length} 项资料来源</span><span className={sources.length && accessible !== sources.length ? 'vt-status warning' : 'vt-status'}>{sources.length ? accessible === sources.length ? '全部可访问' : `${sources.length - accessible} 项不可访问` : '尚未登记资料'}</span></div></div><div className="vt-header-actions"><button onClick={() => setAgentExpanded(value => !value)} aria-pressed={agentExpanded}>DSH Agent</button>{model && <><button onClick={() => controller.patch({ dialog: { kind: 'model', model } })}>编辑型号</button><button onClick={() => add('file')}>＋ 添加文件</button><button className="vt-primary" onClick={() => add('directory')}>＋ 添加目录</button></>}</div></header>
      {state.error && <div className="vt-alert" role="alert">{state.error}<button aria-label="关闭错误提示" onClick={() => controller.patch({ error: '' })}>×</button></div>}{state.notice && <div className="vt-notice" role="status">{state.notice}<button aria-label="关闭操作提示" onClick={() => controller.patch({ notice: '' })}>×</button></div>}
      {!model ? <section className="vt-empty"><Glyph kind="model"/><h2>{state.loading ? '正在读取综合库' : '先创建一个型号'}</h2><p>按型号集中管理本机的协议、文档、代码与试验数据。原始文件留在原位置。</p><button className="vt-primary" onClick={() => controller.patch({ dialog: { kind: 'model' } })}>新建型号</button></section> : <>
        {model.description && <p className="vt-description">{model.description}</p>}<div className="vt-overview"><section className="vt-card"><h2>资料概况</h2><dl><div><dt>文件</dt><dd>{sources.filter(s => s.type === 'file').length}</dd></div><div><dt>目录</dt><dd>{sources.filter(s => s.type === 'directory').length}</dd></div><div><dt>可访问</dt><dd>{accessible}</dd></div><div><dt>不可访问</dt><dd className={accessible < sources.length ? 'vt-warning-text' : ''}>{sources.length - accessible}</dd></div></dl></section><section className="vt-card"><h2>检索状态</h2><div className="vt-capabilities"><span><i/>文件名搜索</span><span><i/>正文读取</span><span className="vt-muted">自动全文索引 <small>尚未实现</small></span><span className="vt-muted">文件监听 <small>尚未实现</small></span></div></section></div>
        <section className="vt-resources"><header className="vt-section-title"><div><h2>工程资源</h2><p>登记已有资料的引用，统一查找与访问</p></div><button onClick={() => void controller.refresh()}>↻ 刷新资料</button></header>{CATEGORIES.map(category => { const entries = sources.filter(source => (CATEGORIES.includes(source.category) ? source.category : '工程资料') === category); return <section className="vt-resource-group" key={category}><header><h3>{category}<span>{entries.length}</span></h3><button aria-label={`添加${category}`} onClick={() => add('file', category)}>＋ 添加</button></header>{entries.length ? entries.map(source => <article className="vt-source" key={source.id}><span className="vt-source-icon"><Glyph kind={source.type}/></span><div className="vt-source-detail"><div><strong>{source.displayName || source.absolutePath.split(/[\\/]/).at(-1)}</strong><span className={'vt-status ' + (source.exists ? '' : 'warning')}>{source.exists ? '可访问' : '不可访问'}</span><small>{source.type === 'directory' ? '目录' : '文件'}</small></div><code title={source.absolutePath}>{source.absolutePath}</code>{source.tags.length > 0 && <small>{source.tags.join(' / ')}</small>}</div><div className="vt-source-actions"><button aria-label={`打开 ${source.displayName || source.absolutePath}`} disabled={state.busy || !source.exists} onClick={() => void controller.perform('source_open', { sourceId: source.id }, '系统已接收打开请求。')}>打开</button><button aria-label={`定位 ${source.displayName || source.absolutePath}`} disabled={state.busy || !source.exists} onClick={() => void controller.perform('source_locate', { sourceId: source.id }, '系统已接收定位请求。')}>定位</button><button aria-label={`修改 ${source.displayName || source.absolutePath}`} onClick={() => controller.patch({ dialog: { kind: 'source', modelId: model.id, type: source.type, source } })}>修改</button><button className="vt-danger" aria-label={`取消登记 ${source.displayName || source.absolutePath}`} onClick={() => controller.patch({ dialog: { kind: 'remove-source', source } })}>取消登记</button></div></article>) : <p className="vt-group-empty">尚未登记{category}，可添加文件或目录。</p>}</section>; })}</section>
        <section className="vt-search"><header className="vt-section-title"><div><h2>文件名检索</h2><p>按需搜索已登记目录中的实际文件</p></div></header><form onSubmit={event => { event.preventDefault(); void controller.search(query); }}><input aria-label="搜索资料文件名" placeholder="文件名、相对路径或标签" value={query} onChange={event => setQuery(event.target.value)}/><button className="vt-primary" type="submit">搜索文件</button></form>{state.searchStatus && <p role="status">{state.searchStatus}</p>}{state.results.map(resource => <article className="vt-search-result" key={resource.resourceId}><div><strong>{resource.filename}</strong><code>{resource.absolutePath}</code><small>{new Date(resource.modifiedAt).toLocaleString()} · {resource.size.toLocaleString()} B</small></div><button onClick={() => void controller.read(resource)}>读取正文</button><button onClick={() => void controller.perform('resource_open', { resourceId: resource.resourceId }, '')}>打开</button><button onClick={() => void controller.perform('resource_locate', { resourceId: resource.resourceId, revealInExplorer: true }, '')}>定位</button></article>)}{state.preview && <pre className="vt-preview" aria-label="资料正文">{state.preview}</pre>}</section>
      </>}</main>
      <aside className="vt-agent" aria-label="型号 Agent"><header><div><strong>DSH Agent</strong><small>{model ? `${model.name} · 独立会话` : '选择型号后连接'}</small></div><button aria-label="收起 Agent" onClick={() => setAgentExpanded(false)}>×</button></header><p className="vt-agent-context">{model ? `关联型号：${model.code || model.name}` : '每个型号保留独立的会话历史'}</p>{agentError ? <div className="vt-agent-empty"><p role="alert">{agentError}</p><button onClick={() => setSessionRetry(value => ({ modelId: model?.id ?? '', epoch: value.epoch + 1 }))}>新建关联会话</button></div> : reference ? <props.SessionProvider session={reference}>{props.renderSlot('vtsuite.agent', {})}</props.SessionProvider> : <div className="vt-agent-empty">{model ? '正在连接原生会话…' : '请先选择或创建型号'}</div>}{reference && <footer><span title={reference.sessionId}>会话 {reference.sessionId.replace(/^session-/, '').slice(0, 8)}</span><button onClick={() => ctx.uiWorkspace.openSession(reference.sessionId)}>在 DSH 中打开</button><button onClick={() => setSessionRetry(value => ({ modelId: model?.id ?? '', epoch: value.epoch + 1 }))}>新会话</button><button onClick={() => ctx.conversation.input.requestDraftInitialization(reference.binding, { prompt: `当前型号：${model?.name}；modelId=${model?.id}。请将后续综合库操作限定到该型号。`, whenDraftExists: 'append' })}>插入型号上下文</button></footer>}</aside>
      {state.dialog && <Editor dialog={state.dialog} state={state} controller={controller} pickDirectory={() => ctx.uiWorkspace.pickDirectory()}/>}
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
  let disposeSidebar: (() => void) | undefined;
  const sync = () => {
    if (ctx.layout.panelInfo.getSnapshot().activePanelId === PANEL) {
      disposeSidebar ??= ctx.slots.register({ name: 'sidebar', priority: -100 }, ModelSidebar);
      ctx.layout.closeRightbar();
      void controller.refresh();
    } else { disposeSidebar?.(); disposeSidebar = undefined; }
  };
  ctx.effect(() => { const off = ctx.layout.panelInfo.subscribe(sync); sync(); const timer = setInterval(() => { if (ctx.layout.panelInfo.getSnapshot().activePanelId === PANEL && !controller.getSnapshot().busy) void controller.refresh(); }, 3000); return () => { off(); clearInterval(timer); disposeSidebar?.(); }; });
}

function Editor({ dialog, state, controller, pickDirectory }: { dialog: NonNullable<Dialog>; state: ViewState; controller: LibraryController; pickDirectory(): Promise<string | null> }) {
  const [error, setError] = useState('');
  const [name, setName] = useState(dialog.kind === 'model' ? dialog.model?.name ?? '' : ''), [code, setCode] = useState(dialog.kind === 'model' ? dialog.model?.code ?? '' : ''), [description, setDescription] = useState(dialog.kind === 'model' ? dialog.model?.description ?? '' : '');
  const [path, setPath] = useState(dialog.kind === 'source' ? dialog.source?.absolutePath ?? '' : ''), [displayName, setDisplayName] = useState(dialog.kind === 'source' ? dialog.source?.displayName ?? '' : ''), [category, setCategory] = useState(dialog.kind === 'source' ? dialog.source?.category || dialog.category || '工程资料' : '工程资料'), [tags, setTags] = useState(dialog.kind === 'source' ? dialog.source?.tags.join(', ') ?? '' : ''), [type, setType] = useState<'file' | 'directory'>(dialog.kind === 'source' ? dialog.type : 'file');
  const title = dialog.kind === 'model' ? dialog.model ? '编辑型号' : '新建型号' : dialog.kind === 'source' ? dialog.source ? '修改资料登记' : type === 'directory' ? '添加目录' : '添加文件' : dialog.kind === 'remove-model' ? '取消型号登记' : '取消资料登记';
  const close = () => !state.busy && controller.patch({ dialog: null });
  async function submit(event: React.FormEvent) {
    event.preventDefault(); setError('');
    if (dialog.kind === 'model') {
      if (!name.trim()) return setError('请输入型号名称。');
      await controller.perform(dialog.model ? 'model_update' : 'model_create', { ...(dialog.model ? { modelId: dialog.model.id } : {}), name, code, description }, '型号已保存。', true);
    } else if (dialog.kind === 'source') {
      if (!path.trim()) return setError('请输入 Windows Host 上的真实绝对路径。');
      await controller.perform(dialog.source ? 'source_update' : 'source_register', { ...(dialog.source ? { sourceId: dialog.source.id } : { modelId: dialog.modelId }), path, displayName, category, tags: tags.split(/[,，]/).map(t => t.trim()).filter(Boolean) }, '资料已登记，原始文件保持不变。', true);
    } else if (dialog.kind === 'remove-model') await controller.perform('model_remove', { modelId: dialog.model.id }, '型号与资料引用已取消登记，原始文件及会话仍保留。', true);
    else await controller.perform('source_unregister', { sourceId: dialog.source.id }, '已取消登记，原始文件仍在原位置。', true);
  }
  return <div className="vt-modal-backdrop" onKeyDown={event => { if (event.key === 'Escape') close(); }}><section className="vt-dialog" role="dialog" aria-modal="true" aria-labelledby="vt-dialog-title"><header><h2 id="vt-dialog-title">{title}</h2><button aria-label="关闭编辑窗口" onClick={close}>×</button></header><form onSubmit={event => void submit(event)}>{dialog.kind === 'model' ? <><label>型号名称<input autoFocus aria-label="型号名称" value={name} onChange={event => setName(event.target.value)} maxLength={256}/></label><label>型号编码<input aria-label="型号编码" value={code} onChange={event => setCode(event.target.value)} maxLength={128}/></label><label>型号说明<textarea aria-label="型号说明" value={description} onChange={event => setDescription(event.target.value)} maxLength={2048}/></label></> : dialog.kind === 'source' ? <><label>资料类型<select aria-label="资料类型" value={type} onChange={event => setType(event.target.value as 'file' | 'directory')}><option value="file">文件</option><option value="directory">目录</option></select></label><label>Windows 本地路径<div className="vt-path-input"><input autoFocus aria-label="Windows 本地路径" value={path} onChange={event => setPath(event.target.value)} placeholder={type === 'directory' ? '例如 D:\资料\技术文档' : '例如 D:\资料\设计说明.docx'}/>{type === 'directory' && <button type="button" onClick={() => { void pickDirectory().then(value => { if (value) setPath(value); }).catch(reason => setError(message(reason))); }}>选择目录…</button>}</div></label><p className="vt-form-help">只登记引用，不复制、移动或修改原始资料。Host 会校验路径并识别实际文件类型。</p><label>显示名称<input aria-label="资料显示名称" value={displayName} onChange={event => setDisplayName(event.target.value)}/></label><label>资料分类<select aria-label="资料分类" value={category} onChange={event => setCategory(event.target.value)}>{!CATEGORIES.includes(category) && <option>{category}</option>}{CATEGORIES.map(c => <option key={c}>{c}</option>)}</select></label><label>标签<input aria-label="资料标签" value={tags} onChange={event => setTags(event.target.value)} placeholder="使用逗号分隔"/></label></> : <p>确认取消“{dialog.kind === 'remove-model' ? dialog.model.name : dialog.source.displayName || dialog.source.absolutePath}”的登记？{dialog.kind === 'remove-model' ? '此型号的资料引用将一并移除。' : ''}<strong>原始文件和目录不会删除。</strong></p>}{(error || state.error) && <p className="vt-form-error" role="alert">{error || state.error}</p>}<footer>{dialog.kind === 'model' && dialog.model && <button className="vt-danger vt-left" type="button" onClick={() => controller.patch({ dialog: { kind: 'remove-model', model: dialog.model! } })}>取消型号登记</button>}<button type="button" onClick={close} disabled={state.busy}>取消</button><button className={dialog.kind.startsWith('remove') ? 'vt-danger-solid' : 'vt-primary'} type="submit" disabled={state.busy}>{state.busy ? '正在保存…' : dialog.kind.startsWith('remove') ? '确认取消登记' : '保存'}</button></footer></form></section></div>;
}
