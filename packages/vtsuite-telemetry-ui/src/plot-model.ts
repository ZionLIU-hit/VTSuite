import { definitionReferences, type Definition, type Page, type Reference } from './controller.js';

export type PlotType = 'time' | 'step' | 'xy' | 'xyz';
export type PlotAxis = 'x' | 'left' | 'right' | 'y' | 'z';
export type SeriesStyle = 'line' | 'step';
export type SeriesLinePattern = 'solid' | 'dash' | 'dash-dot' | 'dot';
export interface PlotSample { time: number; values: Record<string, number>; rawValues?: Record<string,string> }
export interface AxisRange { automatic: boolean; min?: number; max?: number; label?:string }
export interface PlotSeries {
  reference: Reference;
  label?:string;
  color: string;
  visible: boolean;
  axis: 'left' | 'right';
  style: SeriesStyle;
  valueMode: 'decoded' | 'raw';
  linePattern: SeriesLinePattern;
  lineWidth: number;
}
export interface PlotReferenceLabelPosition { x: number; y: number }
export interface PlotReferenceLine {
  /** Record boundaries mark the time axis without a persistent card for each variable. */
  recordBoundary?: 'start' | 'end' | 'instant';
  id: string;
  axis: PlotAxis;
  value: number;
  label: string;
  timeNs?: string;
  plotType?: PlotType;
  labelPositions?: Record<string, PlotReferenceLabelPosition>;
}
export interface View3DSpec { azimuth: number; elevation: number; zoom: number }
export interface LegendLayout { x: number; y: number; width: number; height: number; sizeMode?: 'auto' | 'manual'; positionMode?:'right'|'free' }
export interface PlotSettings {
  type: PlotType;
  references: Reference[];
  axes: Record<PlotAxis, AxisRange>;
  series: PlotSeries[];
  view3d: View3DSpec;
  referenceLines: PlotReferenceLine[];
  showLegend: boolean;
  legend: LegendLayout;
}
export interface PlotTemplate {
  id: string;
  name: string;
  type: PlotType;
  references: Reference[];
  axes: Record<PlotAxis, AxisRange>;
  options: {
    series: PlotSeries[];
    view3d: View3DSpec;
    referenceLines: PlotReferenceLine[];
    showLegend: boolean;
    legend?: LegendLayout;
  };
}
export interface PlotPanelState { id:string; settings:PlotSettings }
export interface PlotPageLayout extends Record<string, any> {
  kind: 'plot'; plotPanels: PlotPanelState[]; plotSettings: PlotSettings;
  plotLayout?: { rows: number; columns: number };
}
export interface PlotPoint { x: number; y: number }
export interface PlotPoint3D { x: number; y: number; z: number }
export interface ScreenPoint { x: number; y: number }

export const PLOT_COLORS = ['#0070c0', '#ed7d31', '#70ad47', '#a55eea', '#009999', '#c0504d'];
export const plotReferenceKey = (reference: Reference) => JSON.stringify([reference.sourceId, reference.packetId, reference.telemetryId]);
export function plotSampleValue(sample:PlotSample,reference:Reference,valueMode:'decoded'|'raw'='decoded'):number|undefined {
  if(valueMode==='decoded')return sample.values[plotReferenceKey(reference)];
  const raw=sample.rawValues?.[plotReferenceKey(reference)];
  if(raw===undefined)return undefined;
  const numeric=Number(raw);
  return Number.isFinite(numeric)?numeric:undefined;
}
function normalizeLegend(value:LegendLayout):LegendLayout {
  const width=Math.max(8,Math.min(100,Number(value.width)||34)),height=Math.max(8,Math.min(100,Number(value.height)||42));
  const sizeMode = value.sizeMode === 'manual' ? 'manual' : 'auto';
  const positionMode = value.positionMode === 'right' ? 'right' : 'free';
  // Automatic width and height are limits. The renderer fits the actual box.
  const measuredAtRender = sizeMode === 'auto' && positionMode === 'free';
  return { ...value, width, height, sizeMode, positionMode,
    x: Math.max(0, Math.min(measuredAtRender ? 100 : 100 - width, Number(value.x) || 0)),
    y: Math.max(0, Math.min(measuredAtRender ? 100 : 100 - height, Number(value.y) || 0)) };
}

