import React, { useEffect, useState } from 'react';
import type { UiResult, UiResource, UiSource } from './remote.js';

export interface ImportProtocolFile { resourceId: string; sourceId: string; relativePath: string; name: string; path: string }
export interface ImportProtocolTarget extends ImportProtocolFile {}
type Request = (operation: string, args: Record<string, unknown>) => Promise<UiResult>;

export function BinImportSourceDialog({ sources, onSelect, onClose }: { sources: UiSource[]; onSelect(source: UiSource): void; onClose(): void }) {
  const candidates = sources.filter(source => source.exists && source.resourceKind === 'command_library' && !source.tags.includes('Runtime 产物') && (source.type === 'directory' || /\.bin$/i.test(source.absolutePath)));
  const [selectedId, setSelectedId] = useState('');
  const selected = candidates.find(source => source.id === selectedId);
  return <div className="vt-modal-backdrop"><section className="vt-dialog" role="dialog" aria-modal="true" aria-labelledby="vt-bin-source-title"><header><h2 id="vt-bin-source-title">导入 BIN</h2><button aria-label="关闭 BIN 来源选择" onClick={onClose}>×</button></header><form onSubmit={event => { event.preventDefault(); if (selected) onSelect(selected); }}><label>已登记的 BIN 文件或目录<select aria-label="BIN 导入来源" value={selectedId} onChange={event => setSelectedId(event.target.value)}><option value="">选择来源</option>{candidates.map(source => <option key={source.id} value={source.id}>{source.displayName || source.absolutePath}</option>)}</select></label>{selected && <code className="vt-import-source-path">{selected.absolutePath}</code>}{!candidates.length && <p>暂无指令库来源，请在型号库为 BIN 文件或目录设置“指令库”用途。</p>}<footer><button type="button" onClick={onClose}>取消</button><button className="vt-primary" disabled={!selected} type="submit">查看导入目标</button></footer></form></section></div>;
}

