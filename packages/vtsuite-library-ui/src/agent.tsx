import React, { useEffect, useRef, useState } from 'react';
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
}
/** One shared session container; Conversation, history and drafts belong to DSH. */
export function NativeAgentPane({ controller, model, sessions, Provider, renderConversation, openSession, onClose, onConfigureModel }: NativeAgentPaneProps) {
  const [reference, setReference] = useState<SessionReference>(), [error, setError] = useState('');
  const [request, setRequest] = useState<{ epoch: number; modelId?: string; createNew?: boolean; sessionId?: string }>({ epoch: 0 });
  const consumed = useRef(new Set<number>()), [history, setHistory] = useState<{ sessionId: string; legacy: boolean }[]>([]);
  useEffect(() => {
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
  const switchSession = (sessionId?: string) => { controller.patch({ notice: '原会话和文字草稿已保留，可在会话列表中恢复。' }); setRequest(value => ({ epoch: value.epoch + 1, modelId: model?.id, ...(sessionId ? { sessionId } : { createNew: true }) })); };
  return <aside className="vt-agent" aria-label="型号 Agent"><header><div><strong>{model?.name ?? '型号'} · DSH Agent</strong><small>{history.find(item => item.sessionId === reference?.sessionId)?.legacy ? '旧会话 · 原工作目录保留' : model?.workspaceId ? '型号工作区会话' : '旧会话保留，可设置主文件夹'}</small></div><button aria-label="收起 Agent" onClick={onClose}>×</button></header>
    <div className="vt-agent-toolbar"><button disabled={!reference} onClick={() => reference && openSession(reference.sessionId)}>在 DSH 中打开</button><button disabled={!model?.workspaceId || (!reference && !error)} onClick={() => switchSession()}>新会话</button><select disabled={!reference} aria-label="型号会话历史" value={reference?.sessionId ?? ''} onChange={event => switchSession(event.target.value)}><option value="" disabled>选择会话</option>{history.map((item, index) => <option key={item.sessionId} value={item.sessionId}>{item.legacy ? '旧会话' : `会话 ${index + 1}`} · {item.sessionId.replace(/^session-/, '').slice(0, 8)}</option>)}</select></div>
    {error ? <div className="vt-agent-empty"><p role="alert">{error}</p>{model && !model.rootPath && <button onClick={onConfigureModel}>设置主文件夹</button>}</div> : reference ? <Provider session={reference}>{renderConversation()}</Provider> : <div className="vt-agent-empty">{model ? '正在连接原生会话…' : '请先选择或创建型号'}</div>}
  </aside>;
}
