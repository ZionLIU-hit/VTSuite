import { FloatingMessage, FloatingMessages } from '../../vtsuite-library-ui/src/floating-messages.js';
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { identity, refKey, type Definition, type Page, type PlotSample as StatePlotSample, type Reference, type TmState, type TelemetryController } from './controller.js';
import { telemetrySearch } from './telemetry-search.js';
import {
  PLOT_COLORS, createPlotTemplate, defaultPlotSettings, exportVtmPlotTemplate, finiteExtent, importVtmPlotTemplate, linePath, niceTicks,
  panRange, plotReferenceKey, project3D, resolveRange, restorePlotSettings, scalePoint, resizePlotPanels, updatePlotPanelSettings, plotWorkspaceReferences,
  settingsFromTemplate, zoomRange, retainPlotSelectionOrder,
  type AxisRange, type PlotAxis, type PlotPoint, type PlotPoint3D, type PlotReferenceLine,
  type PlotSettings, type PlotTemplate, type PlotType,
} from './plot-model.js';

const storageKey = (modelId: string) => `vtsuite.tm.livePlot.${encodeURIComponent(modelId)}`;
const safeGet = (modelId: string): unknown => {
  try { const text = globalThis.sessionStorage?.getItem(storageKey(modelId)); return text ? JSON.parse(text) : undefined; }
  catch { return undefined; }
};
const safeSet = (modelId: string, value: PlotSettings) => {
  try { globalThis.sessionStorage?.setItem(storageKey(modelId), JSON.stringify(value)); } catch { /* Session storage may be unavailable in an embedded host. */ }
};
const numberText = (value: number) => Number.isFinite(value) ? Number(value.toPrecision(6)).toString() : '—';
const timeText = (value: number, relative = false) => Number.isFinite(value) ? relative ? `${numberText(value / 1000)} s` : new Date(value).toLocaleTimeString() : '—';
const fullTimeText = (value: number, relative = false) => Number.isFinite(value) ? relative ? `${numberText(value / 1000)} s from first sample` : new Date(value).toLocaleString() : '—';
const sameRefs = (a: Reference[], b: Reference[]) => a.length === b.length && a.every((ref, index) => plotReferenceKey(ref) === plotReferenceKey(b[index]!));
const withAxis = (range: [number, number]): AxisRange => ({ automatic: false, min: range[0], max: range[1] });
function definitionName(value?: Definition, reference?: Reference) {
  return String(value?.name ?? value?.displayName ?? reference?.telemetryId ?? '遥测');
}

function plotSettingsForType(current: PlotSettings, type: PlotType): PlotSettings {
  const next = defaultPlotSettings(type, current.references);
  next.axes = structuredClone(current.axes);
  next.view3d = { ...current.view3d };
  next.showLegend = current.showLegend;
  next.referenceLines = structuredClone(current.referenceLines);
  for (const series of next.series) {
    const previous = current.series.find(item => plotReferenceKey(item.reference) === plotReferenceKey(series.reference));
    if (previous) Object.assign(series, previous, { reference: series.reference });
  }
  return next;
}

