import React, { useEffect, useState } from 'react';
import type { EventExportDestination, EventRequest } from './types.js';
import styles from './styles.css';

export function EventExportDialog({ modelId, modelCode, category = 'all', request, onPickDirectory, onClose, onComplete }: { modelId: string; modelCode?: string; category?: string; request: EventRequest; onPickDirectory?(): Promise<string | null>; onClose(): void; onComplete(path: string): void }) {
  const [options, setOptions] = useState<EventExportDestination[]>([]), [destination, setDestination] = useState<EventExportDestination | null>(null);
  const [fileName, setFileName] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const defaultFileName = () => {
    const d = new Date(), stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}_${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;
    const code = (modelCode || modelId).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim();
    return `${code}_事件记录_${stamp}.jsonl`;
  };
  useEffect(() => {
    const stop = new AbortController();
    void request('export.options', { modelId }, stop.signal).then(result => {
      if (stop.signal.aborted) return;
      if (result.status !== 'OK') throw new Error(result.message ?? result.status);
      const listed = (result.destinations ?? []) as unknown as EventExportDestination[];
      if (!listed.length) throw new Error('当前型号没有有效的“试验数据”目录。请先在型号库登记数据目录。');
      const preferred = result.default as EventExportDestination | null | undefined;
      const rows = listed.map(row => ({ ...row, relativePath: row.sourceId === preferred?.sourceId ? preferred.relativePath ?? '' : '' }));
      const initial = preferred ? rows.find(row => row.sourceId === preferred.sourceId) : undefined;
      setOptions(rows); setDestination(initial ?? (rows.length === 1 ? rows[0] : null)); setFileName(defaultFileName());
    }).catch(reason => { if (!stop.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason)); });
    return () => stop.abort();
  }, [modelId]);
  const chooseDirectory = async () => {
    try {
      const directory = await onPickDirectory?.(); if (!directory) return;
      const result = await request('export.resolve', { modelId, directory });
      if (result.status !== 'OK' || !result.destination) throw new Error(result.message ?? result.status);
      const id = result.destination as unknown as Pick<EventExportDestination, 'sourceId' | 'relativePath'>;
      const existing = options.find(row => row.sourceId === id.sourceId);
      if (!existing) throw new Error('当前数据来源已变化，请重新打开导出窗口。');
      const row: EventExportDestination = { sourceId: id.sourceId, relativePath: id.relativePath, path: existing.path, displayName: existing.displayName };
      setOptions(old => old.some(item => item.sourceId === row.sourceId && item.relativePath === row.relativePath) ? old : [...old, row]); setDestination(row); setError('');
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };
  const submit = async () => {
    if (!destination || !fileName.trim()) return;
    setBusy(true); setError('');
    try {
      const result = await request('export', { modelId, category, fileName: fileName.trim(), destination: { sourceId: destination.sourceId, relativePath: destination.relativePath } });
      if (result.status !== 'OK') throw new Error(result.message ?? result.status);
      onComplete(String(result.path)); onClose();
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };
  return <><style>{styles}</style><div className="vte-export-backdrop" role="presentation" onKeyDown={event => { if (event.key === 'Escape' && !busy) onClose(); }} onMouseDown={event => { if (event.target === event.currentTarget && !busy) onClose(); }}><section className="vte-export-dialog" role="dialog" aria-modal="true" aria-labelledby="vte-export-title"><header><h2 id="vte-export-title">导出事件记录</h2><button aria-label="关闭导出窗口" disabled={busy} onClick={onClose}>×</button></header><p>完整事件和历史报文字节将导出到当前型号已登记的数据目录。</p><label>目标目录<select aria-label="目标目录" value={destination ? `${destination.sourceId}\n${destination.relativePath ?? ''}` : ''} onChange={event => { const [sourceId, ...parts] = event.target.value.split('\n'); const selected = options.find(row => row.sourceId === sourceId); if (selected) setDestination({ ...selected, relativePath: parts.join('\n') }); }}><option value="">选择已登记的数据目录</option>{options.map((row, index) => <option key={`${row.sourceId}-${row.relativePath}-${index}`} value={`${row.sourceId}\n${row.relativePath ?? ''}`}>{row.path}{row.relativePath ? `\${row.relativePath}` : ''}</option>)}</select></label>{onPickDirectory && <button disabled={busy} onClick={() => void chooseDirectory()}>选择目录…</button>}<label>文件名<input aria-label="事件文件名" value={fileName} onChange={event => setFileName(event.target.value)}/></label>{error && <p role="alert">{error}</p>}<footer><button disabled={busy} onClick={onClose}>取消</button><button disabled={!destination || !fileName.trim() || busy} onClick={() => void submit()}>{busy ? '正在导出…' : '确认导出'}</button></footer></section></div></>;
}
