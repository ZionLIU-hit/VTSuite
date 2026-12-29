import { OptionSearch } from './option-search.js';
import { useColumnSizing } from './column-sizing.js';
import { LivePlotLabels, livePlotState, type LiveLabelMenu, type LiveLabelTarget, type LiveReading } from './live-plot-labels.js';
import { formatCalloutValue } from './plot-callout.js';
import { formatReceiveTime } from './plot-clock.js';
import { FloatingMessage, FloatingMessages } from '../../vtsuite-library-ui/src/floating-messages.js';
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { identity, indexDefinitions, refKey, type Definition, type Page, type PlotSample as StatePlotSample, type Reference, type TmState, type TelemetryController } from './controller.js';
import { telemetrySearch } from './telemetry-search.js';
import {
  PLOT_COLORS, createPlotTemplate, defaultPlotSettings, exportVtmPlotTemplate, findNearestPlotPoint, finiteExtent, importVtmPlotTemplate, isolatedPlotPoints, linePath, niceTicks,
  movePlotSeries, panRange, plotReferenceKey, plotSampleValue, project3D, resolveRange, restorePlotPanel, restorePlotSettings, scalePoint, resizePlotPanels, updatePlotPanelSettings, plotWorkspaceReferences,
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
const liveTickClock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const liveTickClockMs = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, hourCycle: 'h23' });
function timeText(value: number, relative: boolean, showMilliseconds: boolean) {
  if (!Number.isFinite(value)) return '—';
  if (relative) return `${numberText(value / 1000)} s`;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? (showMilliseconds ? liveTickClockMs : liveTickClock).format(date) : '—';
}

function LivePlotSwatch({ color, width, pattern = 'solid' }: {
  color: string; width: number; pattern?: PlotSettings['series'][number]['linePattern'];
}) {
  return <svg className="vtm-plot-swatch" width="18" height="12" viewBox="0 0 18 12" aria-hidden="true">
    <path d="M1 6H17" stroke={color} strokeWidth={Math.min(8, Math.max(1, width))} strokeDasharray={dashForPattern(pattern)} strokeLinecap="round"/>
  </svg>;
}
const sameRefs = (a: Reference[], b: Reference[]) => a.length === b.length && a.every((ref, index) => plotReferenceKey(ref) === plotReferenceKey(b[index]!));
const withAxis = (axis: AxisRange, range: [number, number]): AxisRange => ({ ...axis, automatic: false, min: range[0], max: range[1] });
const dashForPattern=(pattern:PlotSettings['series'][number]['linePattern'])=>pattern==='dash'?'8 4':pattern==='dash-dot'?'7 3 1 3':pattern==='dot'?'2 3':undefined;
function definitionName(value?: Definition, reference?: Reference) {
  return String(value?.name ?? value?.displayName ?? reference?.telemetryId ?? '遥测');
}

function labelWithId(name: string, reference: Reference) {
  return !name || name === reference.telemetryId ? reference.telemetryId : name + ' · ' + reference.telemetryId;
}