interface PlotWorkspaceLayout { rows:number; columns:number }
type PlotPanelState=import('./plot-model.js').PlotPanelState;
export function LivePlot(props:LivePlotProps) {
  const {page,controller,state}=props;
  const savedPanels=page?.layout?.plotPanels as PlotPanelState[]|undefined;
  const legacySettings=page?.layout?.plotSettings as PlotSettings|undefined;
  const [panels,setPanels]=useState<PlotPanelState[]>(()=>savedPanels?.length?savedPanels.map(panel=>structuredClone(panel)):[{id:'panel-1',settings:restorePlotSettings(legacySettings,legacySettings?.references??page?.references??[],legacySettings?.type??'time')}]);
  const [layout,setLayout]=useState<PlotWorkspaceLayout>(()=>page?.layout?.plotLayout??{rows:1,columns:1});
  const [selectedPanelId,setSelectedPanelId]=useState(()=>savedPanels?.[0]?.id??'panel-1');
  const [settingsRequest,setSettingsRequest]=useState(0);
  const [fileError,setFileError]=useState('');
  const fileInput = useRef<HTMLInputElement>(null);
  const workspace = useRef<HTMLElement>(null);
  useEffect(() => {
    const closeMenus = (event: PointerEvent | KeyboardEvent) => {
      if (event instanceof KeyboardEvent && event.key !== 'Escape') return;
      for (const menu of workspace.current?.querySelectorAll('details.vtm-plot-menu[open]') ?? []) {
        if (event instanceof KeyboardEvent || !menu.contains(event.target as Node)) {
          menu.removeAttribute('open');
          if (event instanceof KeyboardEvent) menu.querySelector('summary')?.focus();
        }
      }
    };
    document.addEventListener('pointerdown', closeMenus);
    document.addEventListener('keydown', closeMenus);
    return () => {
      document.removeEventListener('pointerdown', closeMenus);
      document.removeEventListener('keydown', closeMenus);
    };
  }, []);
  const latest=useRef({panels,layout,page});latest.current={panels,layout,page};
  const externalPanels=savedPanels?.length?savedPanels:[{id:'panel-1',settings:restorePlotSettings(legacySettings,legacySettings?.references??page?.references??[],legacySettings?.type??'time')}];
  const externalLayout=page?.layout?.plotLayout??{rows:1,columns:1};
  const externalSignature=JSON.stringify({panels:externalPanels,layout:externalLayout});
  const appliedExternal=useRef(externalSignature),lastPage=useRef(page?.id);
  useEffect(()=>{
    const cloned=externalPanels.map(panel=>structuredClone(panel));
    if(lastPage.current!==page?.id){
      lastPage.current=page?.id;
      appliedExternal.current=externalSignature;
      setPanels(cloned);setLayout(externalLayout);setSelectedPanelId(cloned[0]?.id??'panel-1');
      return;
    }
    if(appliedExternal.current===externalSignature)return;
    const current=latest.current;
    if(JSON.stringify({panels:current.panels,layout:current.layout})!==externalSignature){
      setPanels(cloned);setLayout(externalLayout);
      setSelectedPanelId(previous=>cloned.some(panel=>panel.id===previous)?previous:cloned[0]?.id??'panel-1');
    }
    appliedExternal.current=externalSignature;
  },[page?.id,externalSignature]);
  const persistence = useRef(Promise.resolve());
  const positionToolbarMenu=(event:React.SyntheticEvent<HTMLDetailsElement>)=>{
    const details=event.currentTarget;
    if(!details.open)return;
    const summary=details.querySelector('summary'),menu=details.querySelector<HTMLElement>('.vtm-dropdown');
    if(!summary||!menu)return;
    const anchor=summary.getBoundingClientRect();
    Object.assign(menu.style,{position:'fixed',left:'0px',right:'auto',top:'0px'});
    const bounds=menu.getBoundingClientRect();
    const left=Math.max(8,Math.min(anchor.left,window.innerWidth-bounds.width-8));
    const top=anchor.bottom+bounds.height<=window.innerHeight-8?anchor.bottom+4:Math.max(8,anchor.top-bounds.height-4);
    Object.assign(menu.style,{left:`${left}px`,top:`${top}px`});
  };
  const persistWorkspace = () => {
    const next = persistence.current.then(async () => {
      const current = latest.current;
      const snapshot = controller.getSnapshot();
      if (snapshot.modelId !== state.modelId) return;
      const savedPage = snapshot.pages.find(item => item.id === current.page?.id);
      if (!savedPage) return;
      const references = plotWorkspaceReferences(current.panels);
      const nextLayout = { ...savedPage.layout, kind: 'plot', plotLayout: current.layout,
        plotPanels: current.panels, plotSettings: current.panels[0]?.settings };
      if (JSON.stringify(nextLayout) !== JSON.stringify(savedPage.layout)
          || !sameRefs(references, savedPage.references)) {
        await controller.updatePage(savedPage, { references, layout: nextLayout });
      }
    });
    persistence.current = next;
    return next;
  };
  const timer = useRef<number>(undefined);
  useEffect(() => {
    if (!page) return;
    return controller.registerPlotEdits(state.modelId, page.id, async () => {
      window.clearTimeout(timer.current);
      await persistWorkspace();
    });
  }, [controller, state.modelId, page?.id]);
  useEffect(() => {
    if (!page) return;
    timer.current = window.setTimeout(() => void persistWorkspace(), 450);
    return () => window.clearTimeout(timer.current);
  }, [controller, page?.id, panels, layout]);
  const withSavedSettings = async (action: (savedPage: Page) => Promise<void>) => {
    window.clearTimeout(timer.current);
    await persistWorkspace();
    const snapshot = controller.getSnapshot();
    const savedPage = snapshot.pages.find(item => item.id === page?.id);
    if (savedPage && snapshot.modelId === state.modelId && !snapshot.error) await action(savedPage);
  };
  if(!page)return <LivePlotPanel {...props}/>;
  const resize=(rows:number,columns:number)=>{
    setPanels(current=>{
      const next=resizePlotPanels(current,rows,columns);
      setSelectedPanelId(previous=>next.some(panel=>panel.id===previous)?previous:next[0]?.id??'panel-1');
      return next;
    });
    setLayout({rows,columns});
  };
  const changePanel = (id: string, update: React.SetStateAction<PlotSettings>) => {
    setPanels(current => {
      const panel = current.find(item => item.id === id);
      if (!panel) return current;
      const settings = typeof update === 'function' ? update(panel.settings) : update;
      return JSON.stringify(panel.settings) === JSON.stringify(settings)
        ? current : updatePlotPanelSettings(current, id, settings);
    });
  };
  const activePanel=panels.find(panel=>panel.id===selectedPanelId)??panels[0];
  const fitAll=()=>setPanels(current=>current.map(panel=>{
    const settings=structuredClone(panel.settings);
    for(const axis of ['x','left','right','y','z'] as const)settings.axes[axis]={automatic:true};
    settings.view3d={azimuth:45,elevation:28,zoom:1};
    return {...panel,settings};
  }));
  const changeActiveType=(type:PlotType)=>{
    if(!activePanel)return;
    if(type==='xy'&&activePanel.settings.references.length<2||type==='xyz'&&activePanel.settings.references.length!==3)return;
    changePanel(activePanel.id,plotSettingsForType(activePanel.settings,type));
  };
  const applyTemplate=(templateId:string)=>{
    const template=props.templates?.find(item=>item.id===templateId);
    const next=settingsFromTemplate(template);
    if(!next){setFileError('图表模板已损坏或缺少有效遥测引用。');return;}
    if(!activePanel)return;
    changePanel(activePanel.id,next);setFileError('');
  };
  const importWorkspace=async(file?:File)=>{
    if(!file)return;
    try{const imported=importVtmPlotTemplate(JSON.parse(await file.text()),state.definitions);setPanels(imported.panels);setLayout(imported.layout);setFileError('');}
    catch(error){setFileError(error instanceof Error?error.message:'无法读取绘图模板。');}
  };
  const exportWorkspace=()=>{
    try{const file=exportVtmPlotTemplate(page.name,panels,layout),blob=new Blob([JSON.stringify(file,null,2)],{type:'application/json'}),url=URL.createObjectURL(blob),anchor=document.createElement('a');anchor.href=url;anchor.download=`${page.name.replace(/[<>:"/\\|?*]/g,'_')}.vtplot`;anchor.click();URL.revokeObjectURL(url);setFileError('');}
    catch(error){setFileError(error instanceof Error?error.message:'无法导出 .vtplot 模板。');}
  };
  const plotSelectors = <>
      <label className="vtm-plot-toolbar-select">子图
        <select aria-label="当前子图" value={activePanel?.id??''} onChange={event=>setSelectedPanelId(event.target.value)}>
          {panels.slice(0,layout.rows*layout.columns).map((panel,index)=><option key={panel.id} value={panel.id}>子图 {index+1}</option>)}
        </select>
      </label>
      <select aria-label="图表类型" value={activePanel?.settings.type??'time'} onChange={event=>changeActiveType(event.target.value as PlotType)}>
        <option value="time">时间曲线</option><option value="step">状态阶梯图</option>
        <option value="xy" disabled={(activePanel?.settings.references.length??0)<2}>XY</option>
        <option value="xyz" disabled={(activePanel?.settings.references.length??0)!==3}>XYZ</option>
      </select>
  </>;
  const layoutOptions = <>
          <button onClick={event => { resize(1, 1); event.currentTarget.closest('details')?.removeAttribute('open'); }}>单图</button>
          {[[2, 1], [2, 2], [3, 2]].map(([rows, columns]) =>
            <button key={`${rows}-${columns}`} aria-pressed={layout.rows === rows && layout.columns === columns}
              onClick={event => { resize(rows, columns); event.currentTarget.closest('details')?.removeAttribute('open'); }}>
              {rows} × {columns}
            </button>
          )}
          <div className="vtm-plot-custom-layout">
            <label>行<select value={layout.rows} onChange={event => resize(Number(event.target.value), layout.columns)}>
              {[1, 2, 3].map(value => <option key={value} value={value}>{value}</option>)}
            </select></label>
            <label>列<select value={layout.columns} onChange={event => resize(layout.rows, Number(event.target.value))}>
              {[1, 2, 3].map(value => <option key={value} value={value}>{value}</option>)}
            </select></label>
          </div>
  </>;
  const templateOptions = props.templates?.length
    ? props.templates.map(template => <button key={template.id} onClick={() => applyTemplate(template.id)}>{template.name}</button>)
    : <span className="vtm-plot-menu-empty">暂无模板</span>;
  return <section className="vtm-plot-workspace vt-message-anchor" aria-label={page.name} ref={workspace}>
    <div className="vtm-toolbar vtm-plot-layout-toolbar" role="toolbar" aria-label="绘图页面工具">
      <button aria-pressed={!!page.layout?.paused}
        onClick={() => void withSavedSettings(savedPage => controller.setPlotPaused(savedPage, !savedPage.layout?.paused))}>
        {page.layout?.paused ? '恢复本图' : '暂停本图'}
      </button>
      <button onClick={() => controller.clearPlotPage(page.id)}>清空</button>
      <button onClick={fitAll}>适应全图</button>
      <button disabled={!activePanel} onClick={() => setSettingsRequest(value => value + 1)}>曲线设置</button>
      <details className="vtm-plot-menu" onToggle={positionToolbarMenu}>
        <summary>更多</summary>
        <div className="vtm-dropdown" aria-label="绘图页面操作" onClick={event => {
          if ((event.target as Element).closest('button')) event.currentTarget.closest('details')?.removeAttribute('open');
        }}>
            {plotSelectors}
            <span className="vtm-plot-menu-empty">布局</span>
            {layoutOptions}
            <span className="vtm-plot-menu-empty">模板</span>
            {templateOptions}
            <hr/>
          <button onClick={() => fileInput.current?.click()}>导入绘图模板…</button>
          <button onClick={exportWorkspace}>导出绘图模板…</button>
        </div>
      </details>
      <input ref={fileInput} hidden type="file" accept=".vtplot,.json" onChange={event => {
        void importWorkspace(event.currentTarget.files?.[0]);
        event.currentTarget.value = '';
      }}/>
    </div>
    <FloatingMessages>
      <FloatingMessage text={fileError} tone="error" dismiss={() => setFileError('')}/>
      {state.plotStreams[page.id]?.gap && <FloatingMessage text="实时采样有缺口。" tone="warning"/>}
    </FloatingMessages>
    <div className="vtm-plot-grid" style={{gridTemplateColumns:`repeat(${layout.columns},minmax(0,1fr))`,gridTemplateRows:`repeat(${layout.rows},minmax(260px,1fr))`}}>{panels.slice(0,layout.rows*layout.columns).map((panel,index)=><div className={'vtm-plot-panel'+(panel.id===activePanel?.id?' selected':'')} key={panel.id}>
      <button className="vtm-plot-panel-select" type="button" aria-pressed={panel.id===activePanel?.id} onClick={()=>setSelectedPanelId(panel.id)}>子图 {index+1}</button>
      <LivePlotPanel {...props} panelId={panel.id} selectedPanel={panel.id===activePanel?.id} settingsRequest={panel.id===activePanel?.id?settingsRequest:0} settingsOverride={panel.settings} onSettingsChange={changePanel}/>
    </div>)}</div>
  </section>;
}
function unsafeIntegerRaw(value: Definition | undefined): boolean {
  const raw = String(value?.rawInteger ?? '');
  if (!/^-?\d+$/.test(raw)) return false;
  try { const integer = BigInt(raw); return integer > BigInt(Number.MAX_SAFE_INTEGER) || integer < BigInt(Number.MIN_SAFE_INTEGER); }
  catch { return false; }
}

