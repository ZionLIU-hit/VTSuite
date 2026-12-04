import React, { useCallback, useEffect, useRef, useState } from 'react';
import { HistoryPlot, captureHistoryPlotPng, type HistoricalPlotPoint, type HistoricalPlotSeries, type HistoryPlotType, type HistoricalPlotAxes } from './history-plot.js';
import { decodeHistoryViewport } from './history-viewport.js';
import { FigureMenu, FigureTool } from './figure-tools.js';
import { HistoryScriptEditor } from './history-script-editor.js';
import { nsToLocalInput, type HistoryController, type HistoryQueryTab, type HistoryRow, type Json } from './controller.js';
import {
  defaultPlotSettings, exportVtmPlotTemplate, importVtmPlotTemplate, plotReferenceKey, restorePlotSettings,
  type PlotSettings,
} from '../../vtsuite-telemetry-ui/src/plot-model.js';
import type { Reference } from '../../vtsuite-telemetry-ui/src/controller.js';

export const layouts = ['1×1', '2×1', '2×2', '3×2'] as const;
export interface HistoryFigure {
  layout: `${number}×${number}`;
  scriptSource?: string;
  panels: ({ id?: string; type: HistoryPlotType; ids: string[]; settings?: PlotSettings;
    settingsOrigin?: 'template' | 'edited' | 'workspace'; seriesValueModes?: boolean; toleranceNs?: string } & HistoricalPlotAxes)[];
}
type Range = { fromNs: string; toNs: string };

export function resizeFigure(config: HistoryFigure, layout: HistoryFigure['layout'], ids: string[]): HistoryFigure {
  const [rows, columns] = layout.split('×').map(Number) as [number, number];
  return { layout, panels: Array.from({ length: rows * columns }, (_, index) =>
    config.panels[index] ?? { id: `panel-${index + 1}`, type: 'time', ids: ids.length ? [ids[index % ids.length]!] : [] }) };
}

function referenceForColumn(column: HistoryQueryTab['columns'][number]): Reference {
  return { sourceId: String(column.referenceSourceId ?? ''), packetId: String(column.packetId ?? ''),
    telemetryId: String(column.telemetryId ?? column.id) };
}

function columnForReference(reference: Reference, columns: HistoryQueryTab['columns']) {
  return columns.find(column => plotReferenceKey(referenceForColumn(column)) === plotReferenceKey(reference));
}

function panelReferenceIds(panel: HistoryFigure['panels'][number]) {
  if (panel.type === 'xy') {
    const xId = panel.xId ?? panel.ids[0] ?? '';
    return [xId, ...panel.ids.filter(id => id !== xId)];
  }
  if (panel.type === 'xyz') {
    return [panel.xId ?? panel.ids[0] ?? '', panel.yId ?? panel.ids[1] ?? '', panel.zId ?? panel.ids[2] ?? ''].filter(Boolean);
  }
  return panel.ids;
}

function settingsForPanel(panel: HistoryFigure['panels'][number], columns: HistoryQueryTab['columns']): PlotSettings {
  const references = [...new Map(panelReferenceIds(panel).flatMap(id => {
    const column = columns.find(item => item.id === id);
    if (!column) return [];
    const reference = referenceForColumn(column);
    return [[plotReferenceKey(reference), reference] as const];
  })).values()];
  const defaults = defaultPlotSettings(panel.type, references);
  const legacyColors = ['#0070c0', '#ed7d31', '#70ad47', '#a55eea', '#009999', '#c0504d'];
  defaults.series = defaults.series.map((series, index) => ({ ...series,
    color: legacyColors[index % legacyColors.length], lineWidth: 1.8,
  }));
  if (!panel.settings) return defaults;
  const saved = restorePlotSettings(panel.settings, panel.settings.references ?? references, panel.settings.type ?? panel.type);
  const byReference = new Map(saved.series.map(series => [plotReferenceKey(series.reference), series]));
  return { ...saved, type: panel.type, references,
    series: defaults.series.map(series => {
      const existing = byReference.get(plotReferenceKey(series.reference));
      return existing ? { ...existing, reference: { ...series.reference } } : series;
    }) };
}