function restoreReferenceLines(lines: PlotReferenceLine[]): PlotReferenceLine[] {
  return lines.filter(line => line && typeof line.id === 'string' && Number.isFinite(line.value)
    && ['x', 'left', 'right', 'y', 'z'].includes(line.axis) && typeof line.label === 'string').map(line => {
    const { labelPositions, ...rest } = line;
    if (!labelPositions || typeof labelPositions !== 'object' || Array.isArray(labelPositions)) return rest;
    const normalized = Object.fromEntries(Object.entries(labelPositions).flatMap(([seriesId, position]) =>
      position && Number.isFinite(position.x) && Number.isFinite(position.y)
        ? [[seriesId, { x: Math.max(0, Math.min(1, position.x)), y: Math.max(0, Math.min(1, position.y)) }]] : []));
    return Object.keys(normalized).length ? { ...rest, labelPositions: normalized } : rest;
  });
}
export const emptyAxis = (): AxisRange => ({ automatic: true });
export function updatePlotPanelSettings(panels:PlotPanelState[],id:string,settings:PlotSettings):PlotPanelState[]{return panels.map(panel=>panel.id===id?{...panel,settings:structuredClone(settings)}:panel);}
export function resizePlotPanels(panels:PlotPanelState[],rows:number,columns:number):PlotPanelState[]{
  const count=Math.max(1,Math.min(6,Math.trunc(rows)*Math.trunc(columns)));
  const result=[...panels];
  while(result.length<count)result.push({id:`panel-${result.length+1}`,settings:defaultPlotSettings('time',[])});
  return result;
}
export function plotWorkspaceReferences(panels:PlotPanelState[]):Reference[]{
  const references:Reference[]=panels.flatMap(panel=>panel.settings.references);
  return [...new Map<string,Reference>(references.map(reference=>[plotReferenceKey(reference),reference])).values()];
}
export function importVtmPlotTemplate(document:unknown,definitions:Definition[]){
  if(!document||typeof document!=='object')throw new Error('VTM 绘图模板内容无效。');
  const template=document as any,spec=template.compiledSpec;
  if(template.schemaVersion!==1||!spec||typeof spec!=='object'||!Array.isArray(spec.panels))throw new Error('不支持此 .vtplot 模板版本。');
  const availableKeys = new Set(definitions.flatMap(definitionReferences).map(plotReferenceKey));
  const findReference=(id:string):Reference=>{
    const matches=definitions.flatMap(definition=>definitionReferences(definition).filter(reference=>reference.telemetryId===id||definition.aliases?.includes(id)));
    const unique=[...new Map(matches.map(reference=>[plotReferenceKey(reference),reference])).values()];
    if(unique.length!==1)throw new Error(unique.length?'模板中的遥测 ID 存在多个来源，请先消除歧义后导入：'+id:'当前协议中找不到模板遥测：'+id);
    return unique[0]!;
  };
  const panels:PlotPanelState[]=spec.panels.map((panel:any,index:number)=>{
    const type=String(panel.type).toUpperCase()==='STATE'?'step':String(panel.type).toLowerCase() as PlotType;
    if(!['time','step','xy','xyz'].includes(type))throw new Error(`子图 ${index+1} 的类型不受支持。`);
    const id = String(panel.id ?? `panel-${index+1}`);
    // VTM's fixed-ID format carries bare IDs. Our own exported files also
    // retain exact source/packet bindings and settings for reopening in VTSuite.
    if (panel.vtsuiteSettings) {
      const saved = panel.vtsuiteSettings as PlotSettings;
      if (saved.type !== type || !Array.isArray(saved.references)) throw new Error(`子图 ${index+1} 的绘图设置无效。`);
      const missing = saved.references.find(reference => !reference || !availableKeys.has(plotReferenceKey(reference)));
      if (missing !== undefined) throw new Error(`当前协议中找不到子图 ${index+1} 的遥测引用：${missing?.telemetryId ?? '无效引用'}。`);
      return { id, settings: restorePlotSettings(saved, saved.references, type) };
    }
    const rawRefs=type==='xy'?[panel.xTelemetryId,...(panel.series??[]).map((series:any)=>series.telemetryId)]:type==='xyz'?(panel.trajectories3d?.[0]?[panel.trajectories3d[0].xTelemetryId,panel.trajectories3d[0].yTelemetryId,panel.trajectories3d[0].zTelemetryId]:[]):(panel.series??[]).map((series:any)=>series.telemetryId);
    const references:Reference[]=[...new Map<string,Reference>(rawRefs.filter(Boolean).map((id:string)=>{const reference=findReference(id);return[plotReferenceKey(reference),reference] as [string,Reference]})).values()];
    const settings=defaultPlotSettings(type,references);
    const axis=(name:string)=>{const value=panel[name];return value&&typeof value==='object'?{automatic:value.automatic!==false,min:Number.isFinite(value.min)?value.min:value.minimum,max:Number.isFinite(value.max)?value.max:value.maximum,label:typeof value.label==='string'?value.label:''}:settings.axes[name==='leftAxis'?'left':name==='rightAxis'?'right':name==='zAxis'?'z':'x'];};
    settings.axes.x=axis('xAxis');settings.axes.left=axis('leftAxis');settings.axes.right=axis('rightAxis');settings.axes.z=axis('zAxis');
    if(type==='xy')settings.axes.y=axis('leftAxis');
    for(const series of panel.series??[]){const reference=findReference(String(series.telemetryId??'')),target=settings.series.find(item=>plotReferenceKey(item.reference)===plotReferenceKey(reference));if(target){if(typeof series.label==='string')target.label=series.label;if(typeof series.color==='string')target.color=series.color;target.visible=series.visible!==false;target.axis=String(series.axis).toUpperCase()==='RIGHT'?'right':'left';target.style=String(series.style).toUpperCase()==='STAIRS'?'step':'line';target.valueMode=series.valueMode==='raw'?'raw':'decoded';target.lineWidth=Number.isFinite(series.lineWidth)?Math.min(30,Math.max(.1,Number(series.lineWidth))):2.5;target.linePattern=normalizeLinePattern(series.linePattern);}}
    if (type === 'xy' && settings.series[0] && panel.xValueMode === 'raw') settings.series[0].valueMode = 'raw';
    const trajectory=panel.trajectories3d?.[0];
    if(type==='xyz'&&trajectory){
      const first=settings.series[0];if(first){if(typeof trajectory.label==='string')first.label=trajectory.label;if(typeof trajectory.color==='string')first.color=trajectory.color;first.visible=trajectory.visible!==false;first.lineWidth=Number.isFinite(trajectory.lineWidth)?Math.min(30,Math.max(.1,Number(trajectory.lineWidth))):first.lineWidth;first.linePattern=normalizeLinePattern(trajectory.linePattern);}
      for(const [index,valueMode] of [trajectory.xValueMode,trajectory.yValueMode,trajectory.zValueMode].entries())if(settings.series[index])settings.series[index]!.valueMode=valueMode==='raw'?'raw':'decoded';
    }
    settings.showLegend=panel.legend!==false;
    const rect=panel.legendSpec?.figureRect;if(rect&&[rect.x,rect.y,rect.width,rect.height].every(Number.isFinite))settings.legend=normalizeLegend({x:rect.x*100,y:rect.y*100,width:rect.width*100,height:rect.height*100,sizeMode:panel.legendSpec?.sizeMode==='auto'?'auto':'manual',positionMode:panel.legendSpec?.positionMode==='preset'?'right':'free'});
    if(panel.view3d)settings.view3d={azimuth:Number(panel.view3d.azimuth??45),elevation:Number(panel.view3d.elevation??28),zoom:Number(panel.view3d.zoom??1)};
    return { id, settings };
  });
  if(!panels.length)throw new Error('.vtplot 模板未包含子图。');
  return {name:String(template.name??spec.title??'导入绘图'),panels,layout:{rows:Math.max(1,Number(spec.layout?.rows??1)),columns:Math.max(1,Number(spec.layout?.columns??1))}};
}
export function exportVtmPlotTemplate(name:string,panels:PlotPanelState[],layout:{rows:number;columns:number}){
  const compiledSpec={title:name,layout:{rows:layout.rows,columns:layout.columns},windowSeconds:600,panels:panels.map(({id,settings})=>{
    const type=settings.type==='step'?'STATE':settings.type.toUpperCase();
    const plotted = settings.type === 'xy' ? settings.series.slice(1) : settings.series;
    const series=plotted.map(item=>({telemetryId:item.reference.telemetryId,label:item.label??'',color:item.color,style:item.style==='step'?'STAIRS':'LINE',axis:item.axis.toUpperCase(),visible:item.visible,valueMode:item.valueMode,lineWidth:item.lineWidth,linePattern:item.linePattern.toUpperCase().replace('-','_'),id:crypto.randomUUID()}));
    const legendRect={x:settings.legend.x/100,y:settings.legend.y/100,width:settings.legend.width/100,height:settings.legend.height/100};
    const leftAxis=settings.type==='xy'?settings.axes.y:settings.axes.left;
    const panel:any={id,type,title:'',xTelemetryId:settings.type==='xy'?settings.references[0]?.telemetryId:'',series,xAxis:{...settings.axes.x,min:settings.axes.x.min??0,max:settings.axes.x.max??1,label:settings.axes.x.label??''},leftAxis:{...leftAxis,min:leftAxis.min??0,max:leftAxis.max??1,label:leftAxis.label??''},rightAxis:{...settings.axes.right,min:settings.axes.right.min??0,max:settings.axes.right.max??1,label:settings.axes.right.label??''},zAxis:{...settings.axes.z,min:settings.axes.z.min??0,max:settings.axes.z.max??1,label:settings.axes.z.label??''},grid:true,legend:settings.showLegend,toleranceNs:'0',view3d:{...settings.view3d,projection:'orthographic'}};
    panel.legendSpec={positionMode:settings.legend.positionMode==='right'?'preset':'custom',sizeMode:settings.legend.sizeMode??'auto',preset:'northeast',figureRect:legendRect};
    panel.vtsuiteSettings = structuredClone(settings);
    if (settings.type === 'xy') panel.xValueMode = settings.series[0]?.valueMode ?? 'decoded';
    if(settings.type==='xyz'&&settings.references.length===3)panel.trajectories3d=[{xTelemetryId:settings.references[0]!.telemetryId,yTelemetryId:settings.references[1]!.telemetryId,zTelemetryId:settings.references[2]!.telemetryId,label:settings.series[0]?.label??'',color:settings.series[0]?.color??PLOT_COLORS[0],visible:settings.series[0]?.visible??true,xValueMode:settings.series[0]?.valueMode??'decoded',yValueMode:settings.series[1]?.valueMode??'decoded',zValueMode:settings.series[2]?.valueMode??'decoded',lineWidth:settings.series[0]?.lineWidth??2.5,linePattern:settings.series[0]?.linePattern?.toUpperCase().replaceAll('-','_')??'SOLID',id:crypto.randomUUID()}];
    return panel;
  })};
  return {schemaVersion:1,name,authoringMode:'plotspec',bindingMode:'fixedIds',compiledSpec};
}
/** selectedOptions is in DOM order; keep previous click order and append new selections. */
export function retainPlotSelectionOrder(previous: string[], selectedOptions: string[], visibleOptions: string[] = [...previous,...selectedOptions]): string[] {
  const selected=new Set(selectedOptions),visible=new Set(visibleOptions),ordered=previous.filter(key=>!visible.has(key)||selected.has(key)),seen=new Set(ordered);
  for(const key of selectedOptions)if(!seen.has(key)){ordered.push(key);seen.add(key);}return ordered;
}

