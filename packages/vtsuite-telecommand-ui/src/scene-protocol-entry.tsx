import { useSearchHighlight } from '../../vtsuite-library-ui/src/search-highlight.js';
import React, { useState, useSyncExternalStore } from 'react';
import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';
import type { TelecommandController } from './controller.js';
import type { DynamicsSceneKind } from './dynamics-frames.js';
import { Frame } from './modal-frame.js';

const kinds = [['dynamics', '动力学'], ['obd', '模拟源']] as const;
type Props = { controller: TelecommandController; model: string };

function openScene({controller,model}: Props, kind: DynamicsSceneKind) {
  controller.scenes.choose(model,kind);
  controller.patch({page:'scenes', mode:'protocol', protocolTab:'generate', modal:null, error:''},model);
}

export function SceneProtocols(props: Props & { current:boolean; query:string }) {
  const {controller,model,current,query}=props;
  const workspace=controller.scenes;
  const selected=useSyncExternalStore(workspace.subscribe,()=>workspace.get(model));
  const dynamics=useSyncExternalStore(workspace.subscribe,()=>workspace.get(model,'dynamics'));
  const obd=useSyncExternalStore(workspace.subscribe,()=>workspace.get(model,'obd'));
  const highlight = useSearchHighlight(query);
  const match=createSearchMatcher(query);
  const drafts={dynamics,obd};
  const shown=kinds.filter(([kind,label])=>match([label,label+'场景模板','场景协议模板','XLSX',kind==='obd'?'GNSS':'神州动力学',drafts[kind].baseName]));
  if (!shown.length) return null;
  return <section className="vs-protocols" aria-label="场景协议模板">
    <header>{highlight('场景模板')}<button type="button" disabled={!!controller.getSnapshot().busy}
      onClick={()=>controller.patch({modal:{kind:'scene-protocol'},error:''})}>导入 XLSX…</button></header>
    {shown.map(([kind,label])=>{
      const draft=drafts[kind];
      return <button key={kind} type="button" aria-pressed={current && selected.kind===kind}
        disabled={!!draft.busy || !!controller.getSnapshot().busy}
        onClick={()=>openScene(props,kind)} title={draft.baseName||label+'场景协议模板'}>
        <span>{highlight(label)}{draft.dirty?' *':''}</span><small>{highlight(draft.baseName||'XLSX')}</small>
      </button>;
    })}
  </section>;
}

export function SceneProtocolImport(props: Props) {
  const {controller,model}=props;
  const workspace=controller.scenes;
  const [kind,setKind]=useState(workspace.get(model).kind);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const draft=useSyncExternalStore(workspace.subscribe,()=>workspace.get(model,kind));
  const close=()=>{if(!busy) controller.patch({modal:null},model);};
  async function load() {
    if (busy || draft.busy) return;
    if (draft.dirty && !window.confirm('导入成功后将替换该场景协议的未保存修改，继续吗？')) return;
    setBusy(true);setError('');
    try {
      const imported=await workspace.run(model,'base',{},kind);
      if (imported) openScene(props,kind);
      else setError(workspace.get(model,kind).error);
    } finally {setBusy(false);}
  }
  return <Frame title="导入场景协议（XLSX）" controller={controller} onClose={close}
    footer={<><button disabled={busy} onClick={close}>取消</button>
      <button className="vtc-primary" disabled={busy||!!draft.busy} onClick={()=>void load()}>{busy?'正在导入…':'选择 XLSX…'}</button></>}>
    <label>协议类型 <select autoFocus disabled={busy} value={kind}
      onChange={e=>{setKind(e.target.value as DynamicsSceneKind);setError('');}}>
      {kinds.map(([value,label])=><option key={value} value={value}>{label}</option>)}
    </select></label>
    {draft.baseName && <p>当前底表 · {draft.baseName}</p>}
    {error && <p role="alert" className="vtc-form-error">{error}</p>}
  </Frame>;
}
