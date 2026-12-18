import React, { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import type { SessionProviderComponent } from '@deepseek-ai/dsh-client-ui-slots';
import type {} from '@deepseek-ai/dsh-client-ui-layout/client';
import type { ISessions, SessionReference } from '@deepseek-ai/dsh-api-session-controller/client';
import type { LibraryController } from './client.js';
import type { UiModel } from './remote.js';
export interface NativeAgentPaneProps {
  controller: LibraryController; model?: UiModel; sessions: ISessions;
  Provider: SessionProviderComponent;
  renderConversation(): React.ReactNode;
  openSession(sessionId: string): void;
  onClose(): void;
  onConfigureModel(): void;
  attachContext?(sessionId: string): () => void;
}
/** One shared session container; Conversation, history and drafts belong to DSH. */
export function NativeAgentPane({ controller, model, sessions, Provider, renderConversation, openSession, onClose, onConfigureModel, attachContext }: NativeAgentPaneProps) {
  const catalog = useSyncExternalStore(sessions.list.subscribe, sessions.list.getSnapshot);
  const [reference, setReference] = useState<SessionReference>(), [error, setError] = useState('');
  const [context, setContext] = useState<{ model?: { name: string; rootPath?: string | null }; sources?: { sourceId: string; name: string; category: string; path: string; exists: boolean }[]; error?: string }>();
  const [contextOpen, setContextOpen] = useState(false);
  const contextId = useId();
  const [request, setRequest] = useState<{ epoch: number; modelId?: string; createNew?: boolean; sessionId?: string }>({ epoch: 0 });
  const consumed = useRef(new Set<number>()), [history, setHistory] = useState<{ sessionId: string; legacy: boolean }[]>([]);
  useEffect(() => {
    setHistory([]);
    if (!model) { setReference(undefined); return; }
    let cancelled = false, retained: SessionReference | undefined; setReference(undefined); setError('');
    (async () => {
      const explicit = request.modelId === model.id && !consumed.current.has(request.epoch); if (explicit) consumed.current.add(request.epoch);
      const result = await controller.call('agent_session', { modelId: model.id, createNew: explicit && !!request.createNew, ...(explicit && request.sessionId ? { sessionId: request.sessionId } : {}) });
      if (cancelled || !result.sessionId) return;
      const acquired = sessions.retain(result.sessionId as never, { source: 'vtsuiteLibraryAgent' }); retained = acquired; await acquired.ready;
      if (cancelled) { acquired.release(); return; } setReference(acquired);
      const resultHistory = await controller.call('agent_sessions', { modelId: model.id }); if (!cancelled) setHistory(resultHistory.sessions ?? []);
    })().catch(e => { if (!cancelled) setError(e instanceof Error ? e.message : String(e)); });
    return () => { cancelled = true; retained?.release(); };
  }, [model?.id, model?.workspaceId, request.epoch]);
  useEffect(() => {
    if (!model || !reference) { setContext(undefined); return; }
    let cancelled = false;
    let detach: (() => void) | undefined;
    void controller.call('agent_context', { modelId: model.id, sessionId: reference.sessionId }).then(result => {
      if (!cancelled && result.linked === true) detach = attachContext?.(reference.sessionId);
      if (!cancelled) setContext(result.linked === true ? { model: result.contextModel as { name: string; rootPath?: string | null }, sources: result.contextSources as unknown as { sourceId: string; name: string; category: string; path: string; exists: boolean }[] } : { error: result.message ?? '当前会话未关联此型号。' });
    }).catch(reason => { if (!cancelled) setContext({ error: reason instanceof Error ? reason.message : String(reason) }); });
    return () => { cancelled = true; detach?.(); };
  }, [controller, model?.id, reference?.sessionId, attachContext]);
  const switchSession = (sessionId?: string) => { controller.patch({ notice: '原会话和文字草稿已保留，可在会话列表中恢复。' }); setRequest(value => ({ epoch: value.epoch + 1, modelId: model?.id, ...(sessionId ? { sessionId } : { createNew: true }) })); };
  return <aside className="vt-agent" aria-label="型号 Agent"><header><div><strong title={model?.name}>{model?.name ?? '型号'} · DSH Agent</strong><small>{history.find(item => item.sessionId === reference?.sessionId)?.legacy ? '旧会话 · 原工作目录保留' : model?.workspaceId ? '型号工作区会话' : '旧会话保留，可设置主文件夹'}</small></div><button aria-label="收起 Agent" onClick={onClose}>×</button></header>
    <div className="vt-agent-toolbar"><button disabled={!reference} onClick={() => reference && openSession(reference.sessionId)}>在 DSH 中打开</button><button disabled={!model?.workspaceId || (!reference && !error)} onClick={() => switchSession()}>新会话</button><select disabled={!reference} aria-label="型号会话历史" value={reference?.sessionId ?? ''} onChange={event => switchSession(event.target.value)}><option value="" disabled>选择会话</option>{history.filter(item => item.sessionId === reference?.sessionId || (catalog.byId[item.sessionId as keyof typeof catalog.byId] && !catalog.byId[item.sessionId as keyof typeof catalog.byId].blank)).map(item => <option key={item.sessionId} value={item.sessionId}>{catalog.byId[item.sessionId as keyof typeof catalog.byId]?.title?.trim() || (catalog.byId[item.sessionId as keyof typeof catalog.byId]?.blank ? '新会话' : '未命名会话')}</option>)}</select></div>
    {model && <section className="vt-agent-context">
      <button type="button" className="vt-agent-context-toggle" aria-expanded={contextOpen}
        aria-controls={contextId} onClick={() => setContextOpen(open => !open)}>
        <span title={model.name}>关联型号：{model.name}</span><span>查看上下文</span>
      </button>
      <div id={contextId} className="vt-agent-context-scroll" role="region" aria-label="型号上下文"
        tabIndex={0} hidden={!contextOpen}>
        {context?.error ? <p role="alert">{context.error}</p> : context?.model ? <>
          <code>{context.model.rootPath || '尚未设置主目录'}</code>
          <small>{context.sources?.length ?? 0} 项已登记资料来源</small>
          {context.sources?.map(source => <div key={source.sourceId} className={'vt-agent-context-source' + (source.exists ? '' : ' is-missing')}>
            <span>{source.name} · {source.category}</span>
            <code>{source.path}</code>
          </div>)}
        </> : <p>正在读取当前 DSH 会话的型号关联…</p>}
      </div>
    </section>}
    {error ? <div className="vt-agent-empty"><p role="alert">{error}</p>{model && !model.rootPath && <button onClick={onConfigureModel}>设置主文件夹</button>}</div> : reference ? <Provider session={reference}>{renderConversation()}</Provider> : <div className="vt-agent-empty">{model ? '正在连接原生会话…' : '请先选择或创建型号'}</div>}
  </aside>;
}