export function defaultPlotSettings(type: PlotType, references: Reference[]): PlotSettings {
  return {
    type,
    references: references.map(reference => ({ ...reference })),
    axes: { x: emptyAxis(), left: emptyAxis(), right: emptyAxis(), y: emptyAxis(), z: emptyAxis() },
    series: references.map((reference, index) => ({
      reference: { ...reference }, color: PLOT_COLORS[index % PLOT_COLORS.length], visible: true,
      axis: 'left', style: type === 'step' ? 'step' : 'line', valueMode: 'decoded', linePattern: 'solid', lineWidth: 1.8,
    })),
    view3d: { azimuth: 45, elevation: 28, zoom: 1 },
    referenceLines: [], showLegend: true, legend: {x:62,y:4,width:34,height:42,sizeMode:'auto',positionMode:'right'},
  };
}

export function appendPlotPageReferences(page: Page, additions: Reference[]): { references: Reference[]; layout: PlotPageLayout } {
  if (page.layout?.kind !== 'plot') throw new Error('请选择实时绘图页面。');
  const layout = page.layout;
  const panels = Array.isArray(layout.plotPanels) && layout.plotPanels.length
    ? (layout.plotPanels as PlotPanelState[]).map(restorePlotPanel)
    : [{ id: 'panel-1', settings: restorePlotSettings(layout.plotSettings as PlotSettings | undefined,
      layout.plotSettings?.references ?? page.references, layout.plotSettings?.type ?? 'time') }];
  const panel = panels[0];
  if (!panel) throw new Error('绘图页面没有可用子图。');
  const known = new Set(panels.flatMap(item => item.settings.references.map(plotReferenceKey)));
  const added = additions.filter(reference => !known.has(plotReferenceKey(reference)));
  const references = [...panel.settings.references.map(reference => ({ ...reference })), ...added.map(reference => ({ ...reference }))];
  if (panel.settings.type === 'xy' && references.length !== 2) throw new Error('目标 XY 图需要恰好 2 条遥测。');
  if (panel.settings.type === 'xyz' && references.length !== 3) throw new Error('目标 XYZ 图需要恰好 3 条遥测。');
  const addedSeries = defaultPlotSettings(panel.settings.type, added).series;
  panel.settings = { ...panel.settings, references, series: [...panel.settings.series, ...addedSeries] };
  const allReferences = [...new Map(panels.flatMap(item => item.settings.references)
    .map(reference => [plotReferenceKey(reference), reference])).values()];
  return { references: allReferences,
    layout: { ...layout, kind: 'plot', plotPanels: panels, plotSettings: panel.settings } };
}

