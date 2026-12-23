import { useSearchHighlight } from '../../vtsuite-library-ui/src/search-highlight.js';
import React, { useState, useSyncExternalStore } from 'react';
import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';
import type { TelecommandController } from './controller.js';
import type { DynamicsSceneKind } from './dynamics-frames.js';
import { FolderIcon } from './catalog-view.js';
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
  const getSelected = () => workspace.get(model);
  const getDynamics = () => workspace.get(model, 'dynamics');
  const getObd = () => workspace.get(model, 'obd');
  const selected = useSyncExternalStore(workspace.subscribe, getSelected, getSelected);
  const dynamics = useSyncExternalStore(workspace.subscribe, getDynamics, getDynamics);
  const obd = useSyncExternalStore(workspace.subscribe, getObd, getObd);
  const [expanded, setExpanded] = useState(current || !!query.trim());
  const highlight = useSearchHighlight(query);
  const match=createSearchMatcher(query);
  const drafts={dynamics,obd};
  const shown=kinds.filter(([kind,label])=>match([label,label+'场景模板','场景协议模板','XLSX',kind==='obd'?'GNSS':'神州动力学',drafts[kind].baseName]));
  if (!shown.length) return null;
  const busy = !!controller.getSnapshot().busy;
  return <section className="vtc-category-node vs-protocols" aria-label="场景模板" data-matched={!!query.trim()}
    onContextMenu={event => {event.preventDefault(); event.stopPropagation();}}>
    <div className="vs-template-heading">
      <button type="button" className="vtc-category" aria-expanded={expanded} title="场景模板"
        onClick={() => setExpanded(!expanded)}
        onKeyDown={e => {
          if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
          e.preventDefault();
          e.stopPropagation();
          setExpanded(e.key === 'ArrowRight');
        }}>
        <span className="vtc-tree-chevron" aria-hidden="true">{expanded ? '▾' : '▸'}</span>
        <span className="vtc-tree-folder-icon">{FolderIcon}</span>
        <span className="vtc-category-name">{highlight('场景模板')}{!expanded && shown.some(([kind]) => drafts[kind].dirty) && ' *'}</span>
      </button>
      <button type="button" className="vs-template-import" title="导入场景协议（XLSX）" aria-label="导入场景协议（XLSX）"
        aria-haspopup="dialog" disabled={busy}
        onClick={() => controller.patch({modal:{kind:'scene-protocol'},error:''},model)}>导入…</button>
    </div>
    {expanded && <div role="group" aria-label="场景模板">
      {shown.map(([kind,label]) => {
        const draft = drafts[kind];
        return <button key={kind} type="button" className="vtc-structure-row" aria-pressed={current && selected.kind === kind}
          disabled={!!draft.busy || busy} onClick={() => openScene(props,kind)} title={draft.baseName || label+'场景协议模板'}>
          <span className="vtc-command-name">{highlight(label)}{draft.dirty && ' *'}</span>
          {draft.baseName && <small>{highlight(draft.baseName)}</small>}
        </button>;
      })}
    </div>}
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
