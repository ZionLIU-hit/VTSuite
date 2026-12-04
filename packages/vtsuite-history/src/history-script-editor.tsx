import React, { useEffect, useState } from 'react';
import type { HistoryController, Json } from './controller.js';

export function HistoryScriptEditor({controller,queryId,initialSpec,source,apply,close}: {
  controller: HistoryController; queryId: string; initialSpec: Json; source?: string;
  apply(script: string, spec: Json): void; close(): void;
}) {
  const [text,setText] = useState(source ?? '');
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(!source);
  useEffect(()=>{
    if (source) return;
    const abort = new AbortController();
    void controller.request('query.plotScript',{queryId,compiledSpec:initialSpec},abort.signal)
      .then(result=>{if(!abort.signal.aborted)setText(String(result.script));})
      .catch(reason=>{if(!abort.signal.aborted)setError(reason instanceof Error?reason.message:String(reason));})
      .finally(()=>{if(!abort.signal.aborted)setBusy(false);});
    return ()=>abort.abort();
  },[controller,queryId,initialSpec,source]);
  const submit=async()=>{
    setBusy(true);setError('');
    try {
      const result=await controller.request('query.plotScript',{queryId,script:text});
      apply(text,result.compiledSpec);
      close();
    } catch(reason) {
      setError(reason instanceof Error?reason.message:String(reason));
    } finally {setBusy(false);}
  };
  return <div className="vh-modal-backdrop"><section className="vh-dialog" role="dialog" aria-modal="true" aria-label="脚本绘图">
    <header><strong>脚本绘图</strong><button className="vh-btn small" aria-label="关闭脚本编辑器" onClick={close}>×</button></header>
    <div className="vh-dialog-body"><label>绘图脚本<textarea aria-label="绘图脚本" value={text} spellCheck={false}
      style={{display:'block',width:'100%',minHeight:'38vh',fontFamily:'Consolas,monospace'}}
      disabled={busy} onChange={event=>setText(event.target.value)}/></label>
      {error && <p role="alert" className="vh-error">{error}</p>}
    </div>
    <footer><button className="vh-btn" onClick={close}>取消</button>
      <button className="vh-btn primary" disabled={busy||!text.trim()} onClick={()=>void submit()}>应用绘图脚本</button></footer>
  </section></div>;
}