const isPlotType = (value: unknown): value is PlotType => value === 'time' || value === 'step' || value === 'xy' || value === 'xyz';
const finiteRangeSpec = (value: unknown): value is AxisRange => Boolean(value && typeof value === 'object'
  && typeof (value as AxisRange).automatic === 'boolean'
  && ((value as AxisRange).min === undefined || Number.isFinite((value as AxisRange).min))
  && ((value as AxisRange).max === undefined || Number.isFinite((value as AxisRange).max)));
const validReference = (value: unknown): value is Reference => Boolean(value && typeof value === 'object'
  && typeof (value as Reference).sourceId === 'string'
  && typeof (value as Reference).packetId === 'string'
  && typeof (value as Reference).telemetryId === 'string'
  && (value as Reference).telemetryId.length > 0);
const validSelection = (type: PlotType, references: unknown[]): references is Reference[] => {
  const valid = references.filter(validReference);
  if (valid.length !== references.length) return false;
  const keys = valid.map(reference => plotReferenceKey(reference));
  if (new Set(keys).size !== keys.length) return false;
  return type === 'time' || type === 'step' ? references.length > 0
    : type === 'xy' ? references.length >= 2 : references.length === 3;
};

export function createPlotTemplate(name: string, settings: PlotSettings, id = createTemplateId()): PlotTemplate {
  const cleanName = name.trim();
  if (!cleanName) throw new Error('模板名称不能为空。');
  if (!isPlotType(settings.type) || !validSelection(settings.type, settings.references))
    throw new Error('图表模板必须包含有效类型和遥测引用。');
  const options = {
    series: settings.series.map(series => ({ ...normalizePlotSeries(series), reference: { ...series.reference } })),
    view3d: { ...settings.view3d },
    referenceLines: restoreReferenceLines(settings.referenceLines),
    showLegend: settings.showLegend,
    legend: {...settings.legend, sizeMode:settings.legend.sizeMode??'auto'},
  };
  const axes = Object.fromEntries((['x', 'left', 'right', 'y', 'z'] as const)
    .map(axis => [axis, { ...settings.axes[axis] }])) as Record<PlotAxis, AxisRange>;
  return { id, name: cleanName, type: settings.type,
    references: settings.references.map(reference => ({ ...reference })), axes, options };
}