interface LivePlotProps {
  state: TmState;
  controller: TelemetryController;
  page?: Page;
  panelId?: string;
  selectedPanel?: boolean;
  settingsRequest?: number;
  settingsOverride?: PlotSettings;
  onSettingsChange?: (panelId: string, update: React.SetStateAction<PlotSettings>) => void;
  templates?: PlotTemplate[];
  onSaveTemplates?: (templates: PlotTemplate[]) => Promise<void>;
  onClose?: () => void;
}
interface HoverPoint { x: number; y: number; dataX: number; dataY: number }
interface DragState { pointerId: number; x: number; y: number; ranges: Record<PlotAxis, [number, number]>; mode: 'pan' | 'rotate' | 'guide'; view: PlotSettings['view3d']; guideId?: string }

function LivePlotPanel({ state, controller, page, panelId, selectedPanel, settingsRequest = 0, settingsOverride, onSettingsChange, templates = [], onSaveTemplates, onClose }: LivePlotProps) {
  const saved = useRef(safeGet(state.modelId));
  const initialReferences=settingsOverride?.references ?? page?.layout?.plotSettings?.references ?? state.plotReferences;
  const initialType=settingsOverride?.type ?? page?.layout?.plotSettings?.type ?? state.plotType;
  const [localSettings, setLocalSettings] = useState<PlotSettings>(() => restorePlotSettings(page?.layout?.plotSettings ?? saved.current, initialReferences, initialType));
  const settings = settingsOverride ?? localSettings;
  const setSettings = (update: React.SetStateAction<PlotSettings>) => {
    if (panelId && onSettingsChange) onSettingsChange(panelId, update);
    else setLocalSettings(update);
  };
  const [manualQuery, setManualQuery] = useState('');
  const [manualSelection, setManualSelection] = useState<string[]>([]);
  const [templateName, setTemplateName] = useState('');
  const [selectedTemplate, setSelectedTemplate] = useState('');
  const [hover, setHover] = useState<HoverPoint>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const svg = useRef<SVGSVGElement>(null);
  const [canvas, setCanvas] = useState({ width: 960, height: 500 });
  useLayoutEffect(() => {
    const element = svg.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width > 0 && height > 0) {
        setCanvas(previous => previous.width === width && previous.height === height ? previous : { width, height });
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const SVG = {
    ...canvas, x: 46, y: 18,
    widthPlot: Math.max(1, canvas.width - 78),
    heightPlot: Math.max(1, canvas.height - 54),
  };
  const settingsDialog = useRef<HTMLDialogElement>(null);
  const [settingsTab, setSettingsTab] = useState<'curves' | 'variables' | 'advanced'>('curves');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const lastSettingsRequest = useRef(settingsRequest);
  const drag = useRef<DragState>();
  const legendDrag = useRef<{ x: number; y: number; layout: PlotSettings['legend']; moved: boolean }>();
  const preventLegendClick = useRef(false);

  useEffect(()=>{
    if(lastSettingsRequest.current===settingsRequest)return;
    lastSettingsRequest.current=settingsRequest;
    if(settingsRequest>0&&!settingsDialog.current?.open){
      setSettingsOpen(true);
      settingsDialog.current?.showModal();
    }
  },[settingsRequest]);

  useEffect(() => {
    const restored = restorePlotSettings(settingsOverride ?? page?.layout?.plotSettings ?? safeGet(state.modelId), settingsOverride?.references ?? page?.layout?.plotSettings?.references ?? state.plotReferences, settingsOverride?.type ?? page?.layout?.plotSettings?.type ?? state.plotType);
    if (!settingsOverride) setLocalSettings(restored);
  }, [state.modelId, page?.id,panelId]);

  useEffect(() => {
    if (!page || onSettingsChange) return;
    const timer=window.setTimeout(()=>void controller.updatePlotPage(page,{plotSettings:settings}),300);
    return ()=>window.clearTimeout(timer);
  },[controller,page?.id,settings,onSettingsChange]);

  useEffect(() => {
    if (!page && state.plotReferences.length) {
      setSettings(current => {
        if (current.type === state.plotType && sameRefs(current.references, state.plotReferences)) return current;
        const next = defaultPlotSettings(state.plotType, state.plotReferences);
        next.axes = current.axes;
        next.view3d = current.view3d;
        next.showLegend = current.showLegend;
        next.referenceLines = current.referenceLines;
        for (const item of next.series) {
          const old = current.series.find(series => plotReferenceKey(series.reference) === plotReferenceKey(item.reference));
          if (old) Object.assign(item, old, { reference: item.reference });
        }
        return next;
      });
    } else if (!page && settings.references.length) {
      controller.patch({ plotReferences: settings.references, plotType: settings.type });
    }
  }, [state.modelId, state.plotReferences, state.plotType, page?.id]);

  useEffect(() => { if (!page) safeSet(state.modelId, settings); }, [state.modelId, settings, page?.id]);

  const definitions = useMemo(() => state.definitions.map((definition, index) => ({ definition, index, reference: identity(definition) })), [state.definitions]);
  const definitionByKey = useMemo(() => new Map(definitions.map(item => [refKey(item.reference), item.definition])), [definitions]);
  const samples = (page ? state.plotStreams[page.id]?.samples ?? [] : state.plotSamples) as StatePlotSample[];
  const references = settings.references;
  const type = settings.type;
  const xReference = references[0];
  const xySeries = type === 'xy' ? settings.series.filter(series => plotReferenceKey(series.reference) !== plotReferenceKey(xReference!)) : settings.series;
  const visibleLines = type === 'xy' ? xySeries.filter(series => series.visible) : settings.series.filter(series => series.visible);
  const valueAt = (sample: StatePlotSample, reference?: Reference) => reference ? sample.values[refKey(reference)] : undefined;

  const xValues = type === 'time' || type === 'step' ? samples.map(sample => sample.time)
    : type === 'xy' ? samples.map(sample => valueAt(sample, xReference)).filter((value): value is number => Number.isFinite(value))
      : references.length ? samples.map(sample => valueAt(sample, references[0])).filter((value): value is number => Number.isFinite(value)) : [];
  const yValuesForAxis = (axis: 'left' | 'right') => type === 'xyz'
    ? references[1] ? samples.map(sample => valueAt(sample, references[1])).filter((value): value is number => Number.isFinite(value)) : []
    : (type === 'xy' ? xySeries : settings.series)
      .filter(series => series.visible && series.axis === axis)
      .flatMap(series => samples.map(sample => valueAt(sample, series.reference)).filter((value): value is number => Number.isFinite(value)));
  const zValues = references.length >= 3 ? samples.map(sample => valueAt(sample, references[2])).filter((value): value is number => Number.isFinite(value)) : [];
  const xRange = resolveRange(settings.axes.x, xValues, type === 'time' || type === 'step' ? [Date.now() - 60_000, Date.now()] : [0, 1]);
  const leftRange = resolveRange(type === 'xyz' || type === 'xy' ? settings.axes.y : settings.axes.left, yValuesForAxis('left'), [0, 1]);
  const rightRange = resolveRange(settings.axes.right, yValuesForAxis('right'), leftRange);
  const zRange = resolveRange(settings.axes.z, zValues, [0, 1]);
  const valueRange = type === 'xyz' ? leftRange : leftRange;
  const plotEndX = SVG.x + SVG.widthPlot, plotEndY = SVG.y + SVG.heightPlot;
  const screenX = (value: number) => scalePoint(value, xRange, [SVG.x, plotEndX]);
  const screenY = (value: number, range = valueRange) => scalePoint(value, range, [SVG.y, plotEndY], true);
  const projectedRanges = { x: xRange, y: leftRange, z: zRange };
  const projectedExtent = { x: SVG.x, y: SVG.y, width: SVG.widthPlot, height: SVG.heightPlot };
  const xyzInputs: (PlotPoint3D | null)[] = samples.map(sample => {
    if (references.length < 3) return null;
    const [x, y, z] = references.map(reference => valueAt(sample, reference));
    return [x, y, z].every(value => Number.isFinite(value)) ? { x: x!, y: y!, z: z! } : null;
  });
  const xyzPoints = type === 'xyz' ? project3D(xyzInputs, projectedRanges, settings.view3d, projectedExtent) : [];

  const lineGroups = visibleLines.map(series => {
    const range = series.axis === 'right' ? rightRange : leftRange;
    const points: (PlotPoint | null)[] = [];
    for(const sample of samples){
      if(sample.gapBefore)points.push(null);
      const y=valueAt(sample,series.reference);
      if((type==='time'||type==='step')&&!Number.isFinite(y)&&sample.quality[refKey(series.reference)]===undefined)continue;
      const x=type==='time'||type==='step'?sample.time:type==='xy'?valueAt(sample,xReference):undefined;
      if(!Number.isFinite(x)||!Number.isFinite(y)){points.push(null);continue;}
      points.push({x:screenX(x!),y:screenY(y!,range)});
    }
    return { series, path: linePath(points, series.style) };
  });
  const ticksX = niceTicks(xRange), ticksY = niceTicks(leftRange), ticksRight = niceTicks(rightRange), ticksZ = niceTicks(zRange);
  const matchesManualSearch = telemetrySearch(manualQuery);
  const manualOptions = definitions.filter(item => matchesManualSearch(item.definition));
  const sources = state.protocol?.setMetadata?.sources ?? state.protocol?.protocol?.sources ?? [];
  const sourceNames = new Map<string, string>(sources.map((source: Definition) =>
    [source.sourceId, source.groupName || source.displayName || source.sourceId]));
  const seriesLabel = (definition: Definition | undefined, reference: Reference) =>
    [sourceNames.get(reference.sourceId), definitionName(definition, reference)].filter(Boolean).join(' · ');
  const manualDefinitionsByKey=useMemo(()=>new Map(definitions.map(item=>[refKey(item.reference),item])),[definitions]);
  const selectedDefinitions = manualSelection.flatMap(key=>{const item=manualDefinitionsByKey.get(key);return item?[item]:[];});
  const containsUnsafeInteger = references.some(reference => unsafeIntegerRaw(state.values[refKey(reference)]));

  const updateSettings = (fn: (value: PlotSettings) => PlotSettings) => setSettings(current => fn(structuredClone(current)));
  const updateAxis = (axis: PlotAxis, patch: Partial<AxisRange>) => updateSettings(current => {
    current.axes[axis] = { ...current.axes[axis], ...patch };
    return current;
  });
  const beginLegendDrag = (event: React.PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    preventLegendClick.current = false;
    legendDrag.current = { x: event.clientX, y: event.clientY, layout: { ...settings.legend }, moved: false };
  };
  const moveLegendDrag = (event: React.PointerEvent<HTMLElement>) => {
    const start = legendDrag.current;
    const rect = event.currentTarget.parentElement?.getBoundingClientRect();
    if (!start || !rect?.width || !rect.height || !event.buttons) return;
    const x = event.clientX - start.x, y = event.clientY - start.y;
    if (!start.moved) {
      if (Math.hypot(x, y) < 4) return;
      start.moved = true;
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    updateSettings(current => {
      current.legend = { ...start.layout, x: Math.max(0, Math.min(100 - start.layout.width, start.layout.x + x / rect.width * 100)),
        y: Math.max(0, Math.min(100 - start.layout.height, start.layout.y + y / rect.height * 100)) };
      return current;
    });
  };
  const legendGestures = {
    onPointerDown: beginLegendDrag,
    onPointerMove: moveLegendDrag,
    onPointerUp: () => { preventLegendClick.current = legendDrag.current?.moved ?? false; legendDrag.current = undefined; },
    onPointerCancel: () => { legendDrag.current = undefined; },
    onClickCapture: (event: React.MouseEvent) => {
      if (preventLegendClick.current) {event.preventDefault();event.stopPropagation();preventLegendClick.current = false;}
    },
  };
  const applyReferences = (nextReferences: Reference[], nextType = type) => {
    if (nextType === 'xy' && nextReferences.length < 2) { setError('XY 图需要一个 X 变量和至少一个 Y 变量。'); return; }
    if (nextType === 'xyz' && nextReferences.length !== 3) { setError('XYZ 图需要恰好三个变量，依次作为 X、Y、Z。'); return; }
    if ((nextType === 'time' || nextType === 'step') && nextReferences.length < 1) { setError('请选择至少一个遥测变量。'); return; }
    const next = defaultPlotSettings(nextType, nextReferences);
    setSettings(current => {
      next.axes = current.axes;
      next.view3d = current.view3d;
      next.showLegend = current.showLegend;
      for (const item of next.series) {
        const old = current.series.find(series => plotReferenceKey(series.reference) === plotReferenceKey(item.reference));
        if (old) Object.assign(item, old, { reference: item.reference });
      }
      return next;
    });
    if (!panelId) {
      if (page) void controller.updatePlotPage(page, { plotSettings: next, references: nextReferences });
      else controller.patch({ plotReferences: nextReferences, plotSamples: [], plotType: nextType, page: 'plot' });
    }
    setManualSelection(nextReferences.map(refKey));
    setError('');
  };
  const changeType = (nextType: PlotType) => applyReferences(references, nextType);
  const applyTemplate = (id: string) => {
    const template = templates.find(item => item.id === id);
    const next = settingsFromTemplate(template);
    if (!next) { setError('图表模板已损坏或缺少有效遥测引用。'); return; }
    setSettings(next);
    if (!panelId) {
      if (page) void controller.updatePlotPage(page, { plotSettings: next, references: next.references });
      else controller.patch({ plotReferences: next.references, plotSamples: [], plotType: next.type, page: 'plot' });
    }
    setSelectedTemplate(id);
    setManualSelection(next.references.map(refKey));
    setError('');
  };
  const saveTemplate = async () => {
    const cleanName = templateName.trim();
    if (!cleanName || !onSaveTemplates) return;
    try {
      const existing = templates.find(item => item.name.trim().toLocaleLowerCase() === cleanName.toLocaleLowerCase());
      const template = createPlotTemplate(cleanName, settings, existing?.id);
      const next = existing ? templates.map(item => item.id === existing.id ? template : item) : [...templates, template];
      await onSaveTemplates(next);
      setTemplateName(''); setSelectedTemplate(template.id); setNotice(`模板“${cleanName}”已保存到当前型号。`); setError('');
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
  };
  const removeTemplate = async () => {
    if (!selectedTemplate || !onSaveTemplates) return;
    const template = templates.find(item => item.id === selectedTemplate);
    if (!template) return;
    try { await onSaveTemplates(templates.filter(item => item.id !== selectedTemplate)); setSelectedTemplate(''); setNotice(`已删除模板“${template.name}”。`); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
  };
  const toggleSeries = (key: string) => updateSettings(current => {
    const item = current.series.find(series => plotReferenceKey(series.reference) === key);
    if (item) item.visible = !item.visible;
    return current;
  });
  const patchSeries = (key: string, patch: Partial<PlotSettings['series'][number]>) => updateSettings(current => {
    const item = current.series.find(series => plotReferenceKey(series.reference) === key);
    if (item) Object.assign(item, patch);
    return current;
  });
  const addGuide = (axis: 'x' | 'left' | 'right' | 'y') => {
    if (!hover) return;
    const value = axis === 'x' ? hover.dataX : axis === 'right' ? hover.dataY : hover.dataY;
    const line: PlotReferenceLine = { id: `line-${Date.now().toString(36)}`, axis, value, label: `${axis.toUpperCase()} ${numberText(value)}` };
    updateSettings(current => { current.referenceLines.push(line); return current; });
  };
  const removeGuide = (id: string) => updateSettings(current => { current.referenceLines = current.referenceLines.filter(line => line.id !== id); return current; });
  const addManualSelection = () => applyReferences(selectedDefinitions.map(item => item.reference));
  const resetView = () => updateSettings(current => {
    for (const axis of ['x', 'left', 'right', 'y', 'z'] as const) current.axes[axis] = { automatic: true };
    current.view3d = { azimuth: 45, elevation: 28, zoom: 1 };
    return current;
  });

  const toSvgPoint = (event: React.PointerEvent<SVGSVGElement> | React.WheelEvent<SVGSVGElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    return { x: (event.clientX - box.left) / Math.max(box.width, 1) * SVG.width, y: (event.clientY - box.top) / Math.max(box.height, 1) * SVG.height };
  };
  const updateHover = (point: { x: number; y: number }) => {
    const xRatio = Math.min(1, Math.max(0, (point.x - SVG.x) / SVG.widthPlot));
    const yRatio = 1 - Math.min(1, Math.max(0, (point.y - SVG.y) / SVG.heightPlot));
    setHover({ x: point.x, y: point.y, dataX: xRange[0] + xRatio * (xRange[1] - xRange[0]), dataY: leftRange[0] + yRatio * (leftRange[1] - leftRange[0]) });
  };
  const onPointerDown = (event: React.PointerEvent<SVGSVGElement>) => {
    const guide = (event.target as SVGElement).closest?.('[data-guide-id]')?.getAttribute('data-guide-id');
    if (guide) {
      drag.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY,
        ranges: { x: xRange, left: leftRange, right: rightRange, y: leftRange, z: zRange },
        mode: 'guide', view: { ...settings.view3d }, guideId: guide };
      event.currentTarget.setPointerCapture(event.pointerId);
      event.preventDefault();
      return;
    }
    if (type === 'xyz') {
      drag.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, ranges: { x: xRange, left: leftRange, right: rightRange, y: leftRange, z: zRange }, mode: 'rotate', view: { ...settings.view3d } };
      event.currentTarget.setPointerCapture(event.pointerId);
      return;
    }
    if (event.button === 1 || event.button === 2 || event.shiftKey) {
      drag.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, ranges: { x: xRange, left: leftRange, right: rightRange, y: leftRange, z: zRange }, mode: 'pan', view: { ...settings.view3d } };
      event.currentTarget.setPointerCapture(event.pointerId);
      event.preventDefault();
    }
  };
  const onPointerMove = (event: React.PointerEvent<SVGSVGElement>) => {
    const active = drag.current;
    if (active && active.pointerId === event.pointerId) {
      const dx = event.clientX - active.x, dy = event.clientY - active.y;
      if (active.mode === 'guide' && active.guideId) {
        const point = toSvgPoint(event), xRatio = Math.min(1, Math.max(0, (point.x - SVG.x) / SVG.widthPlot));
        const yRatio = 1 - Math.min(1, Math.max(0, (point.y - SVG.y) / SVG.heightPlot));
        setHover({ x: point.x, y: point.y, dataX: xRange[0] + xRatio * (xRange[1] - xRange[0]), dataY: leftRange[0] + yRatio * (leftRange[1] - leftRange[0]) });
        updateSettings(current => {
          const guide = current.referenceLines.find(line => line.id === active.guideId);
          if (guide) {
            guide.value = guide.axis === 'x' ? xRange[0] + xRatio * (xRange[1] - xRange[0]) : leftRange[0] + yRatio * (leftRange[1] - leftRange[0]);
            guide.label = `${guide.axis.toUpperCase()} ${numberText(guide.value)}`;
          }
          return current;
        });
      } else if (active.mode === 'rotate') updateSettings(current => {
        current.view3d.azimuth = active.view.azimuth + dx * 0.5;
        current.view3d.elevation = Math.max(-89, Math.min(89, active.view.elevation - dy * 0.5));
        return current;
      });
      else updateSettings(current => {
        const box = svg.current?.getBoundingClientRect();
        const nextX = panRange(active.ranges.x, dx / (box?.width ?? SVG.width) * SVG.width, SVG.widthPlot);
        current.axes.x = withAxis(nextX);
        if (type === 'xy') current.axes.y = withAxis(panRange(active.ranges.y, -dy / (box?.height ?? SVG.height) * SVG.height, SVG.heightPlot));
        else {
          current.axes.left = withAxis(panRange(active.ranges.left, -dy / (box?.height ?? SVG.height) * SVG.height, SVG.heightPlot));
          current.axes.right = withAxis(panRange(active.ranges.right, -dy / (box?.height ?? SVG.height) * SVG.height, SVG.heightPlot));
        }
        return current;
      });
      return;
    }
    updateHover(toSvgPoint(event));
  };
  const onPointerUp = (event: React.PointerEvent<SVGSVGElement>) => {
    if (drag.current?.pointerId === event.pointerId) { drag.current = undefined; try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* The host may already release pointer capture. */ } }
  };
  const onWheel = (event: React.WheelEvent<SVGSVGElement>) => {
    event.preventDefault();
    const factor = Math.exp(-event.deltaY * 0.001), point = toSvgPoint(event);
    if (type === 'xyz') { updateSettings(current => { current.view3d.zoom = Math.min(10, Math.max(0.15, current.view3d.zoom * factor)); return current; }); return; }
    const ax = Math.min(1, Math.max(0, (point.x - SVG.x) / SVG.widthPlot));
    const ay = 1 - Math.min(1, Math.max(0, (point.y - SVG.y) / SVG.heightPlot));
    updateSettings(current => {
      current.axes.x = withAxis(zoomRange(xRange, factor, ax));
      if (type === 'xy') current.axes.y = withAxis(zoomRange(leftRange, factor, ay));
      else {
        current.axes.left = withAxis(zoomRange(leftRange, factor, ay));
        current.axes.right = withAxis(zoomRange(rightRange, factor, ay));
      }
      return current;
    });
  };

  const axisControl = (axis: PlotAxis, label: string) => <fieldset className="vtm-plot-axis" key={axis}>
    <legend>{label}</legend>
    <label><input aria-label={`${label} 自动范围`} type="checkbox" checked={settings.axes[axis].automatic} onChange={event => updateAxis(axis, { automatic: event.target.checked })}/>自动</label>
    <label>最小<input aria-label={`${label} 最小`} type="number" value={settings.axes[axis].min ?? ''} disabled={settings.axes[axis].automatic} onChange={event => updateAxis(axis, { automatic: false, min: event.target.value === '' ? undefined : Number(event.target.value) })}/></label>
    <label>最大<input aria-label={`${label} 最大`} type="number" value={settings.axes[axis].max ?? ''} disabled={settings.axes[axis].automatic} onChange={event => updateAxis(axis, { automatic: false, max: event.target.value === '' ? undefined : Number(event.target.value) })}/></label>
  </fieldset>;

  const yAxisLabel = (axis: 'left' | 'right') => axis === 'left' ? 'Y 左轴' : 'Y 右轴';
  const xLabel = type === 'time' || type === 'step' ? '时间' : definitionName(definitionByKey.get(refKey(references[0] ?? { sourceId: '', packetId: '', telemetryId: '' })), references[0]);
  const yLabel = type === 'xyz' ? definitionName(definitionByKey.get(refKey(references[1] ?? { sourceId: '', packetId: '', telemetryId: '' })), references[1])
    : type === 'xy' ? definitionName(definitionByKey.get(refKey(references[1] ?? { sourceId: '', packetId: '', telemetryId: '' })), references[1]) : '工程值';

  const visibleLegendSeries = settings.series.filter(series =>
    type !== 'xy' || plotReferenceKey(series.reference) !== plotReferenceKey(references[0]!));
  const { x, y, width, height } = settings.legend;
  const legendStyle = { left: `${x}%`, top: `${y}%`, maxWidth: `${width}%`, maxHeight: `${height}%` };
  const curveControls = settings.series.map(series => {
    const key = plotReferenceKey(series.reference);
    const label = seriesLabel(definitionByKey.get(refKey(series.reference)), series.reference);
    return <div className="vtm-curve-settings-row" key={key}>
      <span title={label}>{label}</span>
      <select aria-label={`${label} 绘图轴`} value={series.axis}
        onChange={event => patchSeries(key, { axis: event.target.value as 'left' | 'right' })}>
        <option value="left">左轴</option><option value="right">右轴</option>
      </select>
      <select aria-label={`${label} 线型`} value={series.style}
        onChange={event => patchSeries(key, { style: event.target.value as 'line' | 'step' })}>
        <option value="line">曲线</option><option value="step">阶梯</option>
      </select>
    </div>;
  });

  return <section className="vtm-plot vt-message-anchor" aria-label={panelId ? '实时绘图子图' : '实时绘图'} data-selected={selectedPanel || undefined}>
    {!panelId && <div className="vtm-toolbar vtm-plot-panel-toolbar" role="toolbar" aria-label="实时绘图工具">
      <select aria-label="图表类型" value={type} onChange={event => changeType(event.target.value as PlotType)}>
        <option value="time">时间曲线</option><option value="step">状态阶梯图</option>
        <option value="xy" disabled={references.length < 2}>XY</option>
        <option value="xyz" disabled={references.length !== 3}>XYZ</option>
      </select>
      <button onClick={resetView}>适应全图</button>
      <button onClick={() => { setSettingsOpen(true); if(!settingsDialog.current?.open)settingsDialog.current?.showModal(); }}>曲线设置</button>
      {!page && <button onClick={() => controller.patch({ plotSamples: [] })}>清空</button>}
      {!panelId && <button onClick={onClose ?? (() => controller.patch({ page: 'live' }))}>关闭图表</button>}
    </div>}

    <dialog ref={settingsDialog} className="vtm-modal vtm-plot-settings" aria-label="曲线设置" onClose={() => setSettingsOpen(false)}>
      <header><strong>曲线设置</strong><button aria-label="关闭曲线设置" onClick={() => settingsDialog.current?.close()}>×</button></header>
      <div className="vtm-plot-settings-tabs" role="group" aria-label="曲线设置栏目">
        {(['curves','variables','advanced'] as const).map((tab,index)=><button key={tab} aria-pressed={tab===settingsTab}
          onClick={()=>setSettingsTab(tab)}>{['曲线','变量组合','坐标、辅助线与模板'][index]}</button>)}
      </div>
      <div className="vtm-plot-controls-grid">
        {settingsTab === 'variables' && <section aria-label="手动变量组合">
          <h3>变量组合</h3>
          <label>搜索遥测<input aria-label="搜索绘图遥测" value={manualQuery} onChange={event => setManualQuery(event.target.value)} placeholder="ID、名称、变量名、分包"/></label>
          <select aria-label="绘图遥测列表" multiple size={7} value={manualSelection} onChange={event => {const selected=Array.from(event.target.selectedOptions,option=>option.value),visible=Array.from(event.target.options,option=>option.value);setManualSelection(previous=>retainPlotSelectionOrder(previous,selected,visible));}}>
            {manualOptions.map(item => <option key={`${refKey(item.reference)}:${item.index}`} value={refKey(item.reference)}>{seriesLabel(item.definition, item.reference)} · {item.reference.telemetryId} [{item.definition.subsystem ?? item.reference.packetId}]</option>)}
          </select>
          <button onClick={addManualSelection}>应用选择的 {manualSelection.length} 项</button>
          {!!selectedDefinitions.length&&<small>当前顺序：{selectedDefinitions.map(item=>item.reference.telemetryId).join(' → ')}</small>}
          <small>XY 按选择顺序使用第 1 项作为 X，后续项作为 Y；XYZ 依次使用 X、Y、Z。时间图可选择多条曲线。</small>
        </section>}
        {settingsTab === 'curves' && <section aria-label="曲线和图例">
          {curveControls.length ? curveControls : <p className="vtm-muted">尚未添加绘图变量。</p>}
          <label><input type="checkbox" aria-label="显示图例" checked={settings.showLegend} onChange={event => updateSettings(current => { current.showLegend = event.target.checked; return current; })}/>显示图例</label>
        </section>}
        {settingsTab === 'advanced' && <section aria-label="坐标、辅助线与模板">
          <h3>当前型号模板</h3>
          <label>模板名称<input aria-label="图表模板名称" value={templateName} onChange={event => setTemplateName(event.target.value)} placeholder="如：温度与压力"/></label>
          <button disabled={!templateName.trim() || !onSaveTemplates || !references.length} onClick={() => void saveTemplate()}>{templates.some(item => item.name.toLocaleLowerCase() === templateName.trim().toLocaleLowerCase()) ? '更新同名模板' : '保存模板'}</button>
          <div className="vtm-plot-template-actions">
            <select aria-label="已保存图表模板" value={selectedTemplate} onChange={event => {
              if (event.target.value) applyTemplate(event.target.value);
            }}>
              <option value="">选择模板…</option>
              {templates.map(template => <option key={template.id} value={template.id}>{template.name}</option>)}
            </select>
            <button disabled={!selectedTemplate || !onSaveTemplates} onClick={() => void removeTemplate()}>删除模板</button>
          </div>
          <h3>坐标范围</h3>
          <button onClick={resetView}>恢复自动范围</button>
          {type !== 'xyz' && axisControl('x', type === 'time' || type === 'step' ? '时间轴' : 'X 轴')}
          {type === 'xyz' ? <>{axisControl('x', 'X 轴')}{axisControl('y', 'Y 轴')}{axisControl('z', 'Z 轴')}</> : type === 'xy' ? <>{axisControl('y', 'Y 轴')}{settings.series.some(series => series.axis === 'right') && axisControl('right', 'Y 右轴')}</> : <>{axisControl('left', yAxisLabel('left'))}{settings.series.some(series => series.axis === 'right') && axisControl('right', yAxisLabel('right'))}</>}
          {type !== 'xyz' && <div className="vtm-plot-guide-controls"><strong>辅助线</strong><button disabled={!hover} onClick={() => addGuide('x')}>在指针位置添加竖线</button><button disabled={!hover} onClick={() => addGuide(type === 'xy' ? 'y' : 'left')}>在指针位置添加横线</button><button disabled={!settings.referenceLines.length} onClick={() => updateSettings(current => { current.referenceLines = []; return current; })}>清除全部</button>{settings.referenceLines.map(line => <button key={line.id} onClick={() => removeGuide(line.id)} title="删除辅助线">{line.label} ×</button>)}</div>}
        </section>}
      </div>
      {settingsOpen && error && <div role="alert" className="vtm-error">{error}</div>}
      {settingsOpen && notice && <div role="status" className="vtm-notice">{notice}</div>}
      {containsUnsafeInteger && <div className="vtm-muted">超出安全绘图范围的 UInt64 在图例中显示精确原始值。</div>}
    </dialog>

    <FloatingMessages>
      {!settingsOpen && <FloatingMessage text={error} tone="error" dismiss={() => setError('')}/>}
      {!settingsOpen && <FloatingMessage text={notice} timeout={5000} dismiss={() => setNotice('')}/>}
    </FloatingMessages>
    <svg ref={svg} viewBox={`0 0 ${SVG.width} ${SVG.height}`} role="img" aria-label={`实时 ${type === 'step' ? '阶梯' : type.toUpperCase()} 图`} className="vtm-plot-canvas"
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp} onPointerLeave={() => { if (!drag.current) setHover(undefined); }} onWheel={onWheel} onContextMenu={event => event.preventDefault()}>
      {type === 'xyz' ? <>
        <path d={linePath(project3D([{ x: xRange[0], y: leftRange[0], z: zRange[0] }, { x: xRange[1], y: leftRange[0], z: zRange[0] }], projectedRanges, settings.view3d, projectedExtent).filter(Boolean) as PlotPoint[], 'line')} stroke="#72839a" fill="none"/>
        <path d={linePath(project3D([{ x: xRange[0], y: leftRange[0], z: zRange[0] }, { x: xRange[0], y: leftRange[1], z: zRange[0] }], projectedRanges, settings.view3d, projectedExtent).filter(Boolean) as PlotPoint[], 'line')} stroke="#72839a" fill="none"/>
        <path d={linePath(project3D([{ x: xRange[0], y: leftRange[0], z: zRange[0] }, { x: xRange[0], y: leftRange[0], z: zRange[1] }], projectedRanges, settings.view3d, projectedExtent).filter(Boolean) as PlotPoint[], 'line')} stroke="#72839a" fill="none"/>
        {settings.series[0]?.visible !== false && <path d={linePath(xyzPoints, 'line')} stroke={settings.series[0]?.color ?? PLOT_COLORS[0]} strokeWidth="2.2" fill="none"/>}
        {settings.series[0]?.visible !== false && xyzPoints.map((point, index) => point && index % Math.max(1, Math.floor(xyzPoints.length / 24)) === 0 ? <circle key={index} cx={point.x} cy={point.y} r="2.5" fill={settings.series[0]?.color ?? PLOT_COLORS[0]}/> : null)}
        <text x={plotEndX - 28} y={plotEndY - 8}>{definitionName(definitionByKey.get(refKey(references[0]!)), references[0])}</text>
        <text x={SVG.x + 8} y={SVG.y + 16}>{definitionName(definitionByKey.get(refKey(references[1]!)), references[1])}</text>
        <text x={SVG.x + 10} y={SVG.y + 35}>{definitionName(definitionByKey.get(refKey(references[2]!)), references[2])}</text>
        <text x={SVG.x} y={SVG.height - 12}>拖动旋转 · 滚轮缩放</text>
      </> : <>
        {ticksY.map(tick => <g key={`yg-${tick}`}><path d={`M${SVG.x} ${screenY(tick)}H${plotEndX}`} stroke="#667487" strokeOpacity=".28" strokeDasharray="3 4"/><text x={SVG.x - 7} y={screenY(tick) + 4} textAnchor="end" fill="#91a0b3" fontSize="11">{numberText(tick)}</text></g>)}
        {settings.series.some(series => series.axis === 'right') && ticksRight.map(tick => <text key={`yr-${tick}`} x={plotEndX + 8} y={screenY(tick, rightRange) + 4} fill="#91a0b3" fontSize="11">{numberText(tick)}</text>)}
        {ticksX.map(tick => <g key={`xg-${tick}`}><path d={`M${screenX(tick)} ${SVG.y}V${plotEndY}`} stroke="#667487" strokeOpacity=".18" strokeDasharray="3 4"/><text x={screenX(tick)} y={plotEndY + 17} textAnchor="middle" fill="#91a0b3" fontSize="11">{type === 'time' || type === 'step' ? timeText(tick,!!page) : numberText(tick)}</text></g>)}
        <path d={`M${SVG.x} ${SVG.y}V${plotEndY}H${plotEndX}`} stroke="#91a0b3" fill="none"/>
        {lineGroups.map(({ series, path }) => <path key={refKey(series.reference)} d={path} fill="none" stroke={series.color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round"/>)}
        {settings.referenceLines.map(line => {
          const isX = line.axis === 'x', axisRange = isX ? xRange : line.axis === 'right' ? rightRange : leftRange;
          const isVisible = line.value >= axisRange[0] && line.value <= axisRange[1];
          if (!isVisible) return null;
          const coordinate = isX ? screenX(line.value) : screenY(line.value, axisRange);
          return <g key={line.id} data-guide-id={line.id} style={{ cursor: 'grab' }}><path d={isX ? `M${coordinate} ${SVG.y}V${plotEndY}` : `M${SVG.x} ${coordinate}H${plotEndX}`} stroke="#f7dd71" strokeDasharray="6 4" strokeWidth="1.4"/><text x={isX ? coordinate + 4 : SVG.x + 5} y={isX ? SVG.y + 12 : coordinate - 4} fill="#f7dd71" fontSize="10">{line.label}</text></g>;
        })}
        {hover && hover.x >= SVG.x && hover.x <= plotEndX && hover.y >= SVG.y && hover.y <= plotEndY && <g className="vtm-crosshair" pointerEvents="none"><path d={`M${hover.x} ${SVG.y}V${plotEndY}M${SVG.x} ${hover.y}H${plotEndX}`} stroke="#e8edf688" strokeDasharray="3 3"/><rect x={Math.min(hover.x + 6, plotEndX - 145)} y={Math.max(SVG.y + 3, hover.y - 35)} width="138" height="30" rx="3" fill="#161b22dd"/><text x={Math.min(hover.x + 11, plotEndX - 140)} y={Math.max(SVG.y + 16, hover.y - 22)} fill="#dce4ec" fontSize="10">{type === 'time' || type === 'step' ? fullTimeText(hover.dataX,!!page) : `X ${numberText(hover.dataX)}`}</text><text x={Math.min(hover.x + 11, plotEndX - 140)} y={Math.max(SVG.y + 29, hover.y - 9)} fill="#dce4ec" fontSize="10">{yLabel}: {numberText(hover.dataY)}</text></g>}
        <text x={SVG.x + SVG.widthPlot / 2} y={SVG.height - 8} textAnchor="middle" fill="#a4b1c1" fontSize="11">{xLabel}</text>
        <text x="15" y={SVG.y + SVG.heightPlot / 2} transform={`rotate(-90 15 ${SVG.y + SVG.heightPlot / 2})`} textAnchor="middle" fill="#a4b1c1" fontSize="11">{yLabel}</text>
        {type === 'xy' && <text x={plotEndX} y={SVG.y - 8} textAnchor="end" fill="#8998aa" fontSize="10">左键指针读值 · Shift + 拖动平移 · 滚轮缩放</text>}
      </>}
    </svg>

    {settings.showLegend && visibleLegendSeries.length > 0 && type !== 'xyz' && <div className="vtm-legend" aria-label="图例" style={legendStyle} {...legendGestures}>
      {visibleLegendSeries.map(series => {
        const latest = [...samples].reverse().find(sample => Number.isFinite(valueAt(sample, series.reference)));
        const definition = definitionByKey.get(refKey(series.reference));
        const exactRaw = String(state.values[refKey(series.reference)]?.rawInteger ?? '');
        const label = seriesLabel(definition, series.reference);
        const value = unsafeIntegerRaw(state.values[refKey(series.reference)])
          ? exactRaw : latest ? numberText(valueAt(latest, series.reference)!) : '—';
        return <button key={refKey(series.reference)} type="button" className="vtm-legend-entry"
          aria-pressed={series.visible} title={`${label} (${series.reference.telemetryId}) · ${value}`}
          onClick={() => toggleSeries(plotReferenceKey(series.reference))}>
          <i style={{ background: series.color }}/><span>{label}</span><small>{value}</small>
        </button>;
      })}
    </div>}
    {settings.showLegend && type === 'xyz' && <div className="vtm-legend" aria-label="图例" style={legendStyle} {...legendGestures}><button aria-pressed={settings.series[0]?.visible ?? true} onClick={() => { const first = settings.series[0]; if (first) toggleSeries(plotReferenceKey(first.reference)); }}><i style={{ background: settings.series[0]?.color, width: 16, height: 3, display: 'inline-block' }}/>三维轨迹 {settings.view3d.azimuth.toFixed(0)}° / {settings.view3d.elevation.toFixed(0)}° · 缩放 {settings.view3d.zoom.toFixed(2)}x</button></div>}
    {!samples.length && <span className="vtm-plot-empty">等待实时样本</span>}
  </section>;
}