export function historyFigureFromVtmTemplate(document: Json, columns: HistoryQueryTab['columns']): HistoryFigure {
  const definitions = columns.map(column => ({
    id: String(column.telemetryId ?? column.id), telemetryId: String(column.telemetryId ?? column.id),
    sourceId: String(column.referenceSourceId ?? ''), packetId: String(column.packetId ?? ''),
    name: column.name, unit: column.unit, aliases: [column.id, String(column.telemetryId ?? column.id)],
  }));
  const imported = importVtmPlotTemplate(document, definitions);
  const layout = `${imported.layout.rows}×${imported.layout.columns}` as HistoryFigure['layout'];
  const {rows,columns: gridColumns} = imported.layout;
  if (!Number.isInteger(rows) || !Number.isInteger(gridColumns) || rows < 1 || gridColumns < 1
      || rows * gridColumns > 36 || imported.panels.length > rows * gridColumns)
    throw new Error('VTM 绘图模板需要有效的行、列，且最多可容纳 36 个子图。');
  const templatePanels = (document.compiledSpec?.panels ?? []) as Json[];
  const figure: HistoryFigure = { layout, panels: imported.panels.map((item, index) => {
    const referenceIds = item.settings.references.map(reference => {
      const column = columns.find(value => String(value.telemetryId ?? value.id) === reference.telemetryId
        && String(value.referenceSourceId ?? '') === reference.sourceId
        && String(value.packetId ?? '') === reference.packetId);
      if (!column) throw new Error(`当前历史查询中找不到绘图变量 ${reference.telemetryId}。`);
      return column.id;
    });
    const axisIds = item.settings.type === 'xy' ? { xId: referenceIds[0] }
      : item.settings.type === 'xyz' ? { xId: referenceIds[0], yId: referenceIds[1], zId: referenceIds[2] } : {};
    return { id: item.id, type: item.settings.type, ids: referenceIds, settings: item.settings,
      settingsOrigin: 'template' as const, seriesValueModes: true,
      ...axisIds, toleranceNs: String(templatePanels[index]?.toleranceNs ?? '0') };
  }) };
  return resizeFigure(figure, layout, columns.map(column => column.id));
}