export function settingsFromTemplate(template: unknown): PlotSettings | undefined {
  if (!template || typeof template !== 'object') return undefined;
  const value = template as Partial<PlotTemplate>;
  if (typeof value.id !== 'string' || !value.id || typeof value.name !== 'string' || !value.name.trim() || !isPlotType(value.type)
    || !Array.isArray(value.references) || !validSelection(value.type, value.references)) return undefined;
  const base = defaultPlotSettings(value.type, value.references);
  const suppliedAxes = value.axes;
  if (suppliedAxes && (['x', 'left', 'right', 'y', 'z'] as const).every(axis => finiteRangeSpec(suppliedAxes[axis]))) {
    base.axes = Object.fromEntries((['x', 'left', 'right', 'y', 'z'] as const)
      .map(axis => [axis, { ...suppliedAxes[axis] }])) as Record<PlotAxis, AxisRange>;
  }
  const options = value.options;
  if (options && Array.isArray(options.series)) {
    base.series = value.references.map((reference, index) => {
      const saved = options.series!.find(item => validReference(item?.reference)
        && plotReferenceKey(item.reference) === plotReferenceKey(reference));
      if (!saved || typeof saved.color !== 'string' || typeof saved.visible !== 'boolean'
        || (saved.axis !== 'left' && saved.axis !== 'right')
        || (saved.style !== 'line' && saved.style !== 'step')) return base.series[index]!;
      return { ...normalizePlotSeries(saved), reference: { ...reference } };
    });
  }
  if (options?.view3d && Number.isFinite(options.view3d.azimuth) && Number.isFinite(options.view3d.elevation)
    && Number.isFinite(options.view3d.zoom) && options.view3d.zoom > 0) base.view3d = { ...options.view3d };
  if (Array.isArray(options?.referenceLines)) base.referenceLines = restoreReferenceLines(options.referenceLines);
  if (typeof options?.showLegend === 'boolean') base.showLegend = options.showLegend;
  if (options?.legend && [options.legend.x,options.legend.y,options.legend.width,options.legend.height].every(Number.isFinite)) base.legend = normalizeLegend(options.legend);
  return base;
}