export function ProtocolImportDialog({ modelId, sourceFiles, targets, initialSourceResourceId, request, onClose, onComplete }: { modelId: string; sourceFiles: ImportProtocolFile[]; targets: ImportProtocolTarget[]; initialSourceResourceId?: string; request: Request; onClose(): void; onComplete(message: string): void }) {
  const [sourceResourceId, setSourceResourceId] = useState(initialSourceResourceId ?? ''), [targetResourceId, setTargetResourceId] = useState('');
  const [plan, setPlan] = useState<UiResult | null>(null), [decisions, setDecisions] = useState<Record<string, string>>({}), [busy, setBusy] = useState(false), [error, setError] = useState('');
  useEffect(() => { setPlan(null); setDecisions({}); }, [sourceResourceId, targetResourceId]);
  const run = async (action: 'preview' | 'apply') => {
    if (!sourceResourceId || !targetResourceId) return setError('请选择来源 XML/JSON 与目标 JSON 协议库。');
    setBusy(true); setError('');
    try {
      const result = await request(action === 'preview' ? 'protocol_import_preview' : 'protocol_import_apply', action === 'preview' ? { modelId, sourceResourceId, targetResourceId } : { modelId, sourceResourceId, targetResourceId, expectedSourceVersion: plan?.sourceVersion, expectedTargetVersion: plan?.targetVersion, decisions });
      if (action === 'preview') {
        if (result.status !== 'OK') throw new Error(result.message ?? result.status);
        setPlan(result);
      } else if (result.status === 'OK') onComplete(`已合并 ${Array.isArray(result.imported) ? result.imported.length : 0} 条指令；跳过 ${Array.isArray(result.skipped) ? result.skipped.length : 0} 条。`);
      else if (result.status === 'NO_CHANGES') throw new Error(result.message ?? '导入计划没有新内容。');
      else throw new Error(result.message ?? result.status);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };
  const conflicts = (plan?.conflicts as { sourceCommandId: string; sourceName: string; targetCommandId: string; targetName: string }[] | undefined) ?? [];
  const source = sourceFiles.find(file => file.resourceId === sourceResourceId), target = targets.find(file => file.resourceId === targetResourceId);
  const availableTargets = targets.filter(file => file.resourceId !== sourceResourceId);
  return <div className="vt-modal-backdrop" onKeyDown={event => { if (event.key === 'Escape' && !busy) onClose(); }}><section className="vt-dialog" role="dialog" aria-modal="true" aria-labelledby="vt-protocol-import-title"><header><h2 id="vt-protocol-import-title">合并导入遥控协议</h2><button aria-label="关闭导入窗口" disabled={busy} onClick={onClose}>×</button></header><form onSubmit={event => { event.preventDefault(); void run(plan ? 'apply' : 'preview'); }}><label>登记的 XML / JSON 来源<select aria-label="登记的协议来源" value={sourceResourceId} onChange={event => setSourceResourceId(event.target.value)}><option value="">选择来源文件</option>{sourceFiles.map(file => <option key={file.resourceId} value={file.resourceId}>{file.name} · {file.path}</option>)}</select></label><label>目标协议库（JSON）<select aria-label="目标协议库" value={targetResourceId} onChange={event => setTargetResourceId(event.target.value)}><option value="">明确选择目标协议库</option>{availableTargets.map(file => <option key={file.resourceId} value={file.resourceId}>{file.name} · {file.path}</option>)}</select></label>{availableTargets.length === 0 && <p className="vt-form-error">来源文件本身不能作为目标，请先登记另一份 JSON 协议库。</p>}{plan && <><p className="vt-form-help">来源：{String(plan.sourceName)}（{Number(plan.sourceCount)} 条）　目标：{String(plan.targetName)}（{Number(plan.targetCount)} 条）</p>{Array.isArray(plan.warnings) && plan.warnings.length > 0 && <div className="vt-form-error" role="status">XML 转换提示：{plan.warnings.join('；')}</div>}{conflicts.length > 0 ? <><strong>{conflicts.length} 条重复指令，需要逐条选择</strong><div className="vt-import-conflicts">{conflicts.map(conflict => <label key={conflict.sourceCommandId}><span>{conflict.sourceName} · {conflict.sourceCommandId} → {conflict.targetName}</span><select aria-label={`重复指令 ${conflict.sourceCommandId}`} value={decisions[conflict.sourceCommandId] ?? 'skip'} onChange={event => setDecisions(old => ({ ...old, [conflict.sourceCommandId]: event.target.value }))}><option value="skip">跳过，保留目标</option><option value="copy">作为副本导入</option></select></label>)}</div></> : <p>没有重复指令 ID；来源指令将加入已选协议库。</p>}</>}{error && <p className="vt-form-error" role="alert">{error}</p>}<footer><button type="button" disabled={busy} onClick={onClose}>取消</button><button className="vt-primary" disabled={busy || !sourceResourceId || !targetResourceId || availableTargets.length === 0} type="submit">{busy ? '正在处理…' : plan ? '确认合并' : '检查导入计划'}</button></footer></form></section></div>;
}

export function BinImportDialog({ modelId, resourceId, name, request, onClose, onComplete }: { modelId: string; resourceId: string; name: string; request: Request; onClose(): void; onComplete(message: string): void }) {
  const [plan, setPlan] = useState<UiResult | null>(null), [decisions, setDecisions] = useState<Record<string, string>>({}), [checked, setChecked] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
  useEffect(() => { let cancelled = false; void request('bin_import_preview', { modelId, resourceId }).then(result => { if (cancelled) return; if (result.status !== 'IMPORT_REVIEW_REQUIRED') setError(result.message ?? result.status); else setPlan(result); }).catch(reason => { if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason)); }); return () => { cancelled = true; }; }, [modelId, resourceId, request]);
  const entries = (plan?.entries as Record<string, unknown>[] | undefined) ?? [];
  const confirm = async () => {
    if (!plan || !checked) return;
    setBusy(true); setError('');
    try {
      const result = await request('bin_import_apply', { modelId, resourceId, expectedVersion: plan.sourceVersion, decisions });
      if (result.status !== 'OK') throw new Error(result.message ?? result.status);
      onComplete(`已复制导入 ${Array.isArray(result.files) ? result.files.length : 0} 个 BIN；来源文件保留。`);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };
  return <div className="vt-modal-backdrop" onKeyDown={event => { if (event.key === 'Escape' && !busy) onClose(); }}><section className="vt-dialog vt-import-dialog" role="dialog" aria-modal="true" aria-labelledby="vt-bin-import-title"><header><h2 id="vt-bin-import-title">复制导入 BIN</h2><button aria-label="关闭 BIN 导入窗口" disabled={busy} onClick={onClose}>×</button></header><form onSubmit={event => { event.preventDefault(); void confirm(); }}><p>来源：{name}</p>{plan && <><label>实际复制目标目录<code>{String(plan.destinationRoot)}</code></label><div className="vt-plan-scroll"><table className="vt-form-table"><thead><tr><th>名称</th><th>目标相对路径</th><th>目标</th><th>大小</th><th>冲突处理</th></tr></thead><tbody>{entries.map(entry => <tr key={String(entry.sourceKey)}><td>{String(entry.name)}</td><td>{String(entry.relativePath)}</td><td>{String(entry.targetType)}</td><td>{String(entry.size)}</td><td>{entry.conflict ? <select aria-label={`冲突 ${String(entry.name)}`} value={decisions[String(entry.sourceKey)] ?? 'skip'} onChange={event => setDecisions(old => ({ ...old, [String(entry.sourceKey)]: event.target.value }))}><option value="skip">跳过，不覆盖</option><option value="copy">生成新副本</option></select> : '新文件'}</td></tr>)}</tbody></table></div><p>复制会在 Runtime 管理的独立目录创建新文件。原始 BIN 或容器文件不会修改。</p><label className="vt-checkbox"><input type="checkbox" checked={checked} onChange={event => setChecked(event.target.checked)}/>我已核对实际目标目录和冲突处理</label></>}{error && <p className="vt-form-error" role="alert">{error}</p>}<footer><button type="button" disabled={busy} onClick={onClose}>取消</button><button className="vt-primary" disabled={busy || !plan || !checked} type="submit">{busy ? '正在复制…' : '确认复制导入'}</button></footer></form></section></div>;
}