function plotSettingsForType(current: PlotSettings, type: PlotType): PlotSettings {
  const next = defaultPlotSettings(type, current.references);
  next.axes = structuredClone(current.axes);
  next.view3d = { ...current.view3d };
  next.showLegend = current.showLegend;
  next.legend = {...current.legend};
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
  const [panels,setPanels]=useState<PlotPanelState[]>(()=>savedPanels?.length?savedPanels.map(restorePlotPanel):[{id:'panel-1',settings:restorePlotSettings(legacySettings,legacySettings?.references??page?.references??[],legacySettings?.type??'time')}]);
  const [layout,setLayout]=useState<PlotWorkspaceLayout>(()=>page?.layout?.plotLayout??{rows:1,columns:1});
  const [selectedPanelId,setSelectedPanelId]=useState(()=>savedPanels?.[0]?.id??'panel-1');
  const [settingsRequest, setSettingsRequest] = useState({ panelId: '', sequence: 0 });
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
  const externalPanels=savedPanels?.length?savedPanels.map(restorePlotPanel):[{id:'panel-1',settings:restorePlotSettings(legacySettings,legacySettings?.references??page?.references??[],legacySettings?.type??'time')}];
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
  const moveSeries=(sourcePanelId:string,reference:Reference,targetPanelId:string)=>setPanels(current=>movePlotSeries(current,sourcePanelId,reference,targetPanelId));
  const activePanel=panels.find(panel=>panel.id===selectedPanelId)??panels[0];
  const fitAll=()=>setPanels(current=>current.map(panel=>{
    const settings=structuredClone(panel.settings);
    for(const axis of ['x','left','right','y','z'] as const)settings.axes[axis]={automatic:true,label:settings.axes[axis].label};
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
      <button className="vtm-toggle-action" aria-pressed={!!page.layout?.paused}
        onClick={() => void withSavedSettings(savedPage => controller.setPlotPaused(savedPage, !savedPage.layout?.paused))}>
        {page.layout?.paused ? '恢复本图' : '暂停本图'}
      </button>
      <button onClick={() => controller.clearPlotPage(page.id)}>清空</button>
      <button onClick={fitAll}>适应全图</button>
      <button className="vtm-emphasis-action" disabled={!activePanel} onClick={() => {
        if (activePanel) setSettingsRequest(previous => ({ panelId: activePanel.id, sequence: previous.sequence + 1 }));
      }}>曲线设置</button>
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
      <LivePlotPanel {...props} panelId={panel.id} panelIndex={index}
        panelOptions={panels.slice(0,layout.rows*layout.columns).map((item,panelIndex)=>({id:item.id,label:`子图 ${panelIndex+1}`,type:item.settings.type,references:item.settings.references}))}
        selectedPanel={panel.id===activePanel?.id} settingsRequest={panel.id===settingsRequest.panelId ? settingsRequest.sequence : 0}
        settingsOverride={panel.settings} onSettingsChange={changePanel} onMoveSeries={moveSeries}/>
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
  panelIndex?: number;
  panelOptions?: {id:string;label:string;type:PlotType;references:Reference[]}[];
  selectedPanel?: boolean;
  settingsRequest?: number;
  settingsOverride?: PlotSettings;
  onSettingsChange?: (panelId: string, update: React.SetStateAction<PlotSettings>) => void;
  onMoveSeries?: (sourcePanelId:string,reference:Reference,targetPanelId:string)=>void;
  templates?: PlotTemplate[];
  onSaveTemplates?: (templates: PlotTemplate[]) => Promise<boolean | void>;
  onClose?: () => void;
}
interface HoverPoint { x: number; y: number; dataX: number; dataY: number }
interface LivePlotPlottedPoint extends PlotPoint {
  dataX: number;
  dataY: number;
  dataZ?: number;
  sample: StatePlotSample;
}
interface LivePlotHit extends LiveLabelTarget {
  x: number;
  y: number;
  dataX: number;
  dataY: number;
  dataZ?: number;
}
interface DragState { pointerId: number; x: number; y: number; ranges: Record<PlotAxis, [number, number]>; mode: 'pan' | 'rotate' | 'guide'; view: PlotSettings['view3d']; guideId?: string }

function LivePlotPanel({ state, controller, page, panelId, panelIndex, panelOptions = [], selectedPanel, settingsRequest = 0, settingsOverride, onSettingsChange, onMoveSeries, templates = [], onSaveTemplates, onClose }: LivePlotProps) {
  const seriesColumns = ['启用','遥测','子图','标签','显示值','Y 轴','线型 / 连接','颜色','线宽'].map((label,i) =>
    ({label,key:String(i),width:[36,130,76,110,84,65,140,116,70][i]}));
  const seriesSizing = useColumnSizing(seriesColumns, 'plotSeriesColumnWidths');
  const seriesLayout: React.CSSProperties | undefined = seriesSizing.fixed
    ? { gridTemplateColumns: seriesSizing.widths.map(w => w + 'px').join(' '), width:'max-content' } : undefined;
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
  const [curveSelectionOpen, setCurveSelectionOpen] = useState(false);
  const [manualSelection, setManualSelection] = useState<string[]>(() => settings.references.map(refKey));
  const [templateName, setTemplateName] = useState('');
  const [selectedTemplate, setSelectedTemplate] = useState('');
  const [hover, setHover] = useState<HoverPoint>();
  const [hoverHit, setHoverHit] = useState<LivePlotHit>();
  const [selectedHit, setSelectedHit] = useState<LivePlotHit>();
  const [labelMenu, setLabelMenu] = useState<LiveLabelMenu>();
  const contextStart = useRef<{ x: number; y: number }>();
  const pointerDownHit = useRef<{ x: number; y: number; hit?: LivePlotHit; guide?: boolean }>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const svg = useRef<SVGSVGElement>(null);
  const [canvas, setCanvas] = useState({ width: 960, height: 500 });
  useLayoutEffect(() => {
    const element = svg.current;
    if (!element) return;
    const measure = ({width,height}: DOMRectReadOnly) => {
      if (width > 0 && height > 0) {
        setCanvas(previous => previous.width === width && previous.height === height ? previous : { width, height });
      }
    };
    measure(element.getBoundingClientRect());
    const observer = new ResizeObserver(([entry]) => measure(entry.contentRect));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const settingsDialog = useRef<HTMLDialogElement>(null);
  const curveSelectionDialog=useRef<HTMLDialogElement>(null);
  const plotExtrasDialog=useRef<HTMLDialogElement>(null);
  const [settingsTab, setSettingsTab] = useState<'curves' | 'axes'>('curves');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const lastSettingsRequest = useRef(settingsRequest);
  const drag = useRef<DragState>();
  const legendDrag = useRef<{ x: number; y: number; boxWidth:number; boxHeight:number; leftPercent:number; topPercent:number; layout: PlotSettings['legend']; moved: boolean }>();
  const legendResize = useRef<{x:number;y:number;width:number;height:number;rectWidth:number;rectHeight:number;leftPercent:number;topPercent:number}>();
  const settingsWindowDrag=useRef<{x:number;y:number;left:number;top:number;width:number;height:number}>();
  const preventLegendClick = useRef(false);

  const beginSettingsWindowDrag=(event:React.PointerEvent<HTMLElement>)=>{
    if(event.button!==0||(event.target as HTMLElement).closest('button'))return;
    const dialog=settingsDialog.current,rect=dialog?.getBoundingClientRect();if(!dialog||!rect)return;
    settingsWindowDrag.current={x:event.clientX,y:event.clientY,left:rect.left,top:rect.top,width:rect.width,height:rect.height};
    event.currentTarget.setPointerCapture(event.pointerId);event.preventDefault();
  };
  const moveSettingsWindowDrag=(event:React.PointerEvent<HTMLElement>)=>{
    const start=settingsWindowDrag.current,dialog=settingsDialog.current;if(!start||!dialog||!event.buttons)return;
    dialog.style.left=`${Math.max(8,Math.min(window.innerWidth-start.width-8,start.left+event.clientX-start.x))}px`;
    dialog.style.top=`${Math.max(8,Math.min(window.innerHeight-start.height-8,start.top+event.clientY-start.y))}px`;
    dialog.style.right='auto';
  };

  useEffect(()=>{
    if(lastSettingsRequest.current===settingsRequest)return;
    lastSettingsRequest.current=settingsRequest;
    if(settingsRequest>0&&!settingsDialog.current?.open){
      setSettingsOpen(true);
      settingsDialog.current?.show();
    }
  },[settingsRequest]);

  useEffect(() => {
    if (panelId && !selectedPanel) settingsDialog.current?.close();
  }, [panelId, selectedPanel]);

  useEffect(() => {
    settingsDialog.current?.close();
    curveSelectionDialog.current?.close();
    plotExtrasDialog.current?.close();
    const restored = restorePlotSettings(settingsOverride ?? page?.layout?.plotSettings ?? safeGet(state.modelId), settingsOverride?.references ?? page?.layout?.plotSettings?.references ?? state.plotReferences, settingsOverride?.type ?? page?.layout?.plotSettings?.type ?? state.plotType);
    if (!settingsOverride) setLocalSettings(restored);
    setManualSelection(restored.references.map(refKey));
    setHover(undefined);
    setHoverHit(undefined);
    setSelectedHit(undefined);
  }, [state.modelId, page?.id,panelId]);
  const referenceSignature=settings.references.map(refKey).join('|');
  useEffect(()=>setManualSelection(settings.references.map(refKey)),[referenceSignature]);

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
  const definitionByKey = useMemo(() => {
    const index = indexDefinitions(state.definitions);
    for (const item of definitions) index.set(refKey(item.reference), item.definition);
    return index;
  }, [definitions, state.definitions]);
  const samples = (page ? state.plotStreams[page.id]?.samples ?? [] : state.plotSamples) as StatePlotSample[];
  const references = settings.references;
  const type = settings.type;
  const labelScope = JSON.stringify([state.modelId, page?.id, panelId, type, references.map(refKey)]);
  useEffect(() => {
    setHoverHit(undefined);
    setSelectedHit(undefined);
    setLabelMenu(undefined);
  }, [labelScope]);
  useEffect(() => {
    if (hoverHit && !samples.includes(hoverHit.sample)) setHoverHit(undefined);
    if (selectedHit && !samples.includes(selectedHit.sample)) setSelectedHit(undefined);
    if (labelMenu?.target && !samples.includes(labelMenu.target.sample)) setLabelMenu(undefined);
  }, [samples[0]]);
  const xReference = references[0];
  const xySeries = type === 'xy' ? settings.series.filter(series => plotReferenceKey(series.reference) !== plotReferenceKey(xReference!)) : settings.series;
  const visibleLines = type === 'xy' ? xySeries.filter(series => series.visible) : settings.series.filter(series => series.visible);
  const valueAt = (sample: StatePlotSample, reference?: Reference, valueMode: 'decoded'|'raw' = 'decoded') => reference ? plotSampleValue(sample,reference,valueMode) : undefined;

  const axisSeries = references.slice(0, 3).map(ref => settings.series.find(s => refKey(s.reference) === refKey(ref)));
  const xValues = type === 'time' || type === 'step' ? samples.map(sample => sample.time)
    : samples.map(sample => valueAt(sample, xReference, axisSeries[0]?.valueMode)).filter((value): value is number => Number.isFinite(value));
  const yValuesForAxis = (axis: 'left' | 'right') => type === 'xyz'
    ? references[1] ? samples.map(sample => valueAt(sample, references[1],axisSeries[1]?.valueMode)).filter((value): value is number => Number.isFinite(value)) : []
    : (type === 'xy' ? xySeries : settings.series)
      .filter(series => series.visible && series.axis === axis)
      .flatMap(series => samples.map(sample => valueAt(sample, series.reference,series.valueMode)).filter((value): value is number => Number.isFinite(value)));
  const zValues = type === 'xyz' && references.length >= 3 ? samples.map(sample => valueAt(sample, references[2],axisSeries[2]?.valueMode)).filter((value): value is number => Number.isFinite(value)) : [];
  const xRange = resolveRange(settings.axes.x, xValues, type === 'time' || type === 'step' ? [Date.now() - 60_000, Date.now()] : [0, 1]);
  const leftRange = resolveRange(type === 'xyz' || type === 'xy' ? settings.axes.y : settings.axes.left, yValuesForAxis('left'), [0, 1]);
  const rightRange = resolveRange(settings.axes.right, yValuesForAxis('right'), leftRange);
  const zRange = resolveRange(settings.axes.z, zValues, [0, 1]);
  const showRightAxis = settings.series.some(series => series.axis === 'right');
  const ticksY = niceTicks(leftRange);
  const ticksRight = showRightAxis ? niceTicks(rightRange) : [];
  const tickGutter = (ticks: number[]) => Math.max(62, 32 + 9 * Math.max(0, ...ticks.map(tick => numberText(tick).length)));
  const leftGutter = type === 'xyz' ? 24 : tickGutter(ticksY);
  const rightGutter = type === 'xyz' ? 24 : showRightAxis ? tickGutter(ticksRight) : 18;
  const gutterScale = Math.min(1, Math.max(0, canvas.width - 55) / (leftGutter + rightGutter));
  const SVG = {
    ...canvas, x: leftGutter * gutterScale, y: 24,
    widthPlot: Math.max(1, canvas.width - (leftGutter + rightGutter) * gutterScale),
    heightPlot: Math.max(1, canvas.height - 74),
  };
  const valueRange = leftRange;
  const plotEndX = SVG.x + SVG.widthPlot, plotEndY = SVG.y + SVG.heightPlot;
  const screenX = (value: number) => scalePoint(value, xRange, [SVG.x, plotEndX]);
  const screenY = (value: number, range = valueRange) => scalePoint(value, range, [SVG.y, plotEndY], true);
  const projectedRanges = { x: xRange, y: leftRange, z: zRange };
  const projectedExtent = { x: SVG.x, y: SVG.y, width: SVG.widthPlot, height: SVG.heightPlot };
  const xyzInputs: (PlotPoint3D | null)[] = type !== 'xyz' ? [] : samples.map(sample => {
    if (references.length < 3) return null;
    const [x, y, z] = references.map((reference, i) => valueAt(sample, reference, axisSeries[i]?.valueMode));
    return [x, y, z].every(value => Number.isFinite(value)) ? { x: x!, y: y!, z: z! } : null;
  });
  const xyzPoints = type === 'xyz' ? project3D(xyzInputs, projectedRanges, settings.view3d, projectedExtent) : [];

  const lineGroups = (type === 'xyz' ? [] : visibleLines).map(series => {
    const range = series.axis === 'right' ? rightRange : leftRange;
    const points: (LivePlotPlottedPoint | null)[] = [];
    for(const sample of samples){
      if(sample.gapBefore)points.push(null);
      const y=valueAt(sample,series.reference,series.valueMode);
      if((type==='time'||type==='step')&&!Number.isFinite(y)&&sample.quality[refKey(series.reference)]===undefined){if(series.valueMode==='raw')points.push(null);continue;}
      const x=type==='time'||type==='step'?sample.time:type==='xy'?valueAt(sample,xReference,axisSeries[0]?.valueMode):undefined;
      if(!Number.isFinite(x)||!Number.isFinite(y)){points.push(null);continue;}
      points.push({
        x:screenX(x!),
        y:screenY(y!,range),
        dataX:x!,
        dataY:y!,
        sample,
      });
    }
    const plotted = points.filter((point): point is LivePlotPlottedPoint => point !== null);
    const monotonicX = (type === 'time' || type === 'step')
      && plotted.every((point, index) => index === 0 || point.x >= plotted[index - 1]!.x);
    return {
      series,
      path: linePath(points, series.style),
      plotted,
      isolated: isolatedPlotPoints(points),
      monotonicX,
    };
  });
  const xyzPlotted: LivePlotPlottedPoint[] = type === 'xyz' && settings.series[0]?.visible !== false
    ? xyzPoints.flatMap((point, index) => {
        const input = xyzInputs[index];
        const sample = samples[index];
        if (!point || !input || !sample || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return [];
        return [{ x: point.x, y: point.y, dataX: input.x, dataY: input.y, dataZ: input.z, sample }];
      })
    : [];
  const xyzIsolated = type === 'xyz' && settings.series[0]?.visible !== false ? isolatedPlotPoints(xyzPoints) : [];
  const isTimePlot = type === 'time' || type === 'step';
  const tickMilliseconds = isTimePlot && !page && xRange[1] - xRange[0] < 10000;
  const tickLabelX = (tick: number) => isTimePlot ? timeText(tick, !!page, tickMilliseconds) : numberText(tick);
  const tickSpacingX = Math.max(52, 14 + 9 * Math.max(tickLabelX(xRange[0]).length, tickLabelX(xRange[1]).length));
  const xTickCandidates = niceTicks(xRange, Math.max(2, Math.min(6, Math.floor(SVG.widthPlot / tickSpacingX) + 1)));
  // End labels point inwards; reserve room for them on narrow split panes.
  const tickSet = xTickCandidates.length > 1 ? xTickCandidates : xRange;
  const firstX = screenX(tickSet[0]), lastX = screenX(tickSet[tickSet.length-1]);
  const ticksX = lastX-firstX < tickSpacingX*2 ? [tickSet[0]]
    : tickSet.filter((tick,i) => !i || i===tickSet.length-1 ||
      (screenX(tick)-firstX >= tickSpacingX*1.45 && lastX-screenX(tick) >= tickSpacingX*1.45));
  const manualOptions = useMemo(() => {
    if (!curveSelectionOpen) return [];
    if (!manualQuery.trim()) return definitions;
    const matches = telemetrySearch(manualQuery);
    return definitions.filter(item => matches(item.definition));
  }, [curveSelectionOpen, definitions, manualQuery]);
  // Only saved plots qualify duplicate names. Sample lookups always retain
  // the full protocol, packet and telemetry identity.
  const savedLabels = useMemo(() => {
    if (!page?.saved) return;
    const sources = state.protocol?.setMetadata?.sources ?? state.protocol?.protocol?.sources ?? [];
    const sourceNames = new Map<string, string>(sources.map((source: Definition) =>
      [source.sourceId, source.groupName || source.displayName || source.sourceId]));
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const item of definitions) {
      const name = definitionName(item.definition, item.reference);
      if (seen.has(name)) duplicates.add(name);
      seen.add(name);
    }
    return { sourceNames, duplicates };
  }, [page?.saved, definitions, state.protocol]);
  const seriesLabel = (definition: Definition | undefined, reference: Reference, series?: PlotSettings['series'][number]) => {
    if (series?.label?.trim()) return series.label.trim();
    const name = definitionName(definition, reference);
    if (!savedLabels?.duplicates.has(name)) return name;
    return [savedLabels.sourceNames.get(reference.sourceId) ?? reference.sourceId, definition?.subsystem || reference.packetId, name].filter(Boolean).join(' · ');
  };
  const variableLabel = (reference: Reference) =>
    labelWithId(seriesLabel(definitionByKey.get(refKey(reference)), reference), reference);
  const firstOption = manualOptions[0];
  const optionLabel = (item: typeof definitions[number]) => {
    const name = labelWithId(seriesLabel(item.definition, item.reference), item.reference);
    return savedLabels ? name + ' [' + (item.definition.subsystem ?? item.reference.packetId) + ']' : name;
  };
  // Live samples change every frame. Reuse the option nodes until the search,
  // protocol or selection changes instead of rebuilding thousands per sample.
  const curveOptions = useMemo(() => <select aria-label="绘图遥测列表" multiple size={9}
    value={manualSelection} onChange={event => {
      const selected = Array.from(event.target.selectedOptions, option => option.value);
      const visible = Array.from(event.target.options, option => option.value);
      setManualSelection(previous => retainPlotSelectionOrder(previous, selected, visible));
    }}>
    {manualOptions.map(item => <option key={`${refKey(item.reference)}:${item.index}`} value={refKey(item.reference)}>
      {optionLabel(item)}
    </option>)}
  </select>, [manualOptions, manualSelection, savedLabels]);
  const manualDefinitionsByKey=useMemo(()=>new Map(definitions.map(item=>[refKey(item.reference),item])),[definitions]);
  const selectedDefinitions = manualSelection.flatMap(key=>{const item=manualDefinitionsByKey.get(key);return item?[item]:[];});
  const containsUnsafeInteger = page?.saved && references.some(reference => unsafeIntegerRaw(state.values[refKey(reference)]));

  const updateSettings = (fn: (value: PlotSettings) => PlotSettings) => setSettings(current => fn(structuredClone(current)));
  const updateAxis = (axis: PlotAxis, patch: Partial<AxisRange>) => updateSettings(current => {
    current.axes[axis] = { ...current.axes[axis], ...patch };
    return current;
  });
  const beginLegendDrag = (event: React.PointerEvent<HTMLElement>) => {
    if (event.button !== 0 || (event.target as HTMLElement).closest('.vtm-legend-resizer')) return;
    preventLegendClick.current = false;
    const legendRect=event.currentTarget.getBoundingClientRect();
    const containerRect=event.currentTarget.parentElement?.getBoundingClientRect();
    const leftPercent=containerRect?.width?(legendRect.left-containerRect.left)/containerRect.width*100:settings.legend.x;
    const topPercent=containerRect?.height?(legendRect.top-containerRect.top)/containerRect.height*100:settings.legend.y;
    legendDrag.current = { x: event.clientX, y: event.clientY, boxWidth:legendRect.width, boxHeight:legendRect.height,
      leftPercent,topPercent,layout: { ...settings.legend }, moved: false };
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
      const actualWidth=Math.min(100,start.boxWidth/rect.width*100),actualHeight=Math.min(100,start.boxHeight/rect.height*100);
      current.legend = { ...start.layout,positionMode:'free',x: Math.max(0, Math.min(100 - actualWidth, start.leftPercent + x / rect.width * 100)),
        y: Math.max(0, Math.min(100 - actualHeight, start.topPercent + y / rect.height * 100)) };
      return current;
    });
  };
  const beginLegendResize=(event:React.PointerEvent<HTMLButtonElement>)=>{
    event.preventDefault();event.stopPropagation();
    const legend=event.currentTarget.parentElement,container=legend?.parentElement;
    if(!legend||!container)return;
    const size=legend.getBoundingClientRect(),rect=container.getBoundingClientRect();
    if(!rect.width||!rect.height)return;
    legendResize.current={x:event.clientX,y:event.clientY,width:size.width,height:size.height,rectWidth:rect.width,rectHeight:rect.height,
      leftPercent:(size.left-rect.left)/rect.width*100,topPercent:(size.top-rect.top)/rect.height*100};
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const moveLegendResize=(event:React.PointerEvent<HTMLButtonElement>)=>{
    const start=legendResize.current;if(!start||!event.buttons)return;
    const maxWidth=start.rectWidth*(100-start.leftPercent)/100,maxHeight=start.rectHeight*(100-start.topPercent)/100;
    const width=Math.min(maxWidth,Math.max(Math.min(80,maxWidth),start.width+(event.clientX-start.x)));
    const height=Math.min(maxHeight,Math.max(Math.min(44,maxHeight),start.height+(event.clientY-start.y)));
    updateSettings(current=>{current.legend={...current.legend,positionMode:'free',x:start.leftPercent,y:start.topPercent,width:width/start.rectWidth*100,height:height/start.rectHeight*100,sizeMode:'manual'};return current;});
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
      next.legend = {...current.legend};
      next.referenceLines = structuredClone(current.referenceLines);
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
      if (await onSaveTemplates(next) === false) return;
      setTemplateName(''); setSelectedTemplate(template.id); setNotice(`模板“${cleanName}”已保存到当前型号。`); setError('');
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
  };
  const removeTemplate = async () => {
    if (!selectedTemplate || !onSaveTemplates) return;
    const template = templates.find(item => item.id === selectedTemplate);
    if (!template) return;
    try { if (await onSaveTemplates(templates.filter(item => item.id !== selectedTemplate)) === false) return; setSelectedTemplate(''); setNotice(`已删除模板“${template.name}”。`); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
  };
  const updateXyReferences=(nextReferences:Reference[])=>{
    if(type!=='xy'||nextReferences.length<2)return;
    const next=defaultPlotSettings('xy',nextReferences);
    next.axes=structuredClone(settings.axes);
    next.axes.x={automatic:true,label:settings.axes.x.label};next.axes.y={automatic:true,label:settings.axes.y.label};
    next.view3d={...settings.view3d};next.showLegend=settings.showLegend;next.legend={...settings.legend};
    next.referenceLines=structuredClone(settings.referenceLines);
    for(const item of next.series){const previous=settings.series.find(series=>plotReferenceKey(series.reference)===plotReferenceKey(item.reference));if(previous)Object.assign(item,previous,{reference:item.reference});}
    setSettings(next);
    setManualSelection(nextReferences.map(refKey));
    if(!panelId){
      if(page)void controller.updatePlotPage(page,{plotSettings:next,references:nextReferences});
      else controller.patch({plotReferences:nextReferences,plotSamples:[],plotType:'xy',page:'plot'});
    }
  };
  const swapXyVariables=()=>updateXyReferences([references[1]!,references[0]!,...references.slice(2)]);
  const selectXyVariable=(referenceKey:string)=>{
    const next=[...references],index=next.findIndex(reference=>plotReferenceKey(reference)===referenceKey);
    if(index<1)return;
    [next[0],next[index]]=[next[index]!,next[0]!];
    updateXyReferences(next);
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
  const colorControl=(label:string,color:string,onChange:(value:string)=>void)=><span className="vtm-plot-color-control" role="group" aria-label={`${label} 颜色`}>
    <input type="color" aria-label={`${label} 自定义颜色`} value={color} onChange={event=>onChange(event.target.value)}/>
    <select aria-label={`${label} 预置颜色`} value={PLOT_COLORS.includes(color)?color:''} onChange={event=>{if(event.target.value)onChange(event.target.value);}}>
      <option value="">预置色</option>{PLOT_COLORS.map((preset,index)=><option key={preset} value={preset}>{['青','橙','紫','绿','红','蓝','黄','青绿'][index]} · {preset}</option>)}
    </select>
  </span>;
  const addGuide = (axis: 'x' | 'left' | 'right' | 'y') => {
    if (!hover) return;
    const value = axis === 'x' ? hover.dataX : axis === 'right' ? hover.dataY : hover.dataY;
    const line: PlotReferenceLine = { id: `line-${Date.now().toString(36)}`, axis, value, label: `${axis.toUpperCase()} ${numberText(value)}` };
    updateSettings(current => { current.referenceLines.push(line); return current; });
  };
  const removeGuide = (id: string) => updateSettings(current => { current.referenceLines = current.referenceLines.filter(line => line.id !== id); return current; });
  const addManualSelection = () => applyReferences(selectedDefinitions.map(item => item.reference));
  const resetView = () => updateSettings(current => {
    for (const axis of ['x', 'left', 'right', 'y', 'z'] as const) current.axes[axis] = { automatic: true, label: current.axes[axis].label };
    current.view3d = { azimuth: 45, elevation: 28, zoom: 1 };
    return current;
  });

  const toSvgPoint = (event: React.PointerEvent<SVGSVGElement> | React.WheelEvent<SVGSVGElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    return { x: (event.clientX - box.left) / Math.max(box.width, 1) * SVG.width, y: (event.clientY - box.top) / Math.max(box.height, 1) * SVG.height };
  };
  const hitTestAtClient = (svgElement: SVGSVGElement, clientX: number, clientY: number): LivePlotHit | undefined => {
    const box = svgElement.getBoundingClientRect();
    const scaleX = box.width / Math.max(SVG.width, 1);
    const scaleY = box.height / Math.max(SVG.height, 1);
    const cursorX = (clientX - box.left) / Math.max(box.width, 1) * SVG.width;
    const cursorY = (clientY - box.top) / Math.max(box.height, 1) * SVG.height;
    if (cursorX < SVG.x || cursorX > plotEndX || cursorY < SVG.y || cursorY > plotEndY) return undefined;
    if (type === 'xyz') {
      const candidate = findNearestPlotPoint(xyzPlotted, cursorX, cursorY, scaleX, scaleY, { monotonicX: false });
      if (!candidate) return undefined;
      const point = candidate.point;
      return {
        seriesKey: 'xyz',
        sample: point.sample,
        x: point.x,
        y: point.y,
        dataX: point.dataX,
        dataY: point.dataY,
        dataZ: point.dataZ,
      };
    }
    let best: { series: PlotSettings['series'][number]; point: LivePlotPlottedPoint; distance: number } | undefined;
    for (const group of lineGroups) {
      const candidate = findNearestPlotPoint(group.plotted, cursorX, cursorY, scaleX, scaleY, { monotonicX: group.monotonicX });
      if (candidate && (!best || candidate.distance < best.distance)) {
        best = { series: group.series, point: candidate.point, distance: candidate.distance };
      }
    }
    if (!best) return undefined;
    const key = refKey(best.series.reference);
    return { seriesKey: key, sample: best.point.sample, x: best.point.x, y: best.point.y,
      dataX: best.point.dataX, dataY: best.point.dataY };
  };
  const trajectoryName = settings.series[0]?.label?.trim() || '三维轨迹';
  const resolveReading = ({ seriesKey, sample }: LiveLabelTarget): LiveReading | undefined => {
    const xyz = type === 'xyz';
    const series = xyz ? settings.series[0] : visibleLines.find(s => refKey(s.reference) === seriesKey);
    if (!series?.visible || xyz !== (seriesKey === 'xyz')) return;
    const read = (s?: PlotSettings['series'][number]) => s && valueAt(sample, s.reference, s.valueMode);
    const reading = (s: PlotSettings['series'][number], value: number) => {
      const key = refKey(s.reference);
      return livePlotState(sample, key, definitionByKey.get(key))
        ?? (s.valueMode === 'raw' ? sample.rawValues?.[key] ?? String(value) : String(value));
    };
    const dataX = isTimePlot ? sample.time : read(axisSeries[0]);
    const ySeries = xyz ? axisSeries[1] : series;
    const dataY = read(ySeries);
    if (dataX === undefined || dataY === undefined || !ySeries) return;
    const dataZ = xyz ? read(axisSeries[2]) : undefined;
    if (xyz && dataZ === undefined) return;
    const point = xyz ? project3D([{ x: dataX, y: dataY, z: dataZ! }], projectedRanges, settings.view3d, projectedExtent)[0]
      : { x: screenX(dataX), y: screenY(dataY, series.axis === 'right' ? rightRange : leftRange) };
    if (!point || point.x < SVG.x || point.x > plotEndX || point.y < SVG.y || point.y > plotEndY) return;
    const definition = definitionByKey.get(seriesKey);
    const unit = String(definition?.unit ?? '');
    const value = formatCalloutValue(reading(ySeries, dataY), 20, ySeries.valueMode === 'raw');
    return { ...point, name: xyz ? trajectoryName : seriesLabel(definition, series.reference, series),
      telemetryId: isTimePlot ? series.reference.telemetryId : undefined, color: series.color,
      timeText: formatReceiveTime(sample.timeNs, 3), unit: isTimePlot && unit.toLowerCase() !== 'code' ? unit : '',
      fullValueText: value.full, valueText: value.display, valueTruncated: value.truncated,
      paired: isTimePlot ? undefined : [reading(axisSeries[0]!, dataX), value.full, ...(xyz ? [reading(axisSeries[2]!, dataZ!)] : [])],
      pairedIds: isTimePlot ? undefined : [axisSeries[0]!.reference.telemetryId, ySeries.reference.telemetryId,
        ...(xyz ? [axisSeries[2]!.reference.telemetryId] : [])] };
  };
  const hoverReading = hoverHit && resolveReading(hoverHit);
  const selectedReading = selectedHit && resolveReading(selectedHit);
  const openLabelMenu = (event: React.MouseEvent<SVGSVGElement>) => {
    event.preventDefault();
    const start = contextStart.current;
    if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) >= 5) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const target = hitTestAtClient(event.currentTarget, event.clientX, event.clientY);
    setLabelMenu({ left: event.clientX - rect.left, top: event.clientY - rect.top, target });
  };
  const updateHover = (point: { x: number; y: number }, snapped?: LivePlotHit) => {
    if (snapped) {
      setHover({ x: snapped.x, y: snapped.y, dataX: snapped.dataX, dataY: snapped.dataY });
      return;
    }
    const xRatio = Math.min(1, Math.max(0, (point.x - SVG.x) / SVG.widthPlot));
    const yRatio = 1 - Math.min(1, Math.max(0, (point.y - SVG.y) / SVG.heightPlot));
    setHover({ x: point.x, y: point.y, dataX: xRange[0] + xRatio * (xRange[1] - xRange[0]), dataY: leftRange[0] + yRatio * (leftRange[1] - leftRange[0]) });
  };
  const onPointerDown = (event: React.PointerEvent<SVGSVGElement>) => {
    contextStart.current = event.button === 2 ? { x: event.clientX, y: event.clientY } : undefined;
    const guide = (event.target as SVGElement).closest?.('[data-guide-id]')?.getAttribute('data-guide-id');
    if (event.button === 0) {
      pointerDownHit.current = {
        x: event.clientX,
        y: event.clientY,
        hit: guide ? undefined : hitTestAtClient(event.currentTarget, event.clientX, event.clientY),
        guide: Boolean(guide),
      };
    }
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
      if (contextStart.current && Math.hypot(dx, dy) < 5) return;
      if (active.mode === 'guide' && active.guideId) {
        const point = toSvgPoint(event), xRatio = Math.min(1, Math.max(0, (point.x - SVG.x) / SVG.widthPlot));
        const yRatio = 1 - Math.min(1, Math.max(0, (point.y - SVG.y) / SVG.heightPlot));
        setHover({ x: point.x, y: point.y, dataX: xRange[0] + xRatio * (xRange[1] - xRange[0]), dataY: leftRange[0] + yRatio * (leftRange[1] - leftRange[0]) });
        setHoverHit(undefined);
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
        current.axes.x = withAxis(current.axes.x, nextX);
        if (type === 'xy') current.axes.y = withAxis(current.axes.y, panRange(active.ranges.y, -dy / (box?.height ?? SVG.height) * SVG.height, SVG.heightPlot));
        else {
          current.axes.left = withAxis(current.axes.left, panRange(active.ranges.left, -dy / (box?.height ?? SVG.height) * SVG.height, SVG.heightPlot));
          current.axes.right = withAxis(current.axes.right, panRange(active.ranges.right, -dy / (box?.height ?? SVG.height) * SVG.height, SVG.heightPlot));
        }
        return current;
      });
      return;
    }
    const snapped = hitTestAtClient(event.currentTarget, event.clientX, event.clientY);
    setHoverHit(snapped);
    updateHover(toSvgPoint(event), snapped);
  };
  const onPointerUp = (event: React.PointerEvent<SVGSVGElement>) => {
    const down = pointerDownHit.current;
    if (event.button === 0) pointerDownHit.current = undefined;
    const clickedCleanly = event.button === 0 && down !== undefined
      && !down.guide && Math.hypot(event.clientX - down.x, event.clientY - down.y) < 5;
    if (drag.current?.pointerId === event.pointerId) { drag.current = undefined; try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* The host may already release pointer capture. */ } }
    if (clickedCleanly) {
      setSelectedHit(down.hit ?? hitTestAtClient(event.currentTarget, event.clientX, event.clientY));
    }
  };
  const onWheel = (event: React.WheelEvent<SVGSVGElement>) => {
    event.preventDefault();
    const factor = Math.exp(-event.deltaY * 0.001), point = toSvgPoint(event);
    if (type === 'xyz') { updateSettings(current => { current.view3d.zoom = Math.min(10, Math.max(0.15, current.view3d.zoom * factor)); return current; }); return; }
    const ax = Math.min(1, Math.max(0, (point.x - SVG.x) / SVG.widthPlot));
    const ay = 1 - Math.min(1, Math.max(0, (point.y - SVG.y) / SVG.heightPlot));
    updateSettings(current => {
      current.axes.x = withAxis(current.axes.x, zoomRange(xRange, factor, ax));
      if (type === 'xy') current.axes.y = withAxis(current.axes.y, zoomRange(leftRange, factor, ay));
      else {
        current.axes.left = withAxis(current.axes.left, zoomRange(leftRange, factor, ay));
        current.axes.right = withAxis(current.axes.right, zoomRange(rightRange, factor, ay));
      }
      return current;
    });
  };

  const axisControl = (axis: PlotAxis, label: string) => <fieldset className="vtm-plot-axis" key={axis}>
    <legend>{label}</legend>
    <label>轴名称<input aria-label={`${label} 轴名称`} value={settings.axes[axis].label??''} onChange={event=>updateAxis(axis,{label:event.target.value})}/></label>
    <label><input aria-label={`${label} 自动范围`} type="checkbox" checked={settings.axes[axis].automatic} onChange={event => updateAxis(axis, { automatic: event.target.checked })}/>自动</label>
    <label>最小<input aria-label={`${label} 最小`} type="number" value={settings.axes[axis].min ?? ''} disabled={settings.axes[axis].automatic} onChange={event => updateAxis(axis, { automatic: false, min: event.target.value === '' ? undefined : Number(event.target.value) })}/></label>
    <label>最大<input aria-label={`${label} 最大`} type="number" value={settings.axes[axis].max ?? ''} disabled={settings.axes[axis].automatic} onChange={event => updateAxis(axis, { automatic: false, max: event.target.value === '' ? undefined : Number(event.target.value) })}/></label>
  </fieldset>;

  const yAxisLabel = (axis: 'left' | 'right') => axis === 'left' ? 'Y 左轴' : 'Y 右轴';
  const axisName = (reference: Reference | undefined) => {
    if (!reference) return '—';
    const definition = definitionByKey.get(refKey(reference));
    const unit = String(definition?.unit ?? '');
    return definitionName(definition, reference) + (unit && unit.toLowerCase() !== 'code' ? ' (' + unit + ')' : '');
  };
  const xLabel = settings.axes.x.label || (isTimePlot ? '时间' : axisName(references[0]));
  const yLabel = type === 'xyz' || type === 'xy' ? settings.axes.y.label || axisName(references[1]) : settings.axes.left.label || '工程值';

  // Only saved plots include live readings in their legend. Temporary plots
  // expose readings on the curve itself, without changing the legend width.
  const legendValue = (series: PlotSettings['series'][number], definition?: Definition) => {
    if (!page?.saved) return;
    const key = refKey(series.reference);
    for (let i = samples.length - 1; i >= 0; i--) {
      const sample = samples[i]!;
      const value = valueAt(sample, series.reference, series.valueMode);
      if (!Number.isFinite(value)) continue;
      const stateText = livePlotState(sample, key, definition);
      if (stateText !== undefined) return stateText;
      const raw = sample.rawValues?.[key];
      if (series.valueMode === 'raw' && raw !== undefined) return raw;
      if (unsafeIntegerRaw(state.values[key])) return String(state.values[key]?.rawInteger);
      return formatCalloutValue(String(value)).display;
    }
    return unsafeIntegerRaw(state.values[key]) ? String(state.values[key]?.rawInteger) : '—';
  };
  const visibleLegendSeries = settings.series.filter(series =>
    type !== 'xy' || plotReferenceKey(series.reference) !== plotReferenceKey(references[0]!));
  const { x, y, width, height } = settings.legend;
  const legendStyle:React.CSSProperties = { ...(settings.legend.positionMode==='right'?{left:'auto',right:'4%'}:{left:`${x}%`,right:'auto'}),top:`${y}%`,resize:'none',...(settings.legend.sizeMode==='manual'?{width:`${width}%`,height:`${height}%`}:{maxWidth:settings.legend.positionMode==='right'?`min(86%, max(240px, ${width}%))`:`min(${100-x}%, max(240px, ${width}%))`,maxHeight:`${height}%`}) };
  const curveControls = type==='xyz' ? <section className="vtm-plot-xyz-controls" aria-label="三维轨迹设置">
    <label><input type="checkbox" aria-label="三维轨迹启用" checked={settings.series.every(series=>series.visible)} onChange={event=>updateSettings(current=>{current.series.forEach(series=>{series.visible=event.target.checked;});return current;})}/>启用三维轨迹</label>
    <label>标签<input aria-label="当前轨迹标签" value={settings.series[0]?.label ?? ''}
      onChange={event => patchSeries(plotReferenceKey(settings.series[0]!.reference), {label:event.target.value})}/></label>
    <label>轨迹颜色{colorControl('三维轨迹',settings.series[0]?.color??PLOT_COLORS[0],color=>{const first=settings.series[0];if(first)patchSeries(plotReferenceKey(first.reference),{color});})}</label>
    <label>线型<select aria-label="三维轨迹线型" value={settings.series[0]?.linePattern??'solid'} onChange={event=>{const first=settings.series[0];if(first)patchSeries(plotReferenceKey(first.reference),{linePattern:event.target.value as PlotSettings['series'][number]['linePattern']});}}><option value="solid">实线</option><option value="dash">虚线</option><option value="dash-dot">点划线</option><option value="dot">点线</option></select></label>
    <label>线宽<input type="number" aria-label="三维轨迹线宽" min="0.1" max="30" step="0.1" value={settings.series[0]?.lineWidth??1.8} onChange={event=>{const first=settings.series[0];if(first)patchSeries(plotReferenceKey(first.reference),{lineWidth:Math.min(30,Math.max(.1,Number(event.target.value)||.1))});}}/></label>
    <strong>各轴显示值</strong>
    {references.map((reference,index)=>{const series=settings.series.find(item=>plotReferenceKey(item.reference)===plotReferenceKey(reference));return <label key={plotReferenceKey(reference)}>{['X','Y','Z'][index]} · {savedLabels ? seriesLabel(definitionByKey.get(refKey(reference)),reference,series) : variableLabel(reference)}<select aria-label={`${['X','Y','Z'][index]} 轴显示值`} value={series?.valueMode??'decoded'} onChange={event=>patchSeries(plotReferenceKey(reference),{valueMode:event.target.value as 'decoded'|'raw'})}><option value="decoded">解码值</option><option value="raw">源码</option></select></label>;})}
  </section> : <div className="vtm-plot-series-table" role="table" aria-label="当前图曲线">
    <div className="vtm-plot-series-header" style={seriesLayout} role="row">
      {seriesColumns.map(({label},i)=><strong role="columnheader" key={label}>{label}{seriesSizing.grip(i)}</strong>)}
    </div>
    {settings.series.map(series => {
    const key = plotReferenceKey(series.reference);
    const label = seriesLabel(definitionByKey.get(refKey(series.reference)), series.reference);
    const name = labelWithId(label, series.reference);
    const isX=type==='xy'&&plotReferenceKey(references[0]!)===key;
    const canMove=!isX&&(type!=='xy'||references.length>2);
    const targets=panelOptions.filter(target=>target.id!==panelId&&!target.references.some(reference=>plotReferenceKey(reference)===key)
      &&target.type!=='xyz'&&(target.type!=='xy'||target.references.length>=2));
    return <div className="vtm-plot-series-row" style={seriesLayout} role="row" aria-label={`${label} ${series.reference.telemetryId} 曲线`} data-series-reference={key} key={key}>
      <span role="cell"><input type="checkbox" aria-label={`${label} 启用`} checked={series.visible} onChange={event=>patchSeries(key,{visible:event.target.checked})}/></span>
      <span role="cell" title={name} className="vtm-plot-series-name">{name}</span>
      <span role="cell"><select aria-label={`${label} 子图`} disabled={!panelId||!onMoveSeries||!canMove||!targets.length}
        value={panelId??''} onChange={event=>{if(panelId&&event.target.value)onMoveSeries?.(panelId,series.reference,event.target.value);}}>
        {!panelId&&<option value="">当前图</option>}{panelOptions.filter(target=>target.id===panelId||targets.some(option=>option.id===target.id)).map(target=><option key={target.id} value={target.id}>{target.label}</option>)}
      </select></span>
      <span role="cell">{!isX && <input aria-label={`${label} 标签`} value={series.label ?? ''}
        onChange={event => patchSeries(key, {label:event.target.value})}/>}</span>
      <span role="cell"><select aria-label={`${label} 显示值`} value={series.valueMode} onChange={event=>patchSeries(key,{valueMode:event.target.value as 'decoded'|'raw'})}><option value="decoded">解码值</option><option value="raw">源码</option></select></span>
      <span role="cell">{isX?<span>X</span>:<select aria-label={`${label} Y 轴`} value={series.axis} onChange={event=>patchSeries(key,{axis:event.target.value as 'left'|'right'})}><option value="left">左轴</option><option value="right">右轴</option></select>}</span>
      <span role="cell" className="vtm-plot-series-style"><select aria-label={`${label} 线型`} value={series.linePattern} onChange={event=>patchSeries(key,{linePattern:event.target.value as PlotSettings['series'][number]['linePattern']})}><option value="solid">实线</option><option value="dash">虚线</option><option value="dash-dot">点划线</option><option value="dot">点线</option></select><select aria-label={`${label} 连接方式`} value={series.style} onChange={event=>patchSeries(key,{style:event.target.value as 'line'|'step'})}><option value="line">折线</option><option value="step">阶梯</option></select></span>
      <span role="cell">{colorControl(label,series.color,color=>patchSeries(key,{color}))}</span>
      <span role="cell"><input type="number" aria-label={`${label} 线宽`} min="0.1" max="30" step="0.1" value={series.lineWidth} onChange={event=>patchSeries(key,{lineWidth:Math.min(30,Math.max(.1,Number(event.target.value)||.1))})}/></span>
    </div>;
  })}</div>;

  return <section className="vtm-plot vt-message-anchor" aria-label={panelId ? '实时绘图子图' : '实时绘图'} data-selected={selectedPanel || undefined}>
    {!panelId && <div className="vtm-toolbar vtm-plot-panel-toolbar" role="toolbar" aria-label="实时绘图工具">
      <select aria-label="图表类型" value={type} onChange={event => changeType(event.target.value as PlotType)}>
        <option value="time">时间曲线</option><option value="step">状态阶梯图</option>
        <option value="xy" disabled={references.length < 2}>XY</option>
        <option value="xyz" disabled={references.length !== 3}>XYZ</option>
      </select>
      <button onClick={resetView}>适应全图</button>
      <button className="vtm-emphasis-action" onClick={() => { setSettingsOpen(true); if(!settingsDialog.current?.open)settingsDialog.current?.show(); }}>曲线设置</button>
      {!page && <button onClick={() => controller.patch({ plotSamples: [] })}>清空</button>}
      {!panelId && <button onClick={onClose ?? (() => controller.patch({ page: 'live' }))}>关闭图表</button>}
    </div>}

    <dialog ref={settingsDialog} className={'vtm-modal vtm-plot-settings'+(page?' vtm-plot-settings-left':'')} aria-label="曲线设置" onClose={() => {
      setSettingsOpen(false);
      curveSelectionDialog.current?.close();
      plotExtrasDialog.current?.close();
    }}>
      <style>{`.vtm-plot-settings[open]{position:fixed;inset:72px 14px auto auto;z-index:20;margin:0;width:min(1080px,calc(100vw - 28px));max-height:calc(100vh - 88px);overflow:auto;background:var(--tm-bg);color:var(--tm-text);border:1px solid var(--tm-border);box-shadow:var(--dsw-elevation-prominent,0 8px 30px #0003)}.vtm-plot-series-table{min-width:790px;border:1px solid var(--tm-border);overflow:auto}.vtm-plot-series-header,.vtm-plot-series-row{display:grid;grid-template-columns:36px minmax(150px,1fr) 88px 92px 72px minmax(156px,180px) 58px 76px;align-items:center;gap:6px;padding:5px 7px;min-height:34px}.vtm-plot-series-header{position:sticky;top:0;z-index:2;background:var(--tm-layer);border-bottom:1px solid var(--tm-border);font-size:11px}.vtm-plot-series-row:nth-child(odd){background:color-mix(in srgb,var(--tm-accent) 5%,var(--tm-bg))}.vtm-plot-series-row>span{min-width:0}.vtm-plot-series-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.vtm-plot-series-style{display:flex;gap:4px}.vtm-plot-series-row select,.vtm-plot-series-row input[type=number]{max-width:100%;box-sizing:border-box}.vtm-plot-series-row input[type=number]{width:70px}.vtm-plot-series-row input[type=color]{width:38px;height:26px;padding:1px}.vtm-plot-add-series{margin-top:8px;padding:6px;border:1px solid var(--tm-border)}.vtm-plot-add-series[open]{display:flex;flex-direction:column;gap:7px}.vtm-plot-settings .vtm-plot-controls-grid{max-height:none}.vtm-plot-settings>header{position:sticky;top:0;z-index:3;background:var(--tm-bg)}.vtm-plot .vtm-legend-resizer{position:absolute;right:0;bottom:0;width:14px;height:14px;padding:0;border:0;background:linear-gradient(135deg,transparent 48%,var(--tm-muted) 50%,transparent 58%);cursor:nwse-resize;touch-action:none}`}</style>
      <style>{`.vtm-plot-settings[open]{display:flex;flex-direction:column;height:min(720px,78vh);max-height:calc(100vh - 88px);overflow:hidden}.vtm-plot-settings>header,.vtm-plot-settings-tabs,.vtm-plot-settings-footer{flex:none}.vtm-plot-settings .vtm-plot-controls-grid{flex:1;min-height:0;max-height:none;overflow:auto}.vtm-plot-series-table{max-height:calc(78vh - 210px)}.vtm-plot-settings-footer{display:flex;align-items:center;justify-content:space-between;padding:8px 12px;border-top:1px solid var(--tm-border);background:var(--tm-bg)}.vtm-plot-tool-dialog[open]{position:fixed;inset:92px auto auto 20px;z-index:22;display:flex;flex-direction:column;margin:0;width:min(520px,calc(100vw - 40px));max-height:calc(100vh - 110px);overflow:hidden;background:var(--tm-bg);color:var(--tm-text);border:1px solid var(--tm-border);box-shadow:var(--dsw-elevation-prominent,0 8px 30px #0003)}.vtm-plot-tool-dialog>header,.vtm-plot-tool-dialog>footer{flex:none;display:flex;align-items:center;justify-content:space-between;padding:8px 12px;border-bottom:1px solid var(--tm-border)}.vtm-plot-tool-dialog>footer{justify-content:flex-end;gap:8px;border-top:1px solid var(--tm-border);border-bottom:0}.vtm-plot-tool-body{flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:8px;padding:12px}.vtm-plot-tool-body>select[multiple]{min-height:220px}.vtm-plot .vtm-legend-resizer{position:absolute;right:0;bottom:0;width:14px;height:14px;padding:0;border:0;background:linear-gradient(135deg,transparent 48%,var(--tm-muted) 50%,transparent 58%);cursor:nwse-resize;touch-action:none}`}</style>
      <style>{`.vtm-plot-settings[open]{width:min(1020px,calc(100vw - 28px))}.vtm-plot-tool-dialog[open]{width:min(340px,calc(100vw - 40px))}.vtm-plot-xyz-controls{display:flex;flex-direction:column;align-items:flex-start;gap:8px;max-width:460px}.vtm-plot-xyz-controls>label{display:flex;min-width:260px;justify-content:space-between}.vtm-plot-xyz-controls input[type=number]{width:80px}.vtm-plot-xyz-controls input[type=color]{width:42px;height:26px;padding:1px}`}</style>
      <style>{`.vtm-plot-settings[open]{height:auto;min-height:0}.vtm-plot-settings-left[open]{left:14px;right:auto}.vtm-plot-settings>header{cursor:move;touch-action:none;user-select:none}.vtm-plot-series-table{min-width:910px}.vtm-plot-series-row input:not([type]){width:100%;min-width:0;box-sizing:border-box}.vtm-plot-series-header,.vtm-plot-series-row{grid-template-columns:36px minmax(130px,1fr) 76px minmax(110px,1fr) 84px 65px minmax(140px,170px) 116px 70px}.vtm-plot-color-control{display:inline-flex;align-items:center;gap:3px}.vtm-plot-series-row .vtm-plot-color-control input[type=color]{width:34px;height:26px;padding:1px}.vtm-plot-color-control select{max-width:78px;padding-inline:2px;font-size:10px}`}</style>
      <header onPointerDown={beginSettingsWindowDrag} onPointerMove={moveSettingsWindowDrag} onPointerUp={()=>{settingsWindowDrag.current=undefined;}} onPointerCancel={()=>{settingsWindowDrag.current=undefined;}}><strong>曲线设置</strong><button aria-label="关闭曲线设置" onClick={() => settingsDialog.current?.close()}>×</button></header>
      <div className="vtm-plot-settings-tabs" role="tablist" aria-label="绘图设置">
        {(['curves','axes'] as const).map((tab,index)=><button key={tab} role="tab" aria-selected={tab===settingsTab} aria-pressed={tab===settingsTab}
          onClick={()=>setSettingsTab(tab)}>{['曲线','坐标轴'][index]}</button>)}
      </div>
      <div className="vtm-plot-controls-grid">
        {settingsTab === 'curves' && <section aria-label="曲线和图例">
          {settings.series.length ? curveControls : <p className="vtm-muted">尚未添加绘图变量。</p>}
          {type==='xy'&&<label>X 变量<select aria-label="XY X 变量" value={plotReferenceKey(references[0]!)} onChange={event=>selectXyVariable(event.target.value)}>{references.map(reference=><option key={plotReferenceKey(reference)} value={plotReferenceKey(reference)}>{variableLabel(reference)}</option>)}</select></label>}
          {type==='xy'&&<button aria-label="交换 X/Y" onClick={swapXyVariables}>交换 X / Y</button>}
          <label><input type="checkbox" aria-label="显示图例" checked={settings.showLegend} onChange={event => updateSettings(current => { current.showLegend = event.target.checked; return current; })}/>显示图例</label>
          <div className="vtm-toolbar"><button onClick={()=>updateSettings(current=>{current.legend={...current.legend,sizeMode:'auto'};return current;})}>图例适应内容</button><button onClick={()=>updateSettings(current=>{current.legend=defaultPlotSettings(current.type,current.references).legend;return current;})}>图例恢复默认位置与大小</button></div>
        </section>}
        {settingsTab === 'axes' && <section aria-label="坐标轴设置">
          <button onClick={()=>plotExtrasDialog.current?.show()}>绘图辅助与模板…</button>
          <h3>坐标范围</h3>
          <button onClick={resetView}>恢复自动范围</button>
          {type !== 'xyz' && axisControl('x', type === 'time' || type === 'step' ? '时间轴' : 'X 轴')}
          {type === 'xyz' ? <>{axisControl('x', 'X 轴')}{axisControl('y', 'Y 轴')}{axisControl('z', 'Z 轴')}</> : type === 'xy' ? <>{axisControl('y', 'Y 轴')}{settings.series.some(series => series.axis === 'right') && axisControl('right', 'Y 右轴')}</> : <>{axisControl('left', yAxisLabel('left'))}{settings.series.some(series => series.axis === 'right') && axisControl('right', yAxisLabel('right'))}</>}
        </section>}
      </div>
      {settingsOpen && error && <div role="alert" className="vtm-error">{error}</div>}
      {settingsOpen && notice && <div role="status" className="vtm-notice">{notice}</div>}
      {containsUnsafeInteger && <div className="vtm-muted">超出安全绘图范围的 UInt64 在图例中显示精确原始值。</div>}
      <footer className="vtm-plot-settings-footer"><button onClick={()=>{setCurveSelectionOpen(true);curveSelectionDialog.current?.show();}}>当前图曲线…</button><button onClick={()=>settingsDialog.current?.close()}>关闭</button></footer>
    </dialog>

    <dialog ref={curveSelectionDialog} onClose={()=>setCurveSelectionOpen(false)} className="vtm-modal vtm-plot-tool-dialog" aria-label="当前图曲线">
      <header><strong>当前图曲线 · {manualSelection.length} 项</strong><button aria-label="关闭当前图曲线" onClick={()=>curveSelectionDialog.current?.close()}>×</button></header>
      <div className="vtm-plot-tool-body">
        <OptionSearch label="搜索绘图遥测" value={manualQuery} onChange={setManualQuery}
          placeholder={savedLabels ? 'ID、名称、变量名、分包' : '名称、遥测 ID'} count={manualOptions.length}
          first={savedLabels ? firstOption?.definition : firstOption && {name: optionLabel(firstOption)}}/>
        {curveOptions}
        {!!selectedDefinitions.length&&<small>当前顺序：{selectedDefinitions.map(item=>item.reference.telemetryId).join(' → ')}</small>}
        <small>XY 按选择顺序使用第 1 项作为 X，后续项作为 Y。XYZ 依次使用 X、Y、Z。</small>
      </div>
      <footer><button className="vtm-confirm-action" onClick={()=>{addManualSelection();curveSelectionDialog.current?.close();}}>应用选择的 {manualSelection.length} 项</button><button onClick={()=>curveSelectionDialog.current?.close()}>关闭</button></footer>
    </dialog>

    <dialog ref={plotExtrasDialog} className="vtm-modal vtm-plot-tool-dialog" aria-label="绘图辅助与模板">
      <header><strong>绘图辅助与模板</strong><button aria-label="关闭绘图辅助与模板" onClick={()=>plotExtrasDialog.current?.close()}>×</button></header>
      <div className="vtm-plot-tool-body">
        <h3>当前型号模板</h3>
        <label>模板名称<input aria-label="图表模板名称" value={templateName} onChange={event=>setTemplateName(event.target.value)} placeholder="如：温度与压力"/></label>
        <button disabled={!templateName.trim()||!onSaveTemplates||!references.length} onClick={()=>void saveTemplate()}>{templates.some(item=>item.name.toLocaleLowerCase()===templateName.trim().toLocaleLowerCase())?'更新同名模板':'保存模板'}</button>
        <div className="vtm-plot-template-actions"><select aria-label="已保存图表模板" value={selectedTemplate} onChange={event=>{if(event.target.value)applyTemplate(event.target.value);}}><option value="">选择模板…</option>{templates.map(template=><option key={template.id} value={template.id}>{template.name}</option>)}</select><button disabled={!selectedTemplate||!onSaveTemplates} onClick={()=>void removeTemplate()}>删除模板</button></div>
        {type!=='xyz'&&<div className="vtm-plot-guide-controls"><strong>辅助线</strong><button disabled={!hover} onClick={()=>addGuide('x')}>在指针位置添加竖线</button><button disabled={!hover} onClick={()=>addGuide(type==='xy'?'y':'left')}>在指针位置添加横线</button><button disabled={!settings.referenceLines.length} onClick={()=>updateSettings(current=>{current.referenceLines=[];return current;})}>清除全部</button>{settings.referenceLines.map(line=><button key={line.id} onClick={()=>removeGuide(line.id)} title="删除辅助线">{line.label} ×</button>)}</div>}
      </div>
      <footer><button onClick={()=>plotExtrasDialog.current?.close()}>关闭</button></footer>
    </dialog>

    <FloatingMessages>
      {!settingsOpen && <FloatingMessage text={error} tone="error" dismiss={() => setError('')}/>}
      {!settingsOpen && <FloatingMessage text={notice} timeout={5000} dismiss={() => setNotice('')}/>}
    </FloatingMessages>
    <div className="vtm-plot-stage">
    <svg ref={svg} viewBox={`0 0 ${SVG.width} ${SVG.height}`} role="img" aria-label={`实时 ${type === 'step' ? '阶梯' : type.toUpperCase()} 图`} className="vtm-plot-canvas"
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={() => { pointerDownHit.current = undefined; drag.current = undefined; }} onPointerLeave={() => { if (!drag.current) { setHover(undefined); setHoverHit(undefined); } }} onWheel={onWheel} onContextMenu={openLabelMenu}>
      {type === 'xyz' ? <>
        <path d={linePath(project3D([{ x: xRange[0], y: leftRange[0], z: zRange[0] }, { x: xRange[1], y: leftRange[0], z: zRange[0] }], projectedRanges, settings.view3d, projectedExtent).filter(Boolean) as PlotPoint[], 'line')} stroke="#72839a" fill="none"/>
        <path d={linePath(project3D([{ x: xRange[0], y: leftRange[0], z: zRange[0] }, { x: xRange[0], y: leftRange[1], z: zRange[0] }], projectedRanges, settings.view3d, projectedExtent).filter(Boolean) as PlotPoint[], 'line')} stroke="#72839a" fill="none"/>
        <path d={linePath(project3D([{ x: xRange[0], y: leftRange[0], z: zRange[0] }, { x: xRange[0], y: leftRange[0], z: zRange[1] }], projectedRanges, settings.view3d, projectedExtent).filter(Boolean) as PlotPoint[], 'line')} stroke="#72839a" fill="none"/>
        {settings.series[0]?.visible !== false && <path d={linePath(xyzPoints, 'line')} stroke={settings.series[0]?.color ?? PLOT_COLORS[0]} strokeWidth={settings.series[0]?.lineWidth??1.8} strokeDasharray={dashForPattern(settings.series[0]?.linePattern??'solid')} fill="none"/>}
        {settings.series[0]?.visible !== false && xyzPoints.map((point, index) => point && index % Math.max(1, Math.floor(xyzPoints.length / 24)) === 0 ? <circle key={index} cx={point.x} cy={point.y} r="2.5" fill={settings.series[0]?.color ?? PLOT_COLORS[0]}/> : null)}
        {xyzIsolated.map((point, index) => <circle key={`xyz-iso-${index}`} className="vtm-plot-isolated-point" cx={point.x} cy={point.y} r={Math.max(2, (settings.series[0]?.lineWidth ?? 1.8) / 2)} fill={settings.series[0]?.color ?? PLOT_COLORS[0]} pointerEvents="none"/>)}
        {hoverReading && <circle className="vtm-plot-hover-point" cx={hoverReading.x} cy={hoverReading.y} r="4.5" fill="var(--vtm-plot-bg)" stroke={hoverReading.color} strokeWidth="2" pointerEvents="none"/>}
        {selectedReading && <circle className="vtm-plot-selected-point" cx={selectedReading.x} cy={selectedReading.y} r="4.5" fill={selectedReading.color} stroke="var(--vtm-plot-bg)" strokeWidth="1.5" pointerEvents="none"/>}
        <text x={plotEndX - 4} textAnchor="end" y={plotEndY - 8}>{settings.axes.x.label||axisName(references[0])}</text>
        <text x={SVG.x + 8} y={SVG.y + 16}>{settings.axes.y.label||axisName(references[1])}</text>
        <text x={SVG.x + 10} y={SVG.y + 35}>{settings.axes.z.label||axisName(references[2])}</text>
        <text x={SVG.x} y={SVG.height - 12}>拖动旋转 · 滚轮缩放</text>
      </> : <>
        {ticksY.map(tick => <g key={`yg-${tick}`}><path d={`M${SVG.x} ${screenY(tick)}H${plotEndX}`} stroke="var(--vtm-plot-grid)" strokeDasharray="4 4"/><text x={SVG.x - 7} y={screenY(tick) + 4} textAnchor="end" >{numberText(tick)}</text></g>)}
        {settings.series.some(series => series.axis === 'right') && ticksRight.map(tick => <text key={`yr-${tick}`} x={plotEndX + 8} y={screenY(tick, rightRange) + 4} >{numberText(tick)}</text>)}
        {ticksX.map((tick, index) => <g key={`xg-${tick}`}>
          <path d={`M${screenX(tick)} ${SVG.y}V${plotEndY}`} stroke="var(--vtm-plot-grid)" strokeDasharray="4 4"/>
          <text x={screenX(tick)} y={plotEndY + 19} textAnchor={index === 0 ? 'start' : index === ticksX.length - 1 ? 'end' : 'middle'}>{tickLabelX(tick)}</text>
        </g>)}
        <path d={`M${SVG.x} ${SVG.y}V${plotEndY}H${plotEndX}`} stroke="var(--vtm-plot-axis)" fill="none"/>
        {lineGroups.map(({ series, path }) => <path key={refKey(series.reference)} d={path} fill="none" stroke={series.color} strokeWidth={series.lineWidth} strokeDasharray={dashForPattern(series.linePattern)} vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeLinecap="round"/>)}
        {lineGroups.map(({ series, isolated }) => isolated.map((pt, index) => <circle key={`${refKey(series.reference)}:iso:${index}`} className="vtm-plot-isolated-point" cx={pt.x} cy={pt.y} r={Math.max(2, series.lineWidth / 2)} fill={series.color} pointerEvents="none"/>))}
        {settings.referenceLines.map(line => {
          const isX = line.axis === 'x', axisRange = isX ? xRange : line.axis === 'right' ? rightRange : leftRange;
          const isVisible = line.value >= axisRange[0] && line.value <= axisRange[1];
          if (!isVisible) return null;
          const coordinate = isX ? screenX(line.value) : screenY(line.value, axisRange);
          return <g key={line.id} data-guide-id={line.id} style={{ cursor: 'grab' }}><path d={isX ? `M${coordinate} ${SVG.y}V${plotEndY}` : `M${SVG.x} ${coordinate}H${plotEndX}`} stroke="var(--vtm-plot-guide)" strokeDasharray="6 4" strokeWidth="1.4"/><text x={isX ? coordinate + 4 : SVG.x + 5} y={isX ? SVG.y + 12 : coordinate - 4} className="vtm-plot-guide-label">{line.label}</text></g>;
        })}
        {hoverReading && <circle className="vtm-plot-hover-point" cx={hoverReading.x} cy={hoverReading.y} r="4.5" fill="var(--vtm-plot-bg)" stroke={hoverReading.color} strokeWidth="2" pointerEvents="none"/>}
        {selectedReading && <circle className="vtm-plot-selected-point" cx={selectedReading.x} cy={selectedReading.y} r="4.5" fill={selectedReading.color} stroke="var(--vtm-plot-bg)" strokeWidth="1.5" pointerEvents="none"/>}
        {(() => {
          const active = hoverReading ?? selectedReading ?? hover;
          if (!active || active.x < SVG.x || active.x > plotEndX || active.y < SVG.y || active.y > plotEndY) return null;
          return <path className="vtm-crosshair" pointerEvents="none"
            d={`M${active.x} ${SVG.y}V${plotEndY}M${SVG.x} ${active.y}H${plotEndX}`}
            stroke="var(--vtm-plot-axis)" strokeOpacity=".55" strokeDasharray="3 3"/>;
        })()}
        <text x={SVG.x + SVG.widthPlot / 2} y={SVG.height - 8} textAnchor="middle" className="vtm-plot-title">{xLabel}</text>
        <text x="15" y={SVG.y + SVG.heightPlot / 2} transform={`rotate(-90 15 ${SVG.y + SVG.heightPlot / 2})`} textAnchor="middle" className="vtm-plot-title">{yLabel}</text>
        {settings.series.some(series=>series.axis==='right')&&<text x={SVG.width-12} y={SVG.y+SVG.heightPlot/2} transform={`rotate(90 ${SVG.width-12} ${SVG.y+SVG.heightPlot/2})`} textAnchor="middle" className="vtm-plot-title">{settings.axes.right.label||'工程值'}</text>}
        {type === 'xy' && <text x={plotEndX} y={SVG.y - 8} textAnchor="end" className="vtm-plot-note">左键指针读值 · Shift + 拖动平移 · 滚轮缩放</text>}
      </>}
    </svg>

    {settings.showLegend && visibleLegendSeries.length > 0 && type !== 'xyz' && <div className="vtm-legend" aria-label="图例" style={legendStyle} {...legendGestures}>
      {visibleLegendSeries.map(series => {
        const definition = definitionByKey.get(refKey(series.reference));
        const label = seriesLabel(definition, series.reference, series);
        const name = labelWithId(label, series.reference);
        const unit = definition?.unit && String(definition.unit).toLowerCase() !== 'code' ? ' (' + definition.unit + ')' : '';
        const value = legendValue(series, definition);
        return <button key={refKey(series.reference)} type="button" className="vtm-legend-entry"
          aria-pressed={series.visible} title={value === undefined ? name : `${label} (${series.reference.telemetryId}) · ${value}${unit}`}
          onClick={() => toggleSeries(plotReferenceKey(series.reference))}>
          <LivePlotSwatch color={series.color} width={series.lineWidth} pattern={series.linePattern}/>
          <span>{name}{value !== undefined && unit}</span>{value !== undefined && <small>{value}</small>}
        </button>;
      })}
      <button type="button" className="vtm-legend-resizer" aria-label="调整图例大小" title="拖动调整图例大小"
        onPointerDown={beginLegendResize} onPointerMove={moveLegendResize} onPointerUp={()=>{legendResize.current=undefined;}} onPointerCancel={()=>{legendResize.current=undefined;}}/>
    </div>}
    {settings.showLegend && type === 'xyz' && <div className="vtm-legend" aria-label="图例" style={legendStyle} {...legendGestures}><button className="vtm-legend-entry vtm-legend-entry-xyz" aria-pressed={settings.series[0]?.visible ?? true} onClick={() => { const first = settings.series[0]; if (first) toggleSeries(plotReferenceKey(first.reference)); }}><LivePlotSwatch color={settings.series[0]?.color ?? PLOT_COLORS[0]} width={settings.series[0]?.lineWidth ?? 1.8} pattern={settings.series[0]?.linePattern}/>
      {!page?.saved && !settings.series[0]?.label?.trim()
        ? <span className="vtm-trajectory-names">{references.map(ref => <span key={refKey(ref)} title={variableLabel(ref)}>{variableLabel(ref)}</span>)}</span>
        : <><span title={`${trajectoryName} · ${settings.view3d.azimuth.toFixed(0)}° / ${settings.view3d.elevation.toFixed(0)}° · 缩放 ${settings.view3d.zoom.toFixed(2)}x`}>{trajectoryName}</span>
      <small>{references.map(r => r.telemetryId).join(' / ')}</small></>}</button><button type="button" className="vtm-legend-resizer" aria-label="调整图例大小" title="拖动调整图例大小" onPointerDown={beginLegendResize} onPointerMove={moveLegendResize} onPointerUp={()=>{legendResize.current=undefined;}} onPointerCancel={()=>{legendResize.current=undefined;}}/></div>}
    <LivePlotLabels key={labelScope} samples={samples} hover={hoverHit} selected={selectedHit}
      width={canvas.width} height={canvas.height} resolve={resolveReading} menu={labelMenu} setMenu={setLabelMenu}
      clearSelection={() => setSelectedHit(undefined)} error={setError}/>
    {!samples.length && <span className="vtm-plot-empty">等待实时样本</span>}
    </div>
  </section>;
}