export function restorePlotSettings(value: unknown, references: Reference[], type: PlotType): PlotSettings {
  if (value && typeof value === 'object') {
    const session = value as Partial<PlotSettings>;
    if(isPlotType(session.type)&&Array.isArray(session.references)&&session.references.length===0){
      const restored=defaultPlotSettings(session.type,[]);
      if(session.axes&&(['x','left','right','y','z'] as const).every(axis=>finiteRangeSpec(session.axes![axis])))
        restored.axes=Object.fromEntries((['x','left','right','y','z'] as const).map(axis=>[axis,{...session.axes![axis]}])) as Record<PlotAxis,AxisRange>;
      if(session.view3d&&Number.isFinite(session.view3d.azimuth)&&Number.isFinite(session.view3d.elevation)&&Number.isFinite(session.view3d.zoom)&&session.view3d.zoom>0)
        restored.view3d={...session.view3d};
      if(Array.isArray(session.referenceLines))restored.referenceLines=restoreReferenceLines(session.referenceLines);
      if(typeof session.showLegend==='boolean')restored.showLegend=session.showLegend;
      if(session.legend&&[session.legend.x,session.legend.y,session.legend.width,session.legend.height].every(Number.isFinite))restored.legend=normalizeLegend(session.legend);
      return restored;
    }
    const restored = settingsFromTemplate({
      id: 'session', name: 'session', type: session.type, references: session.references, axes: session.axes,
      options: { series: session.series, view3d: session.view3d, referenceLines: session.referenceLines, showLegend: session.showLegend, legend:session.legend },
    });
    if (restored) return restored;
  }
  return defaultPlotSettings(type, references);
}

export function restorePlotPanel(panel:PlotPanelState):PlotPanelState {
  const settings=panel.settings;
  return {...panel,settings:restorePlotSettings(settings,settings?.references??[],settings?.type??'time')};
}