export function historyFigureVtmTemplate(config: HistoryFigure, columns: HistoryQueryTab['columns'],
  workbenchValueMode: PlotSettings['series'][number]['valueMode'], name = '历史绘图') {
  const [rows, columnCount] = config.layout.split('×').map(Number) as [number, number];
  const panels = config.panels.map((panel, index) => {
    const settings = settingsForPanel(panel, columns);
    if (!panel.seriesValueModes)
      settings.series = settings.series.map(series => ({ ...series, valueMode: workbenchValueMode }));
    return { id: panel.id ?? `panel-${index + 1}`, settings };
  });
  const template = exportVtmPlotTemplate(name, panels, { rows, columns: columnCount });
  template.compiledSpec.panels.forEach((item, index) => {
    item.toleranceNs = config.panels[index]?.toleranceNs ?? '0';
  });
  return template;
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

export function HistoryFigures({ tab, controller, onSample, onExport, onReport, onReplay }: {
  tab: HistoryQueryTab; controller: HistoryController; onSample(sample: Json): void;
  onExport?(): void; onReport?(): void; onReplay?(): void;
}) {
  const ids = tab.columns.map(column => column.id);
  const config = tab.figure ?? { layout: '1×1', panels: [{ type: tab.plotType, ids }] };
  const [active, setActive] = useState(0);
  const [editing, setEditing] = useState(false);
  const [scriptEditor, setScriptEditor] = useState<{ spec: Json }>();
  const [boxZoom, setBoxZoom] = useState(false);
  const [referenceLinked, setReferenceLinked] = useState(false);
  const [locatorOpen, setLocatorOpen] = useState(false);
  const [referenceTimeNs, setReferenceTimeNs] = useState<string>();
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
  useEffect(() => { if (!referenceLinked) setReferenceTimeNs(undefined); }, [referenceLinked]);
  const panel = config.panels[active] ?? config.panels[0]!;
  const currentSettings = settingsForPanel(panel, tab.columns);
  const exportImage = async (format: 'png' | 'jpg' | 'copy', fullLegend = false) => {
    const svg = grid.current?.querySelectorAll<SVGSVGElement>('.vh-figure-panel')[active]?.querySelector<SVGSVGElement>('svg.vh-plot-svg');
    if (!svg) {setMessage('当前子图没有可导出的图形。');return;}
    try {
      const mime = format === 'jpg' ? 'image/jpeg' : 'image/png';
      const bytes = await captureHistoryPlotPng(svg, 2, mime, fullLegend);
      const blob = new Blob([new Uint8Array(bytes)], {type:mime});
      if (format === 'copy') {await navigator.clipboard.write([new ClipboardItem({'image/png':blob})]);setMessage('已复制当前子图及图例。');}
      else download(blob, `历史绘图-子图${active+1}.${format}`);
    } catch (error) {setMessage(error instanceof Error ? error.message : String(error));}
  };
  const applyTemplateDocument = (document: Json) => {
    const loaded = historyFigureFromVtmTemplate(document, tab.columns);
    const figure = document.authoringMode === 'dsl' ? { ...loaded, scriptSource: String(document.sourceScript) } : loaded;
    controller.updateTab(tab.queryId, {figure});
    setActive(0); setLocated(undefined);
  };
  const importTemplate = async (file?: File) => {
    if (!file) return;
    try {
      const document = JSON.parse(await file.text()) as Json;
      if (document.authoringMode === 'dsl') {
        const result = await controller.request('query.plotScript',{queryId:tab.queryId,script:document.sourceScript});
        document.compiledSpec = result.compiledSpec;
      }
      applyTemplateDocument(document);
      setMessage('已应用绘图模板。');
    } catch (error) {setMessage(error instanceof Error ? error.message : String(error));}
  };
  const exportTemplate = async () => {
    try {
      const template: Json = historyFigureVtmTemplate(config, tab.columns, tab.valueMode === 'raw' ? 'raw' : 'decoded');
      if (config.scriptSource !== undefined) {
        const result=await controller.request('query.plotScript',{queryId:tab.queryId,compiledSpec:template.compiledSpec});
        template.authoringMode='dsl'; template.sourceScript=result.script;
      }
      download(new Blob([JSON.stringify(template,null,2)],{type:'application/json'}),'历史绘图.vtplot');
    } catch(reason) {setMessage(reason instanceof Error?reason.message:String(reason));}
  };
  const changeRange = (fromNs: string, toNs: string) => controller.updateTab(tab.queryId, { plotFromNs: fromNs, plotToNs: toNs });
  const changePanel = (update: Partial<HistoryFigure['panels'][number]>) => {
    controller.updateTab(tab.queryId, { figure: { ...config, panels: config.panels.map((value, index) => {
      if (index !== active) return value;
      const next = { ...value, ...update };
      return { ...next, settings: update.settings ?? settingsForPanel(next, tab.columns) };
    }) } });
  };
  const updatePanel = (index: number, update: Partial<HistoryFigure['panels'][number]>) => {
    controller.updateTab(tab.queryId, { figure: { ...config, panels: config.panels.map((value, panelIndex) => {
      if (panelIndex !== index) return value;
      const next = { ...value, ...update };
      return { ...next, settings: update.settings ?? settingsForPanel(next, tab.columns) };
    }) } });
  };
  const saveCurrentSettings = (settings: PlotSettings) => {
    const valueModeChanged = settings.series.some(series => currentSettings.series.find(item =>
      plotReferenceKey(item.reference) === plotReferenceKey(series.reference))?.valueMode !== series.valueMode);
    const settingsOrigin = panel.settingsOrigin === 'template' ? 'template' : 'edited';
    changePanel({ type: settings.type, settings, settingsOrigin,
      seriesValueModes: panel.seriesValueModes === true || valueModeChanged });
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
  return <section className="vh-result-body vh-figures" data-box-zoom={boxZoom} data-reference-linked={referenceLinked}>
    <div className="vh-figure-toolbar" role="toolbar" aria-label="历史绘图工具">
      <details className="vh-figure-menu vh-curve-choices">
        <summary title="选择当前子图的曲线">曲线 {panel.ids.length}/{ids.length}</summary>
        <div aria-label="当前子图曲线">{tab.columns.map(column=><label key={column.id}>
          <input type="checkbox" checked={panel.ids.includes(column.id)} onChange={event=>{
            const next = event.target.checked ? [...panel.ids,column.id] : panel.ids.filter(id=>id!==column.id);
            changePanel({ids:next, ...((panel.type==='xy'&&next.length<2)||(panel.type==='xyz'&&next.length<3)?{type:'time'}:{})});
          }}/>{column.name}
        </label>)}</div>
      </details>
      <FigureTool icon="zoom" label="框选放大" pressed={boxZoom} disabled={!['time','step'].includes(panel.type)} onClick={()=>setBoxZoom(value=>!value)}/>
      <FigureTool icon="fit" label="适应全图" onClick={()=>{setLocated(undefined);changeRange(tab.fromNs,tab.toNs);}}/>
      <FigureTool icon="settings" label="曲线设置…" pressed={editing} onClick={()=>setEditing(value=>!value)}/>
      <FigureMenu icon="template" label="绘图模板">
        <button role="menuitem" onClick={()=>templateInput.current?.click()}>打开 VTM 绘图模板…</button>
        <button role="menuitem" onClick={exportTemplate}>保存绘图模板…</button>
        <button role="menuitem" onClick={()=>setScriptEditor({spec:historyFigureVtmTemplate(config,tab.columns,tab.valueMode==='raw'?'raw':'decoded').compiledSpec})}>脚本绘图…</button>
      </FigureMenu>
      <FigureTool icon="link" label="辅助线联动" pressed={referenceLinked} disabled={!['time','step'].includes(panel.type)} onClick={()=>setReferenceLinked(value=>!value)}/>
      <FigureTool icon="replay" label="全遥测回放" onClick={()=>onReplay?.()} disabled={!onReplay}/>
      <FigureTool icon="change" label="变化定位" pressed={locatorOpen} disabled={!panel.ids.length||!['time','step'].includes(panel.type)} onClick={()=>setLocatorOpen(open=>!open)}/>
      <FigureTool icon="table" label="当前视窗数据…" disabled={!panel.ids.length||!['time','step'].includes(panel.type)} onClick={()=>setView({index:active,range})}/>
      <span className="vh-flex"/>
      <FigureMenu icon="export" label="导出">
        <button role="menuitem" onClick={()=>void exportImage('png')}>导出 PNG…</button>
        <button role="menuitem" onClick={()=>void exportImage('jpg')}>导出 JPG…</button>
        <button role="menuitem" onClick={()=>void exportImage('png',true)}>导出完整图例 PNG…</button>
        {onExport && <button role="menuitem" onClick={onExport}>导出查询数据…</button>}
        <button role="menuitem" onClick={()=>controller.setTabView(tab.queryId,'table')}>查看数据表</button>
      </FigureMenu>
      <FigureTool icon="report" label="加入本次报告" onClick={()=>onReport?.()} disabled={!onReport}/>
      <FigureTool icon="copy" label="复制图像" onClick={()=>void exportImage('copy')}/>
      <input ref={templateInput} hidden type="file" accept=".vtplot,.json" onChange={event=>{void importTemplate(event.target.files?.[0]);event.target.value='';}}/>
    </div>
    {editing && <div className="vh-figure-options">
      <label>布局<select aria-label="历史绘图布局" value={config.layout} onChange={event=>{
        setActive(0);setLocated(undefined);
        controller.updateTab(tab.queryId,{figure:resizeFigure(config,event.target.value as HistoryFigure['layout'],ids)});
      }}>{[...new Set<HistoryFigure['layout']>([...layouts,config.layout])].map(layout=><option key={layout}>{layout}</option>)}</select></label>
      <label>子图 {active + 1}<select aria-label="子图类型" value={panel.type} onChange={event => changePanel({ type: event.target.value as HistoryPlotType })}>
        <option value="time">时间曲线</option><option value="step">状态阶梯图</option>
        <option value="xy" disabled={panel.ids.length < 2}>XY</option><option value="xyz" disabled={panel.ids.length < 3}>XYZ</option>
      </select></label>
      {panel.type === 'xy' && <>
        <label>X 轴<select aria-label="XY X 轴变量" value={panel.xId ?? panel.ids[0] ?? ''} onChange={event => changePanel({ xId: event.target.value })}>
          {tab.columns.map(column => <option key={column.id} value={column.id}>{column.name}</option>)}
        </select></label>
        <label>配对容差（ms）<input type="number" min="0" step="any" aria-label="XY 配对容差毫秒" value={Number(panel.toleranceNs ?? '0') / 1_000_000}
          onChange={event => changePanel({ toleranceNs: String(Math.round(Number(event.target.value || 0) * 1_000_000)) })}/></label>
      </>}
      {panel.type === 'xyz' && <>
        {(['xId','yId','zId'] as const).map((axis, index) => <label key={axis}>{['X','Y','Z'][index]} 轴<select aria-label={`XYZ ${['X','Y','Z'][index]} 轴变量`}
          value={panel[axis] ?? panel.ids[index] ?? ''} onChange={event => changePanel({ [axis]: event.target.value })}>
          {tab.columns.map(column => <option key={column.id} value={column.id}>{column.name}</option>)}
        </select></label>)}
        <label>配对容差（ms）<input type="number" min="0" step="any" aria-label="XYZ 配对容差毫秒" value={Number(panel.toleranceNs ?? '0') / 1_000_000}
          onChange={event => changePanel({ toleranceNs: String(Math.round(Number(event.target.value || 0) * 1_000_000)) })}/></label>
      </>}
      {tab.columns.map(column => <label key={column.id}><input type="checkbox" checked={panel.ids.includes(column.id)}
        onChange={event => {
          const next = event.target.checked ? [...panel.ids, column.id] : panel.ids.filter(id => id !== column.id);
          changePanel({ ids: next, ...((panel.type === 'xy' && next.length < 2) || (panel.type === 'xyz' && next.length < 3) ? { type: 'time' } : {}) });
        }}/>{column.name}</label>)}
      <HistoryPlotSettingsEditor panel={panel} settings={currentSettings} columns={tab.columns}
        onChange={saveCurrentSettings}/>
    </div>}
    {locatorOpen && ['time', 'step'].includes(panel.type) && panel.ids.length > 0 && <div className="vh-result-toolbar">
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
    <div ref={grid} className="vh-figure-grid" style={{
      gridTemplateColumns: `repeat(${Number(config.layout.split('×')[1])}, minmax(0, 1fr))`,
      gridTemplateRows: `repeat(${Number(config.layout.split('×')[0])}, minmax(0, 1fr))`,
    }}>
    {config.panels.map((value, index) => <div key={index} className={'vh-figure-panel' + (active === index ? ' active' : '')}
      onPointerDownCapture={() => { if (active !== index) { setActive(index); setLocated(undefined); } }}>
        {config.panels.length > 1 && <button className="vh-figure-seat vh-btn" aria-pressed={active === index} onClick={() => {setActive(index);setLocated(undefined);}}>子图 {index + 1}</button>}
        <FigurePanel panel={value} range={range} tab={tab} controller={controller} changeRange={changeRange} onSample={onSample}
          axisOptions={tab.columns.map(column => ({ variableId: column.id, name: column.name, unit: column.unit,
            isState: column.isState === true || column.state === true,
            reference: referenceForColumn(column) }))}
          settings={settingsForPanel(value, tab.columns)}
          onSettingsChange={settings => {
            const previous = settingsForPanel(value, tab.columns);
            const valueModeChanged = settings.series.some(series => previous.series.find(item =>
              plotReferenceKey(item.reference) === plotReferenceKey(series.reference))?.valueMode !== series.valueMode);
             const settingsOrigin = value.settingsOrigin === 'template' ? 'template' : 'edited';
             updatePanel(index, { settings, type: settings.type, settingsOrigin,
               seriesValueModes: value.seriesValueModes === true || valueModeChanged });
          }}
          onAxesChange={axes => updatePanel(index, axes)} boxZoom={boxZoom} referenceLinked={referenceLinked}
          referenceTimeNs={referenceTimeNs} onReferenceTimeChange={setReferenceTimeNs}/>
      </div>)}
    </div>
    {scriptEditor && <HistoryScriptEditor controller={controller} queryId={tab.queryId} initialSpec={scriptEditor.spec}
      close={()=>setScriptEditor(undefined)} apply={(source,compiledSpec)=>applyTemplateDocument({schemaVersion:1,name:'历史绘图',authoringMode:'dsl',sourceScript:source,compiledSpec})}/>}
    {view && <ViewportTable key={view.index} view={view} range={range} config={config} tab={tab} controller={controller} close={() => setView(undefined)}/>}
  </section>;
}

function HistoryPlotSettingsEditor({ panel, settings, columns, onChange }: {
  panel: HistoryFigure['panels'][number];
  settings: PlotSettings;
  columns: HistoryQueryTab['columns'];
  onChange(settings: PlotSettings): void;
}) {
  const axisNames: Array<[keyof PlotSettings['axes'], string]> = panel.type === 'time' || panel.type === 'step'
    ? [['x', '时间轴（s）'], ['left', 'Y 左轴'], ...(settings.series.some(series => series.axis === 'right') ? [['right', 'Y 右轴'] as [keyof PlotSettings['axes'], string]] : [])]
    : panel.type === 'xy'
      ? [['x', 'X 轴'], ['y', 'Y 轴'], ...(settings.series.some(series => series.axis === 'right') ? [['right', 'Y 右轴'] as [keyof PlotSettings['axes'], string]] : [])]
      : [['x', 'X 轴'], ['y', 'Y 轴'], ['z', 'Z 轴']];
  const updateAxis = (axis: keyof PlotSettings['axes'], patch: Partial<PlotSettings['axes'][keyof PlotSettings['axes']]>) => {
    onChange({ ...settings, axes: { ...settings.axes, [axis]: { ...settings.axes[axis], ...patch } } });
  };
  const updateSeries = (key: string, patch: Partial<PlotSettings['series'][number]>) => {
    onChange({ ...settings, series: settings.series.map(series =>
      plotReferenceKey(series.reference) === key ? { ...series, ...patch } : series) });
  };
  const axisOptions = ['x', 'left', 'right', 'y', 'z'] as const;
  const addReferenceLine = () => onChange({ ...settings, referenceLines: [...settings.referenceLines, {
    id: globalThis.crypto?.randomUUID?.() ?? `reference-${Date.now()}`,
    axis: panel.type === 'xy' ? 'y' : panel.type === 'xyz' ? 'z' : 'left', value: 0, label: '参考线',
  }] });
  return <section className="vh-figure-template-settings" aria-label="完整绘图设置">
    <h3>绘图样式与坐标</h3>
    <div className="vh-figure-axis-settings">
      {axisNames.map(([axis, title]) => <fieldset key={axis}>
        <legend>{title}</legend>
        <label>名称<input aria-label={`${title}名称`} value={settings.axes[axis].label ?? ''}
          onChange={event => updateAxis(axis, { label: event.target.value })}/></label>
        <label><input type="checkbox" checked={settings.axes[axis].automatic}
          onChange={event => updateAxis(axis, { automatic: event.target.checked })}/>自动范围</label>
        <label>最小值<input type="number" disabled={settings.axes[axis].automatic} value={settings.axes[axis].min ?? ''}
          onChange={event => updateAxis(axis, { automatic: false, min: event.target.value === '' ? undefined : Number(event.target.value) })}/></label>
        <label>最大值<input type="number" disabled={settings.axes[axis].automatic} value={settings.axes[axis].max ?? ''}
          onChange={event => updateAxis(axis, { automatic: false, max: event.target.value === '' ? undefined : Number(event.target.value) })}/></label>
      </fieldset>)}
    </div>
    <label><input type="checkbox" checked={settings.showLegend}
      onChange={event => onChange({ ...settings, showLegend: event.target.checked })}/>显示图例</label>
    <div className="vh-figure-legend-settings">
      <label>位置<select value={settings.legend.positionMode ?? 'right'} onChange={event => onChange({
        ...settings, legend: { ...settings.legend, positionMode: event.target.value as 'right' | 'free' },
      })}><option value="right">右侧</option><option value="free">自定义</option></select></label>
      <label>尺寸<select value={settings.legend.sizeMode ?? 'auto'} onChange={event => onChange({
        ...settings, legend: { ...settings.legend, sizeMode: event.target.value as 'auto' | 'manual' },
      })}><option value="auto">自动</option><option value="manual">手动</option></select></label>
      {(['x', 'y', 'width', 'height'] as const).map(key => <label key={key}>{key === 'x' ? '左侧位置' : key === 'y' ? '顶部位置' : key === 'width' ? '宽度' : '高度'}（%）
        <input type="number" min="0" max="100" value={settings.legend[key]}
          onChange={event => onChange({ ...settings, legend: { ...settings.legend, [key]: Number(event.target.value) } })}/></label>)}
    </div>
    <div className="vh-figure-series-settings" role="table" aria-label="每条曲线的样式">
      <strong>曲线</strong>
      {settings.series.map((series, index) => {
        const column = columnForReference(series.reference, columns);
        const label = panel.type === 'xyz' && index === 0 ? '三维轨迹' : column?.name ?? series.reference.telemetryId;
        const key = plotReferenceKey(series.reference);
        const xAxis = panel.type === 'xy' && index === 0;
        return <fieldset key={key} className="vh-figure-series-row">
          <legend>{label}</legend>
          {!xAxis && (panel.type !== 'xyz' || index === 0) && <>
            <label><input type="checkbox" checked={series.visible}
              onChange={event => updateSeries(key, { visible: event.target.checked })}/>显示</label>
            <label>标签<input value={series.label ?? ''} onChange={event => updateSeries(key, { label: event.target.value })}/></label>
            <label>颜色<input type="color" value={series.color} onChange={event => updateSeries(key, { color: event.target.value })}/></label>
          </>}
          <label>值<select value={series.valueMode} onChange={event => updateSeries(key, { valueMode: event.target.value as 'decoded' | 'raw' })}>
            <option value="decoded">解码值</option><option value="raw">源码</option></select></label>
          {!xAxis && panel.type !== 'xyz' && <label>Y 轴<select value={series.axis} onChange={event => updateSeries(key, { axis: event.target.value as 'left' | 'right' })}>
            <option value="left">左轴</option><option value="right">右轴</option></select></label>}
          {!xAxis && (panel.type !== 'xyz' || index === 0) && <>
            <label>线型<select value={series.linePattern} onChange={event => updateSeries(key, { linePattern: event.target.value as PlotSettings['series'][number]['linePattern'] })}>
              <option value="solid">实线</option><option value="dash">虚线</option><option value="dash-dot">点划线</option><option value="dot">点线</option></select></label>
            <label>连接<select value={series.style} onChange={event => updateSeries(key, { style: event.target.value as 'line' | 'step' })}>
              <option value="line">折线</option><option value="step">阶梯</option></select></label>
            <label>线宽<input type="number" min="0.1" max="30" step="0.1" value={series.lineWidth}
              onChange={event => updateSeries(key, { lineWidth: Math.min(30, Math.max(.1, Number(event.target.value) || .1)) })}/></label>
          </>}
        </fieldset>;
      })}
    </div>
    <div className="vh-figure-reference-lines" aria-label="绘图辅助线">
      <strong>辅助线</strong><button className="vh-btn small" onClick={addReferenceLine}>添加辅助线</button>
      {settings.referenceLines.map(line => <div key={line.id} className="vh-figure-reference-row">
        <select aria-label="辅助线坐标轴" value={line.axis} onChange={event => onChange({ ...settings, referenceLines: settings.referenceLines.map(item =>
          item.id === line.id ? { ...item, axis: event.target.value as PlotSettings['referenceLines'][number]['axis'] } : item) })}>
          {axisOptions.map(axis => <option key={axis} value={axis}>{axis}</option>)}
        </select>
        <input aria-label="辅助线数值" type="number" value={line.value} onChange={event => onChange({ ...settings,
          referenceLines: settings.referenceLines.map(item => item.id === line.id ? { ...item, value: Number(event.target.value) } : item) })}/>
        <input aria-label="辅助线标签" value={line.label} onChange={event => onChange({ ...settings,
          referenceLines: settings.referenceLines.map(item => item.id === line.id ? { ...item, label: event.target.value } : item) })}/>
        <button className="vh-btn small" aria-label="删除辅助线" onClick={() => onChange({ ...settings, referenceLines: settings.referenceLines.filter(item => item.id !== line.id) })}>删除</button>
      </div>)}
    </div>
    {panel.type === 'xyz' && <div className="vh-figure-camera-settings" aria-label="三维视角">
      <strong>三维视角</strong>
      {(['azimuth', 'elevation', 'zoom'] as const).map(key => <label key={key}>{key === 'azimuth' ? '方位角' : key === 'elevation' ? '仰角' : '缩放'}
        <input type="number" value={settings.view3d[key]} onChange={event => onChange({ ...settings,
          view3d: { ...settings.view3d, [key]: Number(event.target.value) } })}/></label>)}
    </div>}
  </section>;
}

function FigurePanel({ panel, range, tab, controller, changeRange, onSample, axisOptions, settings,
  onSettingsChange, onAxesChange, boxZoom, referenceLinked, referenceTimeNs, onReferenceTimeChange }: {
  panel: HistoryFigure['panels'][number]; range: Range; tab: HistoryQueryTab; controller: HistoryController;
  changeRange(fromNs: string, toNs: string): void; onSample(value: Json): void;
  axisOptions: Array<{ variableId: string; name: string; unit?: string; isState?: boolean; reference?: Reference }>;
  settings: PlotSettings;
  onSettingsChange(settings: PlotSettings): void;
  onAxesChange(axes: HistoricalPlotAxes): void;
  boxZoom: boolean; referenceLinked: boolean; referenceTimeNs?: string; onReferenceTimeChange(timeNs: string): void;
}) {
  const element = useRef<HTMLDivElement>(null);
  const requestGeneration = useRef(0);
  const fullWindowCache = useRef(new Map<string, HistoricalPlotSeries[]>());
  const recentWindowCache = useRef<{ key: string; series: HistoricalPlotSeries[] }>();
  const [width, setWidth] = useState(0);
  const [series, setSeries] = useState<HistoricalPlotSeries[]>();
  const [rendered, setRendered] = useState<{ fromNs: string; toNs: string; seriesCount: number; pointCount: number; isolatedPointCount: number; pixelWidth: number; type: string; axesKey: string }>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const idKey = JSON.stringify(panel.ids);
  const xId = panel.xId ?? panel.ids[0] ?? '';
  const yId = panel.yId ?? panel.ids.find(id => id !== xId) ?? panel.ids[1] ?? '';
  const zId = panel.zId ?? panel.ids.find(id => id !== xId && id !== yId) ?? panel.ids[2] ?? '';
  const toleranceNs = panel.toleranceNs ?? '0';
  const useSeriesValueModes = panel.seriesValueModes === true;
  const useExplicitPlotSettings = panel.settingsOrigin === 'template' || panel.settingsOrigin === 'edited';
  const workbenchValueMode = tab.valueMode === 'raw' ? 'raw' : 'decoded';
  const seriesMode = (id: string) => settings.series.find(item => {
    const column = tab.columns.find(value => value.id === id);
    return column && plotReferenceKey(item.reference) === plotReferenceKey(referenceForColumn(column));
  })?.valueMode ?? workbenchValueMode;
  const valueModes = Object.fromEntries(panel.ids.map(id => [id, useSeriesValueModes ? seriesMode(id) : workbenchValueMode]));
  const valueModesKey = JSON.stringify(valueModes);
  const time = panel.type === 'time' || panel.type === 'step';
  const fromNs = time ? range.fromNs : tab.fromNs, toNs = time ? range.toNs : tab.toNs;
  const plotBaseKey = JSON.stringify([tab.queryId, idKey, panel.type, tab.valueMode, width, xId, yId, zId, toleranceNs, valueModesKey]);
  const axesKey = JSON.stringify([xId,yId,zId,toleranceNs,settings.axes,settings.view3d]);
  const plotWindowKey = JSON.stringify([plotBaseKey, fromNs, toNs]);
  const fullWindow = fromNs === tab.fromNs && toNs === tab.toNs;
  useEffect(() => {
    if (!element.current) return;
    if (typeof ResizeObserver === 'undefined') {
      setWidth(Math.max(240, Math.round(element.current.getBoundingClientRect().width || 760)));
      return;
    }
    const observer = new ResizeObserver(entries => setWidth(Math.max(240, Math.round(entries[0]!.contentRect.width))));
    observer.observe(element.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!panel.ids.length || width < 240) { setLoading(false); return; }
    const cached = fullWindow ? fullWindowCache.current.get(plotBaseKey)
      : recentWindowCache.current?.key === plotWindowKey ? recentWindowCache.current.series : undefined;
    if (cached) {
      setSeries(cached);
      setRendered({ fromNs, toNs, seriesCount: cached.length,
        pointCount: cached.reduce((count,item)=>count+(item.isolatedSamples?.count??item.points.length),0),
        isolatedPointCount: cached.reduce((count,item)=>count+(item.isolatedSamples?.count??0),0),
        pixelWidth: width, type: panel.type, axesKey });
      setError('');
      setLoading(false);
      return;
    }
    const request = new AbortController();
    const generation = ++requestGeneration.current;
    setLoading(true);
    setError('');
    const frame = requestAnimationFrame(() => {
      void controller.request('query.plot', { queryId: tab.queryId, variableIds: panel.ids, fromNs, toNs,
        plotType: panel.type, pixelWidth: width, valueMode: workbenchValueMode, valueModes,
        representation: 'viewport',
        ...(panel.type === 'xy' ? { xTelemetryId: xId, yTelemetryIds: panel.ids.filter(id => id !== xId),
          xValueMode: useSeriesValueModes ? seriesMode(xId) : workbenchValueMode, toleranceNs } : {}),
        ...(panel.type === 'xyz' ? { trajectories: [{ id: 'panel-' + tab.queryId, xTelemetryId: xId,
          yTelemetryId: yId, zTelemetryId: zId,
          xValueMode: useSeriesValueModes ? seriesMode(xId) : workbenchValueMode,
          yValueMode: useSeriesValueModes ? seriesMode(yId) : workbenchValueMode,
          zValueMode: useSeriesValueModes ? seriesMode(zId) : workbenchValueMode, toleranceNs }], toleranceNs } : {}) }, request.signal)
        .then(result => {
          if (request.signal.aborted || generation !== requestGeneration.current) return;
          return decodeHistoryViewport(result as Parameters<typeof decodeHistoryViewport>[0]).then(nextSeries => {
            if (request.signal.aborted || generation !== requestGeneration.current) return;
            setSeries(nextSeries);
            if (fullWindow) {
              fullWindowCache.current.delete(plotBaseKey);
              fullWindowCache.current.set(plotBaseKey, nextSeries);
              while (fullWindowCache.current.size > 2) fullWindowCache.current.delete(fullWindowCache.current.keys().next().value!);
            } else recentWindowCache.current = { key: plotWindowKey, series: nextSeries };
            setRendered({ fromNs, toNs, seriesCount: nextSeries.length,
              pointCount: nextSeries.reduce((count,item)=>count+(item.isolatedSamples?.count??item.points.length),0),
              isolatedPointCount: nextSeries.reduce((count,item)=>count+(item.isolatedSamples?.count??0),0),
              pixelWidth: width, type: panel.type, axesKey });
            setLoading(false);
          });
        })
        .catch(error => {
          if (!request.signal.aborted && generation === requestGeneration.current) {
            setError(error.message);
            setLoading(false);
          }
        });
    });
    return () => { cancelAnimationFrame(frame); request.abort(); };
  }, [controller, tab.queryId, idKey, panel.type, fromNs, toNs, width, tab.valueMode, xId, yId, zId, toleranceNs, valueModesKey,
    plotBaseKey, plotWindowKey, fullWindow]);
  const readExactHover = useCallback(async (point: HistoricalPlotPoint, variableId: string, signal: AbortSignal) => {
    const result = await controller.inspectSample(tab.queryId, variableId, point, signal);
    const sample = (result?.sample ?? {}) as Json;
    const raw = sample.raw_value ?? sample.raw ?? sample.rawHex ?? '';
    const decoded = sample.engineering_value ?? sample.engineering ?? sample.display_value ?? sample.display ?? sample.enum_text ?? '';
    const value = tab.valueMode === 'raw' ? String(raw)
      : tab.valueMode === 'both' ? `${String(raw)} / ${String(decoded)}` : String(decoded);
    const timeNs = String(sample.receive_ns ?? sample.time_ns ?? point.receiveNs);
    const identity = [sample.sequence ?? point.sequence, sample.source ?? point.source, sample.channel ?? point.channel]
      .filter(Boolean).join(' / ');
    return `${value || '无值'} · ${timeNs} ns${identity ? ` · ${identity}` : ''}`;
  }, [controller, tab.queryId, tab.valueMode]);
  return <div ref={element} className="vh-plot-data" aria-busy={loading}
    data-history-plot-state="true" data-rendered-from-ns={rendered?.fromNs ?? ''}
    data-rendered-to-ns={rendered?.toNs ?? ''} data-rendered-series-count={rendered?.seriesCount ?? 0}
    data-rendered-point-count={rendered?.pointCount ?? 0} data-rendered-isolated-point-count={rendered?.isolatedPointCount ?? 0}
    data-rendered-pixel-width={rendered?.pixelWidth ?? 0} data-rendered-plot-type={rendered?.type ?? ''}
    data-rendered-axis-key={rendered?.axesKey ?? ''}>
    {error && <p role="alert" className="vh-error">{error}</p>}
    {loading && <p className="vh-plot-loading" role="status">正在更新当前时间范围的绘图数据…</p>}
    {!panel.ids.length ? <p className="vh-muted">在曲线设置中选择变量。</p> : series ? <HistoryPlot
      data={{ series, fromNs, toNs }} mode={panel.type} valueMode={tab.valueMode === 'raw' ? 'raw' : 'engineering'}
      width={width} showControls={false} fullFromNs={tab.fromNs} fullToNs={tab.toNs}
      axes={{ xId, yId, zId, toleranceNs }} axisOptions={axisOptions} onAxesChange={onAxesChange}
      plotSettings={settings} useSeriesValueModes={useSeriesValueModes} useExplicitPlotSettings={useExplicitPlotSettings}
      onPlotSettingsChange={onSettingsChange}
      boxZoom={boxZoom} referenceLinked={referenceLinked} referenceTimeNs={referenceTimeNs}
      onReferenceTimeChange={onReferenceTimeChange}
      onWindowChange={time ? changeRange : undefined}
      onHover={readExactHover}
      onInspect={(point, variableId) => void controller.inspectSample(tab.queryId, variableId, point)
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
