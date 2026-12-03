import React, { useEffect, useRef, useState } from 'react';
import { HistoryPlot, captureHistoryPlotPng, type HistoricalPlotSeries, type HistoryPlotType } from './history-plot.js';
import { nsToLocalInput, type HistoryController, type HistoryQueryTab, type HistoryRow, type Json } from './controller.js';
import { defaultPlotSettings, exportVtmPlotTemplate, importVtmPlotTemplate } from '../../vtsuite-telemetry-ui/src/plot-model.js';

export const layouts = ['1×1', '2×1', '2×2', '3×2'] as const;
export interface HistoryFigure {
  layout: typeof layouts[number];
  panels: { type: HistoryPlotType; ids: string[] }[];
}
type Range = { fromNs: string; toNs: string };

export function resizeFigure(config: HistoryFigure, layout: HistoryFigure['layout'], ids: string[]): HistoryFigure {
  const [rows, columns] = layout.split('×').map(Number) as [number, number];
  return { layout, panels: Array.from({ length: rows * columns }, (_, index) =>
    config.panels[index] ?? { type: 'time', ids: ids.length ? [ids[index % ids.length]!] : [] }) };
}

function download(data: Blob, name: string) {
  const url = URL.createObjectURL(data), link = document.createElement('a');
  link.href = url; link.download = name; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function captureHistoryFigures() {
  const charts = Array.from(document.querySelectorAll<SVGSVGElement>('.vh-figure-grid .vh-plot-svg'));
  return Promise.all(charts.filter(chart => chart.clientWidth > 0).map(async chart => {
    const bytes = await captureHistoryPlotPng(chart);
    let value = '';
    for (let i = 0; i < bytes.length; i += 8192) value += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(value);
  }));
}

function Value({ cell, mode }: { cell?: Json; mode: string }) {
  const raw = cell?.rawHex || cell?.raw_hex || cell?.raw;
  if (mode === 'raw') return raw ?? '';
  const decoded = cell?.display ?? cell?.engineering;
  return mode === 'both' ? [raw, decoded].filter(value => value != null && value !== '').join(' / ') : decoded ?? '';
}

export function HistoryFigures({ tab, controller, onSample }: {
  tab: HistoryQueryTab; controller: HistoryController; onSample(sample: Json): void;
}) {
  const ids = tab.columns.map(column => column.id);
  const config = tab.figure ?? { layout: '1×1', panels: [{ type: tab.plotType, ids }] };
  const [active, setActive] = useState(0);
  const [editing, setEditing] = useState(false);
  const [view, setView] = useState<{ index: number; range: Range }>();
  const [variable, setVariable] = useState('');
  const [threshold, setThreshold] = useState('');
  const [located, setLocated] = useState<Json>();
  const [message, setMessage] = useState('');
  const [locating, setLocating] = useState(false);
  const search = useRef<AbortController>();
  const grid = useRef<HTMLDivElement>(null);
  const templateInput = useRef<HTMLInputElement>(null);
  useEffect(() => () => search.current?.abort(), []);
  const range = { fromNs: tab.plotFromNs ?? tab.fromNs, toNs: tab.plotToNs ?? tab.toNs };
  const panel = config.panels[active] ?? config.panels[0]!;
  const exportImage = async (format: 'png' | 'jpg' | 'copy') => {
    const svg = grid.current?.querySelectorAll<SVGSVGElement>('.vh-figure-panel')[active]?.querySelector<SVGSVGElement>('svg.vh-plot-svg');
    if (!svg) {setMessage('当前子图没有可导出的图形。');return;}
    try {
      const mime = format === 'jpg' ? 'image/jpeg' : 'image/png';
      const bytes = await captureHistoryPlotPng(svg, 2, mime);
      const blob = new Blob([new Uint8Array(bytes)], {type:mime});
      if (format === 'copy') {await navigator.clipboard.write([new ClipboardItem({'image/png':blob})]);setMessage('已复制当前子图及图例。');}
      else download(blob, `历史绘图-子图${active+1}.${format}`);
    } catch (error) {setMessage(error instanceof Error ? error.message : String(error));}
  };
  const importTemplate = async (file?: File) => {
    if (!file) return;
    try {
      const definitions = tab.columns.map(column => ({id:column.id, aliases:[column.telemetryId ?? column.id]}));
      const imported = importVtmPlotTemplate(JSON.parse(await file.text()), definitions);
      const layout = `${imported.layout.rows}×${imported.layout.columns}` as HistoryFigure['layout'];
      if (!layouts.includes(layout) || imported.panels.length > imported.layout.rows * imported.layout.columns)
        throw new Error('此模板布局超出历史工作区提供的子图布局。');
      const figure = resizeFigure({layout,panels:imported.panels.map(item=>({
        type:item.settings.type, ids:item.settings.references.map(reference=>reference.telemetryId),
      }))},layout,ids);
      controller.updateTab(tab.queryId, {figure});setActive(0);setLocated(undefined);setMessage('已应用模板中保存的子图类型和变量绑定。');
    } catch (error) {setMessage(error instanceof Error ? error.message : String(error));}
  };
  const exportTemplate = () => {
    const [rows,columns] = config.layout.split('×').map(Number) as [number,number];
    const panels=config.panels.map((value,index)=>({
      id:'panel-'+(index+1),
      settings:defaultPlotSettings(value.type, value.ids.map(id=>({sourceId:'',packetId:'',telemetryId:id}))),
    }));
    const template=exportVtmPlotTemplate('历史绘图',panels,{rows,columns});
    download(new Blob([JSON.stringify(template,null,2)],{type:'application/json'}),'历史绘图.vtplot');
  };
  const changeRange = (fromNs: string, toNs: string) => controller.updateTab(tab.queryId, { plotFromNs: fromNs, plotToNs: toNs });
  const changePanel = (update: Partial<HistoryFigure['panels'][number]>) => {
    controller.updateTab(tab.queryId, { figure: { ...config, panels: config.panels.map((value, index) => index === active ? { ...value, ...update } : value) } });
  };
  const locate = async (direction: 'next' | 'previous') => {
    const variableId = panel.ids.includes(variable) ? variable : panel.ids[0];
    if (!variableId) return;
    search.current?.abort();
    const request = new AbortController();
    search.current = request;
    setMessage('');
    setLocating(true);
    try {
      const anchor = located?.id === variableId ? located.after.time_ns : direction === 'next' ? range.fromNs : range.toNs;
      const result = await controller.request('query.change', { queryId: tab.queryId, variableId, direction,
        anchorNs: String(anchor), ...(threshold.trim() ? { threshold: threshold.trim() } : {}),
        ...(located?.id === variableId ? { anchorSample: located.after } : {}),
        valueMode: tab.valueMode === 'raw' ? 'raw' : 'decoded' }, request.signal);
      if (request.signal.aborted) return;
      if (!result.change) { setMessage('该方向没有符合条件的变化。'); return; }
      setLocated({ id: variableId, ...result.change });
      const time = BigInt(result.change.after.time_ns), min = BigInt(tab.fromNs), max = BigInt(tab.toNs);
      const width = BigInt(range.toNs) - BigInt(range.fromNs);
      const start = time - width / 2n < min ? min : time - width / 2n;
      const end = start + width > max ? max : start + width;
      changeRange((end - width < min ? min : end - width).toString(), end.toString());
    } catch (error) {
      if (!request.signal.aborted) setMessage(error instanceof Error ? error.message : String(error));
    } finally { if (search.current === request) setLocating(false); }
  };
  return <section className="vh-result-body vh-figures">
    <div className="vh-result-toolbar">
      <label>布局<select aria-label="历史绘图布局" value={config.layout} onChange={event => {
        setActive(0); setLocated(undefined);
        controller.updateTab(tab.queryId, { figure: resizeFigure(config, event.target.value as HistoryFigure['layout'], ids) });
      }}>{layouts.map(layout => <option key={layout}>{layout}</option>)}</select></label>
      <button className="vh-btn" onClick={() => setEditing(current => !current)} aria-expanded={editing}>曲线设置…</button>
      <button className="vh-btn" onClick={() => {setLocated(undefined);changeRange(tab.fromNs, tab.toNs);}}>适应全图</button>
      <button className="vh-btn" disabled={!panel.ids.length || !['time','step'].includes(panel.type)} onClick={() => setView({ index: active, range })}>当前视窗数据…</button>
      <button className="vh-btn" onClick={() => controller.setTabView(tab.queryId, 'table')}>数据表</button>
      <details className="vh-figure-more"><summary>更多</summary><div>
        <button className="vh-btn" onClick={() => templateInput.current?.click()}>打开 VTM 绘图模板…</button>
        <button className="vh-btn" onClick={exportTemplate}>保存绘图模板…</button>
        <button className="vh-btn" onClick={() => void exportImage('copy')}>复制子图</button>
        <button className="vh-btn" onClick={() => void exportImage('png')}>导出 PNG</button>
        <button className="vh-btn" onClick={() => void exportImage('jpg')}>导出 JPG</button>
      </div></details>
      <input ref={templateInput} hidden type="file" accept=".vtplot,.json" onChange={event=>{void importTemplate(event.target.files?.[0]);event.target.value='';}}/>
    </div>
    {editing && <div className="vh-figure-options">
      <label>子图 {active + 1}<select aria-label="子图类型" value={panel.type} onChange={event => changePanel({ type: event.target.value as HistoryPlotType })}>
        <option value="time">时间曲线</option><option value="step">状态阶梯图</option>
        <option value="xy" disabled={panel.ids.length < 2}>XY</option><option value="xyz" disabled={panel.ids.length < 3}>XYZ</option>
      </select></label>
      {tab.columns.map(column => <label key={column.id}><input type="checkbox" checked={panel.ids.includes(column.id)}
        onChange={event => {
          const next = event.target.checked ? [...panel.ids, column.id] : panel.ids.filter(id => id !== column.id);
          changePanel({ ids: next, ...((panel.type === 'xy' && next.length < 2) || (panel.type === 'xyz' && next.length < 3) ? { type: 'time' } : {}) });
        }}/>{column.name}</label>)}
    </div>}
    {['time', 'step'].includes(panel.type) && panel.ids.length > 0 && <div className="vh-result-toolbar">
      <select aria-label="变化定位曲线" value={panel.ids.includes(variable) ? variable : panel.ids[0]} onChange={event => {setVariable(event.target.value);setLocated(undefined);}}>
        {panel.ids.map(id => <option key={id} value={id}>{tab.columns.find(column => column.id === id)?.name ?? id}</option>)}
      </select>
      <label>最小变化幅度<input type="number" aria-label="最小变化幅度" min="0" step="any" placeholder="任意变化" value={threshold} onChange={event => {setThreshold(event.target.value);setLocated(undefined);}}/></label>
      <button className="vh-btn" onClick={() => void locate('previous')}>← 上一处变化</button>
      <button className="vh-btn" onClick={() => void locate('next')}>下一处变化 →</button>
      {locating && <button className="vh-btn" onClick={() => {search.current?.abort();setLocating(false);}}>取消查找</button>}
      {located && <button className="vh-btn" title={located.after.time_ns} onClick={() => onSample(located)}>
        {nsToLocalInput(located.after.time_ns).replace('T',' ')} · <Value cell={located.before} mode={tab.valueMode}/> → <Value cell={located.after} mode={tab.valueMode}/>
      </button>}
    </div>}
    {message && <p className="vh-info" role="status">{message}</p>}
    <div ref={grid} className="vh-figure-grid" style={{ gridTemplateColumns: `repeat(${config.layout.endsWith('2') ? 2 : 1}, minmax(0, 1fr))` }}>
      {config.panels.map((value, index) => <div key={index} className={'vh-figure-panel' + (active === index ? ' active' : '')}>
        <button className="vh-figure-seat vh-btn" aria-pressed={active === index} onClick={() => {setActive(index);setLocated(undefined);}}>子图 {index + 1}</button>
        <FigurePanel panel={value} range={range} tab={tab} controller={controller} changeRange={changeRange} onSample={onSample}/>
      </div>)}
    </div>
    {view && <ViewportTable key={view.index} view={view} range={range} config={config} tab={tab} controller={controller} close={() => setView(undefined)}/>}
  </section>;
}

function FigurePanel({ panel, range, tab, controller, changeRange, onSample }: {
  panel: HistoryFigure['panels'][number]; range: Range; tab: HistoryQueryTab; controller: HistoryController;
  changeRange(fromNs: string, toNs: string): void; onSample(value: Json): void;
}) {
  const element = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(700);
  const [series, setSeries] = useState<HistoricalPlotSeries[]>();
  const [error, setError] = useState('');
  const idKey = JSON.stringify(panel.ids);
  const time = panel.type === 'time' || panel.type === 'step';
  const fromNs = time ? range.fromNs : tab.fromNs, toNs = time ? range.toNs : tab.toNs;
  useEffect(() => {
    if (!element.current) return;
    const observer = new ResizeObserver(entries => setWidth(Math.max(240, Math.round(entries[0]!.contentRect.width))));
    observer.observe(element.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!panel.ids.length) return;
    const request = new AbortController();
    const timer = setTimeout(() => {
      setError('');
      void controller.request('query.plot', { queryId: tab.queryId, variableIds: panel.ids, fromNs, toNs,
        plotType: panel.type, pixelWidth: width, valueMode: tab.valueMode === 'raw' ? 'raw' : 'decoded' }, request.signal)
        .then(result => { if (!request.signal.aborted) setSeries(result.series ?? []); })
        .catch(error => { if (!request.signal.aborted) setError(error.message); });
    }, 120);
    return () => { clearTimeout(timer); request.abort(); };
  }, [controller, tab.queryId, idKey, panel.type, fromNs, toNs, width, tab.valueMode]);
  return <div ref={element}>
    {error && <p role="alert" className="vh-error">{error}</p>}
    {!panel.ids.length ? <p className="vh-muted">在曲线设置中选择变量。</p> : series ? <HistoryPlot
      data={{ series, fromNs, toNs }} mode={panel.type} valueMode={tab.valueMode === 'raw' ? 'raw' : 'engineering'}
      width={width} height={280} showControls={false} fullFromNs={tab.fromNs} fullToNs={tab.toNs}
      onWindowChange={time ? changeRange : undefined}
      onInspect={(point, variableId) => void controller.inspectSample(tab.queryId, variableId, point.receiveNs)
        .then(value => { if (value) onSample(value); }).catch(error => setError(error.message))}/> : <p className="vh-muted">读取绘图样本…</p>}
  </div>;
}

function ViewportTable({ view, range, config, tab, controller, close }: {
  view: { index: number; range: Range }; range: Range; config: HistoryFigure; tab: HistoryQueryTab; controller: HistoryController; close(): void;
}) {
  const [windowRange, setWindowRange] = useState(view.range);
  const [index, setIndex] = useState(view.index);
  const [mode, setMode] = useState(tab.valueMode);
  const [limit, setLimit] = useState(100);
  const [page, setPage] = useState(0);
  const [cursors, setCursors] = useState<string[]>(['0']);
  const [rows, setRows] = useState<HistoryRow[]>([]);
  const [next, setNext] = useState<string>();
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const panel = config.panels[index]!;
  const columns = tab.columns.filter(column => panel.ids.includes(column.id));
  const params = { queryId: tab.queryId, ...windowRange, variableIds: panel.ids };
  const resetPage = () => {setPage(0);setCursors(['0']);};
  useEffect(() => {
    const request = new AbortController();
    setBusy(true); setStatus('读取当前视窗的原始观测…'); setRows([]); setNext(undefined);
    void controller.request('query.page', { ...params, sampling: 'raw', limit, afterCursor: cursors[page] }, request.signal)
      .then(result => { if (!request.signal.aborted) {
        setRows(result.rows ?? []); setNext(result.hasMore && result.nextCursor != null ? String(result.nextCursor) : undefined);
        setStatus((result.rows?.length ?? 0) + ' 行'); setBusy(false);
      } }).catch(error => { if (!request.signal.aborted) {setStatus(error.message);setBusy(false);} });
    return () => request.abort();
  }, [controller, tab.queryId, windowRange.fromNs, windowRange.toNs, index, limit, page]);
  const exportRows = async (format: 'csv' | 'xlsx') => {
    setStatus('正在导出当前视窗的全部原始观测…');
    try {
      const result = await controller.request('query.export', { ...params, format, valueMode: mode });
      setStatus('已保存至 ' + result.path);
    } catch (error) { setStatus(error instanceof Error ? error.message : String(error)); }
  };
  return <div className="vh-modal-backdrop" onKeyDown={event => {if (event.key === 'Escape') close();}}>
    <section className="vh-dialog wide vh-viewport-dialog" role="dialog" aria-modal="true" aria-label="当前视窗数据">
      <header><strong>当前视窗数据</strong><button className="vh-btn" aria-label="关闭当前视窗数据" onClick={close}>×</button></header>
      <div className="vh-result-toolbar">
        <label>子图<select value={index} onChange={event => {setIndex(Number(event.target.value));resetPage();}}>
          {config.panels.map((value, i) => <option key={i} value={i} disabled={!value.ids.length || !['time','step'].includes(value.type)}>子图 {i+1}</option>)}
        </select></label>
        <label>显示<select value={mode} onChange={event => setMode(event.target.value as typeof mode)}><option value="engineering">解码值</option><option value="raw">源码</option><option value="both">两者</option></select></label>
        <button className="vh-btn" onClick={() => {setWindowRange(range);resetPage();}}>更新为当前视窗</button>
        <button className="vh-btn" onClick={() => void navigator.clipboard.writeText([
          ['接收时间（ns）', ...columns.map(c => c.name)].join('\t'),
          ...rows.map(row => [row.timeNs, ...columns.map(c => {
            const cell = row.values[c.id];
            return mode === 'raw' ? cell?.raw ?? '' : mode === 'both' ? [cell?.raw,cell?.engineering].filter(Boolean).join(' / ') : cell?.engineering ?? '';
          })].join('\t')),
        ].join('\n')).then(() => setStatus('已复制本页及表头。')).catch(() => setStatus('系统剪贴板不可用。'))}>复制本页</button>
        <button className="vh-btn" onClick={() => void exportRows('csv')}>导出 CSV</button><button className="vh-btn" onClick={() => void exportRows('xlsx')}>导出 XLSX</button>
      </div>
      <div className="vh-table-wrap"><table className="vh-table"><thead><tr><th>接收时间</th><th>来源</th>{columns.map(c => <th key={c.id}>{c.name}</th>)}</tr></thead>
        <tbody>{rows.map((row,i) => <tr key={row.rowId ?? i}><td title={row.timeNs}>{row.timeNs}</td><td>{row.source}</td>
          {columns.map(c => <td key={c.id} onDoubleClick={() => {
            const cell = row.values[c.id];
            if (cell?.session && cell?.sequence) void controller.loadPacket(tab.queryId, { ...row, session: cell.session, sequence: cell.sequence });
          }}><Value cell={row.values[c.id]} mode={mode}/></td>)}</tr>)}</tbody></table></div>
      <footer><span role="status">{status}</span><span className="vh-flex"/><label>每页<select value={limit} onChange={event => {setLimit(Number(event.target.value));resetPage();}}>{[100,250,500,1000].map(size => <option key={size}>{size}</option>)}</select></label>
        <button className="vh-btn" disabled={!page || busy} onClick={() => setPage(value => value - 1)}>上一页</button><span>第 {page + 1} 页</span>
        <button className="vh-btn" disabled={!next || busy} onClick={() => {if (next) {setCursors([...cursors.slice(0,page+1),next]);setPage(page+1);}}}>下一页</button></footer>
    </section>
  </div>;
}