function createTemplateId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `plot-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function normalizeLinePattern(value: unknown): SeriesLinePattern {
  const name=String(value??'').toLowerCase().replaceAll('_','-');
  return name==='dash'||name==='dash-dot'||name==='dot'?name:'solid';
}

function normalizePlotSeries(value: PlotSeries): PlotSeries {
  return {...value,
    valueMode:value.valueMode==='raw'?'raw':'decoded',
    linePattern:normalizeLinePattern(value.linePattern),
    lineWidth:Number.isFinite(value.lineWidth)?Math.min(30,Math.max(.1,Number(value.lineWidth))):1.8,
  };
}

/** Moves one curve without weakening the variable-count rules of XY or XYZ panels. */
export function movePlotSeries(panels: PlotPanelState[], sourcePanelId: string, reference: Reference, targetPanelId: string): PlotPanelState[] {
  if(sourcePanelId===targetPanelId)return panels;
  const source=panels.find(panel=>panel.id===sourcePanelId),target=panels.find(panel=>panel.id===targetPanelId);
  if(!source||!target)return panels;
  const key=plotReferenceKey(reference),series=source.settings.series.find(item=>plotReferenceKey(item.reference)===key);
  if(!series||source.settings.type==='xyz')return panels;
  if(source.settings.type==='xy'&&plotReferenceKey(source.settings.references[0]!)===key)return panels;
  if(source.settings.type==='xy'&&source.settings.references.length<=2)return panels;
  if(target.settings.references.some(item=>plotReferenceKey(item)===key))return panels;
  if(target.settings.type==='xy'&&target.settings.references.length<2)return panels;
  if(target.settings.type==='xyz')return panels;
  return panels.map(panel=>{
    if(panel.id===sourcePanelId){
      const references=source.settings.references.filter(item=>plotReferenceKey(item)!==key);
      const settings={...source.settings,references,series:source.settings.series.filter(item=>plotReferenceKey(item.reference)!==key)};
      return {...panel,settings};
    }
    if(panel.id===targetPanelId){
      const settings={...target.settings,references:[...target.settings.references,{...series.reference}],series:[...target.settings.series,{...series,reference:{...series.reference}}]};
      return {...panel,settings};
    }
    return panel;
  });
}

export function finiteExtent(values: number[], fallback: [number, number] = [0, 1]): [number, number] {
  const finite = values.filter(Number.isFinite);
  if (finite.length === 0) return [...fallback];
  let min = Math.min(...finite), max = Math.max(...finite);
  if (min === max) {
    const pad = Math.max(Math.abs(min) * 0.05, 1);
    min -= pad;
    max += pad;
  } else {
    const pad = (max - min) * 0.04;
    min -= pad;
    max += pad;
  }
  return [min, max];
}

export function resolveRange(setting: AxisRange, values: number[], fallback: [number, number] = [0, 1]): [number, number] {
  if (setting.automatic) return finiteExtent(values, fallback);
  let min = Number.isFinite(setting.min) ? Number(setting.min) : fallback[0];
  let max = Number.isFinite(setting.max) ? Number(setting.max) : fallback[1];
  if (min === max) {
    const pad = Math.max(Math.abs(min) * 0.05, 1);
    min -= pad;
    max += pad;
  }
  if (min > max) [min, max] = [max, min];
  return [min, max];
}

export function panRange(range: [number, number], pixels: number, width: number): [number, number] {
  if (!Number.isFinite(pixels) || !Number.isFinite(width) || width <= 0) return [...range];
  const shift = -pixels / width * (range[1] - range[0]);
  return [range[0] + shift, range[1] + shift];
}

export function zoomRange(range: [number, number], factor: number, anchor = 0.5): [number, number] {
  if (!Number.isFinite(factor) || factor <= 0 || range[0] >= range[1]) return [...range];
  const span = Math.max((range[1] - range[0]) / factor, Number.EPSILON);
  const safeAnchor = Math.min(1, Math.max(0, anchor));
  const valueAtAnchor = range[0] + (range[1] - range[0]) * safeAnchor;
  return [valueAtAnchor - span * safeAnchor, valueAtAnchor + span * (1 - safeAnchor)];
}

export function niceTicks(range: [number, number], count = 6): number[] {
  const span = range[1] - range[0];
  if (!Number.isFinite(span) || span <= 0 || count < 2) return [];
  const rough = span / (count - 1), power = 10 ** Math.floor(Math.log10(rough)), fraction = rough / power;
  const step = (fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10) * power;
  const first = Math.ceil(range[0] / step) * step;
  const result: number[] = [];
  for (let value = first; value <= range[1] + step * 1e-9 && result.length < 100; value += step) result.push(Number(value.toPrecision(14)));
  return result;
}

export function scalePoint(value: number, range: [number, number], extent: [number, number], invert = false): number {
  const ratio = (value - range[0]) / Math.max(range[1] - range[0], Number.EPSILON);
  const bounded = Math.min(1, Math.max(0, ratio));
  return invert ? extent[1] - bounded * (extent[1] - extent[0]) : extent[0] + bounded * (extent[1] - extent[0]);
}

export const LIVE_PLOT_HOVER_MAX_DISTANCE_PX = 16;

export function isolatedPlotPoints<T extends PlotPoint>(points: ReadonlyArray<T | null>): T[] {
  const isolated: T[] = [];
  let segment: T[] = [];
  const finish = () => {
    if (segment.length === 1) isolated.push(segment[0]!);
    segment = [];
  };
  for (const point of points) {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
      finish();
      continue;
    }
    segment.push(point);
  }
  finish();
  return isolated;
}

export function findNearestPlotPoint<T extends PlotPoint>(
  points: ReadonlyArray<T>,
  cursorX: number,
  cursorY: number,
  scaleX: number,
  scaleY: number,
  options: { monotonicX?: boolean; maxDistancePx?: number } = {},
): { point: T; distance: number } | undefined {
  if (!points.length) return undefined;
  const maxDistancePx = options.maxDistancePx ?? LIVE_PLOT_HOVER_MAX_DISTANCE_PX;
  let best: { point: T; distance: number } | undefined;
  const evaluate = (point: T) => {
    const dxCss = (point.x - cursorX) * scaleX;
    const dyCss = (point.y - cursorY) * scaleY;
    const distance = Math.hypot(dxCss, dyCss);
    if (distance <= maxDistancePx && (!best || distance < best.distance)) {
      best = { point, distance };
    }
  };
  if (options.monotonicX !== false) {
    const maxDxSvg = maxDistancePx / Math.max(scaleX, 1e-6);
    let low = 0, high = points.length;
    while (low < high) {
      const middle = low + ((high - low) >> 1);
      if (points[middle]!.x < cursorX) low = middle + 1;
      else high = middle;
    }
    for (let index = low - 1; index >= 0; --index) {
      const point = points[index]!;
      if (cursorX - point.x > maxDxSvg) break;
      evaluate(point);
    }
    for (let index = low; index < points.length; ++index) {
      const point = points[index]!;
      if (point.x - cursorX > maxDxSvg) break;
      evaluate(point);
    }
    return best;
  }
  for (let index = 0; index < points.length; ++index) evaluate(points[index]!);
  return best;
}

export function linePath(points: (PlotPoint | null)[], style: SeriesStyle = 'line'): string {
  let result = '', previous: PlotPoint | null = null;
  for (const point of points) {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) { previous = null; continue; }
    if (!previous) result += `M${point.x},${point.y}`;
    else if (style === 'step') result += `H${point.x}V${point.y}`;
    else result += `L${point.x},${point.y}`;
    previous = point;
  }
  return result;
}

export function project3D(points: (PlotPoint3D | null)[], ranges: { x: [number, number]; y: [number, number]; z: [number, number] }, view: View3DSpec, extent: { x: number; y: number; width: number; height: number }): (ScreenPoint | null)[] {
  const azimuth = view.azimuth * Math.PI / 180, elevation = Math.min(89, Math.max(-89, view.elevation)) * Math.PI / 180;
  const ca = Math.cos(azimuth), sa = Math.sin(azimuth), ce = Math.cos(elevation), se = Math.sin(elevation);
  const zoom = Math.min(10, Math.max(0.15, view.zoom));
  const scale = Math.min(extent.width, extent.height) * 0.72 * zoom;
  return points.map(point => {
    if (!point || ![point.x, point.y, point.z].every(Number.isFinite)) return null;
    const x = (point.x - ranges.x[0]) / (ranges.x[1] - ranges.x[0]) - 0.5;
    const y = (point.y - ranges.y[0]) / (ranges.y[1] - ranges.y[0]) - 0.5;
    const z = (point.z - ranges.z[0]) / (ranges.z[1] - ranges.z[0]) - 0.5;
    const rotatedX = x * ca - y * sa;
    const rotatedY = x * sa + y * ca;
    const projectedY = rotatedY * ce - z * se;
    return { x: extent.x + extent.width / 2 + rotatedX * scale, y: extent.y + extent.height / 2 - projectedY * scale };
  });
}
