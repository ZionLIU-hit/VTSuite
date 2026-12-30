import { BinLinks } from './bin-links.js';
import { binReferences } from './bin-diagnostics.js';
import { isJsonSpecFile, parseJsonSpecification, type JsonSpecPreview } from './json-import.js';
import { previewSequence, type SequencePreview } from './master-sequence.js';
import React, { useEffect, useRef, useState } from 'react';
import { Dialog, FeedbackList, SelectField, Status, TextField, uploadBytes } from './components.js';
import { StepEditor, type EditorResources, type ResourceChoice } from './step-editor.js';
import { preflightText, stepKinds, textOf, withSteps, type Call, type Json, type Preview, type Specification } from './model.js';

const nodeNames: Record<string,string> = {
  TC:'遥控指令', TeleCmdBus:'总线令', Power:'电源', DYNA:'动力学', CRDS:'参数表',
  SerialPort:'串口', TCP:'TCP', TPDU:'TPDU'
};

export function ImportDialog({ modelId, call, close, imported, spreadsheets, directories, resources, definitions, executing = false, importFiles=[] }: {
  modelId: string; call: Call; close(): void; imported(specification: Specification): void;
  spreadsheets: ResourceChoice[]; directories: ResourceChoice[]; resources: EditorResources; definitions: Json[]; executing?: boolean; importFiles?: string[];
}) {
  const [file, setFile] = useState<File>();
  const [resourceId, setResource] = useState('');
  const [name, setName] = useState('');
  const [sequence, setSequence] = useState<SequencePreview>();
  const [jsonSpec, setJsonSpec] = useState<JsonSpecPreview>();
  const [showBins,setShowBins]=useState(false);
  const binCount=React.useMemo(()=>new Set(binReferences(jsonSpec?.draft.steps).map(ref=>ref.id)).size,[jsonSpec]);
  const [progress, setProgress] = useState<number>();
  const [onlyIssues, setOnlyIssues] = useState(false);
  const pending = useRef<AbortController>();
  useEffect(() => () => pending.current?.abort(), []);
  const [sourceKind,setSourceKind]=useState<'file'|'copied'|'paste'>('file');
  const [copied,setCopied]=useState(importFiles[0] ?? '');
  const [pasted,setPasted]=useState('');
  const isSequence = sourceKind==='file' && /\.ts$/i.test(file?.name ?? '');
  const isJson = sourceKind!=='file' || isJsonSpecFile(file?.name ?? '');
  const hasSource=sourceKind==='file' ? !!(file || resourceId) : sourceKind==='paste' ? !!pasted.trim() : !!copied;
  const [sheet, setSheet] = useState('');
  const [preview, setPreview] = useState<Preview>();
  const [selectedId, setSelectedId] = useState('');
  const [needsCheck, setNeedsCheck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [saveAs, setSaveAs] = useState(false);
  const [directory, setDirectory] = useState(directories[0]?.id ?? '');
  const [relativePath, setPath] = useState('');
  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError(''); setNotice('');
    try { await action(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };
  const createPreview = () => void run(async () => {
    if (file && isSequence) {
      const request = pending.current = new AbortController();
      try {
        setProgress(0);
        const result = await previewSequence(file,modelId,name,resources.readCommand,setProgress,request.signal,resources.interfaces,resources.routeRules);
        request.signal.throwIfAborted();
        setSequence(result);
        setNotice(result.notice);
        setOnlyIssues(false);
      } catch (e) {
        if (!request.signal.aborted) throw e;
        setNotice('已取消转换。');
      } finally { setProgress(undefined); pending.current = undefined; }
      return;
    }
    if (isJson) {
      let text:string;
      let filename:string;
      if (sourceKind==='copied') {
        const {document}=await call<{document:Json}>('test.spec.readImport',{file:copied});
        text=JSON.stringify(document);
        filename=copied.split('/').pop()!;
      } else if (sourceKind==='paste') {
        text=pasted;
        filename='粘贴的细则.json';
      } else {
        if (!file) return;
        text=await file.text();
        filename=file.name;
      }
      const result = parseJsonSpecification(text, filename, modelId, name);
      setJsonSpec(result);
      setNotice(result.notice);
      return;
    }
    if (executing) throw new Error('主动执行正在运行，暂不支持导入 Excel，结束后可重试。');
    const source = file ? { fileName: file.name, bytesBase64: await uploadBytes(file) } : { resourceId };
    const result = await call<{ preview: Preview }>('test.import.preview', { ...source, ...(name.trim() ? { name: name.trim() } : {}), ...(sheet.trim() ? { sheet: sheet.trim() } : {}) });
    setPreview(result.preview); setSelectedId(''); setNeedsCheck(false);
    setPath((result.preview.specification.name || '测试细则').replace(/[<>:"/\\|?*]/g, '_') + '.xlsx');
  });
  const recheck = () => preview && void run(async () => {
    const result = await call<{ preview: Preview }>('test.import.recheck', { previewId: preview.preview_id, expectedRevision: preview.revision, specification: preview.specification });
    setPreview(result.preview); setNeedsCheck(false);
  });
  const apply = () => preview && void run(async () => {
    const result = await call<{ specification: Specification }>('test.import.apply', { previewId: preview.preview_id, expectedRevision: preview.revision });
    imported(result.specification);
  });
  const exportConverted = () => preview && void run(async () => {
    await call('test.import.exportConverted', { previewId: preview.preview_id, expectedRevision: preview.revision, saveTo: { sourceId: directory, relativePath: relativePath.trim() } });
    setSaveAs(false); setNotice('已导出转换后的 Excel。');
  });
  const saveSequence = () => sequence && void run(async()=>{
    const result = await call<{specification:Specification}>('test.spec.saveDraft',{
      specificationId:sequence.draft.specification_id, specification:sequence.draft,
    });
    imported(result.specification);
  });
  const saveJsonSpec = () => jsonSpec && void run(async () => {
    const result = await call<{ specification: Specification }>('test.spec.saveDraft', {
      specificationId: jsonSpec.draft.specification_id, specification: jsonSpec.draft,
    });
    imported(result.specification);
  });
  const selected = preview?.specification.steps.find(step => step.step_id === selectedId);
  const rows = preview?.rows ?? [];
  const blocked = rows.some(row => row.status?.toUpperCase() === 'ERROR');
  return <Dialog wide={!!(jsonSpec || sequence || preview)} title={jsonSpec ? "原生 JSON 细则预览" : sequence ? "主控序列预览" : preview ? "Excel 导入预览" : "导入细则"} close={() => { if (!busy) close(); }} actions={<>
    <button disabled={busy && progress == null} onClick={()=>pending.current ? pending.current.abort() : close()}>取消</button>
    <span className="vt-test-spacer"/>
    {jsonSpec ? <>
      <button disabled={busy} onClick={() => { setJsonSpec(undefined); setFile(undefined); setError(''); setNotice(''); }}>重新选择</button>
      <button className="vt-test-primary" disabled={busy} onClick={saveJsonSpec}>创建草稿</button>
    </> : sequence ? <>
      <button disabled={busy} onClick={()=>{ setSequence(undefined); setFile(undefined); setError(''); setNotice(''); }}>更换文件</button>
      <button className="vt-test-primary" disabled={busy} onClick={saveSequence}>创建草稿</button>
    </> : preview ? <>
      <button disabled={busy} onClick={() => { setPreview(undefined); setFile(undefined); setResource(''); setSelectedId(''); setNeedsCheck(false); setSaveAs(false); setNotice(''); setError(''); }}>更换文件</button>
      {directories.length > 0 && <button disabled={busy || needsCheck} onClick={() => setSaveAs(value => !value)} aria-expanded={saveAs}>导出 7 列 Excel…</button>}
      <button disabled={busy} onClick={recheck}>重新校验</button>
      <button className="vt-test-primary" disabled={busy || needsCheck || blocked || !preview.specification.steps.length} onClick={apply}>创建草稿</button>
    </> : <button className="vt-test-primary" disabled={busy || !hasSource || (executing && !isSequence && !isJson)} onClick={createPreview}>{busy ? progress != null ? progress===100 ? '匹配工作集…' : '读取序列 '+progress+'%' : '正在转换…' : '生成预览'}</button>}
  </>}>
    {error && <p className="vt-test-inline-alert" role="alert">{error}</p>}
    {executing && !jsonSpec && !sequence && !preview && !isSequence && !isJson &&
      <p className="vt-test-inline-alert" role="status">主动执行正在运行，暂不支持导入 Excel（结束后可用）。仍可直接导入原生 JSON 细则（.vtspec.json / .json）或主控序列（.ts）。</p>}
    {notice && <p role="status">{notice}</p>}
    {jsonSpec ? <>
      <div className="vt-test-toolbar"><strong>{jsonSpec.draft.name}</strong><span>原生 JSON</span><span>{jsonSpec.rows.length} 步</span>
        <span>版本 {jsonSpec.draft.version}</span>
        {!!binCount&&<button type="button" disabled={busy} onClick={()=>setShowBins(true)}>关联 BIN（{binCount}）</button>}
        {showBins&&<BinLinks spec={jsonSpec.draft} resources={resources} call={call} close={()=>setShowBins(false)}
          apply={draft=>{setJsonSpec({...jsonSpec,draft});setShowBins(false);setNotice(jsonSpec.notice+' 已更新所选 BIN，请核对发送接口和封装。');}}/>}
      </div>
      <div className="vt-test-preview-layout vt-test-master"><div className="vt-test-table-scroll">
        <table className="vt-test-table"><thead><tr><th>序号</th><th>步骤名称</th><th>步型</th><th>触发</th><th>摘要</th></tr></thead>
          <tbody>{jsonSpec.rows.map(row => <tr key={row.sequence}>
            <td>{row.sequence}</td><td>{row.name}</td><td>{stepKinds[row.kind]}</td><td>{row.trigger}</td><td>{row.note || '—'}</td>
          </tr>)}</tbody>
        </table>
      </div></div>
    </> : sequence ? <>
      <div className="vt-test-toolbar"><strong>{sequence.draft.name}</strong><span>{sequence.rows.length} 步</span>
        <span>只读引用 {sequence.rows.filter(r=>r.code).length}</span>
        <label className="vt-test-check"><input type="checkbox" checked={onlyIssues} onChange={e=>setOnlyIssues(e.target.checked)}/>
          只看待配置 {sequence.rows.filter(r=>r.enabled && !r.code).length}</label>
      </div>
      <p className="vt-test-sequence-note">仅匹配当前工作集。主控指令为只读引用，送审前请核对时序并绑定可执行指令。</p>
      {onlyIssues && !sequence.rows.some(r=>r.enabled && !r.code) && <p role="status">没有待配置的步骤。</p>}
      <div className="vt-test-preview-layout vt-test-master"><div className="vt-test-table-scroll">
        <table className="vt-test-table"><thead><tr><th>原序号</th><th>名称</th><th>节点</th><th>触发</th><th>原编号 / 状态</th></tr></thead>
          <tbody>{sequence.rows.map((r,i)=>onlyIssues && (r.code || !r.enabled) ? null :
            <tr key={i}><td>{r.index}</td><td>{r.name}</td><td title={r.type}>{nodeNames[r.type] ?? r.type}</td><td>{r.timing}</td>
              <td className={r.issue && r.enabled ? 'vt-test-warning-label' : ''}>{r.code || r.issue}{r.candidates && <small>{r.candidates}</small>}</td></tr>)}</tbody>
        </table>
      </div></div>
    </> : !preview ? <div className="vt-test-import-form">
      <div className="vt-test-toolbar" role="group" aria-label="导入来源">
        <button type="button" disabled={busy} aria-pressed={sourceKind==='file'} onClick={()=>{setSourceKind('file');setError('')}}>本地文件</button>
        {importFiles.length>0 && <button type="button" disabled={busy} aria-pressed={sourceKind==='copied'} onClick={()=>{setSourceKind('copied');setError('')}}>目录中的文件（{importFiles.length}）</button>}
        <button type="button" disabled={busy} aria-pressed={sourceKind==='paste'} onClick={()=>{setSourceKind('paste');setError('')}}>粘贴 JSON</button>
      </div>
      {sourceKind==='file' && <p>支持 .vtspec.json、.review.json、主控序列（.ts）和 Excel 工作簿。</p>}
      {sourceKind==='copied' && <p>选择“测试细则”目录中的文件。导入时自动分配新标识，原文件保持不变。</p>}
      <fieldset disabled={busy} className="vt-test-form-grid">
        {sourceKind==='paste' && <label className="vt-test-field vt-test-full"><span>细则 JSON</span>
          <textarea aria-label="细则 JSON" rows={9} value={pasted} spellCheck={false} placeholder="粘贴完整的细则 JSON 内容" onChange={e=>setPasted(e.target.value)}/></label>}
        {sourceKind==='copied' && <SelectField label="目录中的文件" options={importFiles.map(path=>[path,path])} value={copied} onChange={setCopied}/>}
        <div className="vt-test-full vt-test-form-grid" hidden={sourceKind!=='file'}>
          {spreadsheets.length > 0 && !executing && <SelectField label="型号库中的工作簿" value={resourceId}
            options={ [['', '从电脑选择文件'], ...spreadsheets.map(item => [item.id, item.label] as [string, string])] }
            onChange={value => { setResource(value); setFile(undefined); }}/>}
          {!resourceId && <label className="vt-test-field"><span>选择文件</span><input aria-label="选择文件" type="file" accept=".xls,.xlsx,.ts,.json" onChange={event => {
            const picked = event.target.files?.[0];
            if (picked && !/\.ts$/i.test(picked.name) && !isJsonSpecFile(picked.name) && picked.size > 16 * 1024 * 1024) { setFile(undefined); event.target.value = ''; setError('此工作簿超过 16 MB，请先登记到型号库，再从型号库选择。'); }
            else if (picked && isJsonSpecFile(picked.name) && picked.size > 32 * 1024 * 1024) { setFile(undefined); event.target.value = ''; setError('JSON 细则文件超过 32 MB。'); }
            else { setFile(picked); setError(''); }
          }}/></label>}
        </div>
        {!isSequence && !isJson && (resourceId || file) && <TextField label="工作表（可选）" placeholder="留空使用首张工作表" value={sheet} onChange={setSheet}/>}
        <TextField label="草稿名称（可选）" value={name} onChange={setName}/>
      </fieldset>
    </div> : <>
      <div className="vt-test-toolbar"><strong>{preview.specification.name}</strong><span>{preview.format}</span>
        <span>{rows.length} 行</span><span>{rows.filter(row => row.status?.toUpperCase() === 'WARNING').length} 行待核对</span>
        {needsCheck && <span className="vt-test-warning-label" role="status">修改后请重新校验</span>}
      </div>
      {saveAs && <fieldset className="vt-test-form-grid vt-test-export-form" disabled={busy}>
        <SelectField label="输出目录" value={directory} options={directories.map(item => [item.id, item.label])} onChange={setDirectory}/>
        <TextField label="相对路径" value={relativePath} onChange={setPath}/>
        <button disabled={needsCheck || !directory || !relativePath.trim()} onClick={exportConverted}>保存 Excel</button>
      </fieldset>}
      <fieldset disabled={busy} className="vt-test-preview-layout">
        <div className="vt-test-table-scroll"><table className="vt-test-table"><thead><tr><th>行号</th><th>原内容</th><th>转换结果</th><th>状态</th><th>诊断</th></tr></thead>
          <tbody>{rows.map((row, index) => {
            const stepId = row.step?.step_id;
            const step = preview.specification.steps.find(item => item.step_id === stepId);
            return <tr key={row.row_number + ':' + index} data-selected={!!step && selectedId === step.step_id}>
              <td>{row.row_number}</td><td>{textOf(row.original) || '—'}</td>
              <td>{step ? <button className="vt-test-cell-action" onClick={() => setSelectedId(step.step_id)}>{stepKinds[step.step_kind]} / {step.step_name || '未命名步骤'}</button> : '—'}</td>
              <td><Status value={row.status?.toUpperCase()}/></td>
              <td>{row.diagnostics?.length ? <FeedbackList items={row.diagnostics.map(item => preflightText(item, preview.specification.steps))} tone={row.status === 'ERROR' ? 'bad' : 'warn'}/> : '—'}</td>
            </tr>;
          })}</tbody></table></div>
        {selected && <StepEditor key={selected.step_id} step={selected} resources={resources} definitions={definitions}
          close={() => setSelectedId('')} update={step => {
            setNeedsCheck(true);
            setPreview({ ...preview, specification: withSteps(preview.specification, preview.specification.steps.map(item => item.step_id === step.step_id ? step : item)) });
          }}/>}
      </fieldset>
    </>}
  </Dialog>;
}
