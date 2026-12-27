import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { reportVerdictLabels as verdictLabels } from '../../vtsuite-library-ui/src/report-types.js';
import type { ExportReport, RenderReportPlot, ReportExport, ReportItem, ReportRun, ReportVariable } from '../../vtsuite-library-ui/src/report-types.js';

import { addReportVariables, CurveModeSelect, ReportVariableChoices, selectedReportVariables, reportVariableKey as identity } from '../../vtsuite-library-ui/src/judgement-output.js';
import type { TelemetryBrowseRequest, VTSuiteWorkbench } from '../../vtsuite-library-ui/src/workbench.js';
import { usePanelVisible } from '../../vtsuite-library-ui/src/retained-panel.js';

type Locations = {sources: {id: string; displayName: string; path: string}[]; defaultRoot: string};
const useDraftEffect = typeof window === 'undefined' ? useEffect : React.useLayoutEffect;
type PreviewProps = {
  runs: ReportRun[];
  renderPlot: RenderReportPlot;
  onExport: ExportReport;
  rememberDraft?(draft: import('./report-controller.js').ReportDraft): void;
  onClose(): void;
  locations?: Locations;
  variables?: ReportVariable[];
  telemetry?: VTSuiteWorkbench['telemetrySelection'];
  restore?(): void;
  onOpen?(path: string, folder: boolean): void;
};
type Figure = {item: ReportItem; indices: number[]};
type PlotResult = Awaited<ReturnType<RenderReportPlot>>;

const unique = (variables: ReportVariable[]) => [...new Map(variables.map(v => [identity(v), v])).values()];
const allPlotVariables = (item: ReportItem) => unique([...item.variables, ...item.options?.variables ?? []]);
const stepSelection = (item: ReportItem) => !item.ruleId && !item.plotOnly && !item.calculations?.length;
function plotVariables(item: ReportItem) {
  if (!stepSelection(item)) return allPlotVariables(item);
  const linked = new Set(item.variables.map(identity));
  const picked = selectedReportVariables(item.variables, item.options?.plotVariableKeys);
  const references = (item.options?.variables ?? []).filter(v => !linked.has(identity(v)));
  return unique([...picked, ...references]);
}
const uuid = /[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}/i;
const displayName = (value: string, fallback: string) => value && !uuid.test(value) ? value : fallback;
const telemetryLabel = (value: string) => value.replace(/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\/[^/]*\//gi, '');
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const isPlotted = (item: ReportItem) => item.selected && item.plot;
function unavailable(run: ReportRun, item: ReportItem) {
  if (!run.databasePath) return item.plotOnly ? '未关联遥测记录，无法出图。' : '未关联遥测记录，可导出文字结果。';
  if (!item.startNs || !item.endNs || !/^\d+$/.test(item.startNs) || !/^\d+$/.test(item.endNs) ||
      BigInt(item.endNs) < BigInt(item.startNs)) return item.plotOnly ? '没有完整的绘图时间区间。' : '没有完整的时间区间，可导出文字结果。';
  return '';
}
function plotAction(run: ReportRun, item: ReportItem) {
  if (item.plotOnly) return !item.plot && item.warning ? item.warning : '';
  if (!item.selected && !item.ruleId) return '请先勾选此项，纳入结果表。';
  return unavailable(run, item);
}
const dateOptions: Intl.DateTimeFormatOptions = {timeZone: 'Asia/Shanghai', hour12: false,
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'};
const dateTime = new Intl.DateTimeFormat('zh-CN', dateOptions);
const dateTimeMs = new Intl.DateTimeFormat('zh-CN', {...dateOptions, fractionalSecondDigits: 3});

// A group never crosses recordings, judgement windows or different threshold reference curves.
function figuresFor(run: ReportRun) {
  const groups = new Map<string, Figure>();
  run.items.forEach((item, index) => {
    if (!isPlotted(item)) return;
    const opts = item.options ?? {};
    const variables = plotVariables(item);
    const hasSource = item.variables.length && variables.some(v=>identity(v) === identity(item.variables[0]));
    const thresholds = opts.showThresholds === false || !hasSource ? [] : item.thresholds ?? [];
    const group = opts.group?.trim();
    const key = JSON.stringify([
      item.plotOnly ? ['plot', index] : item.ruleId ? 'rule' : 'step',
      group ? ['group', group] : ['auto', item.ruleId, variables.map(identity), opts.title?.trim()],
      item.phaseId, item.startNs, item.endNs, item.violationNs, opts.beforeSec ?? 5, opts.afterSec ?? 5,
      opts.curveMode ?? 'inputs', item.rawVariables?.map(identity),
      opts.showWindow !== false, opts.showCommands !== false, opts.showThresholds !== false,
      thresholds, thresholds.length && variables.length ? identity(variables[0]) : null,
      // Invalid entries must never inherit another curve simply by sharing a group label.
      !variables.length || !item.startNs || !item.endNs ? index : null,
    ]);
    const existing = groups.get(key);
    if (existing) {
      existing.indices.push(index);
      existing.item.directVariables = unique([...(existing.item.directVariables ?? existing.item.variables),
        ...(item.directVariables ?? item.variables)]);
      existing.item.variables = unique([...existing.item.variables, ...variables]);
      if (item.calculations?.length) existing.item.calculations = [...existing.item.calculations ?? [], ...item.calculations];
      if (group) existing.item.options = {...existing.item.options, title: group};
    } else {
      groups.set(key, {indices: [index], item: {...item, variables, thresholds}});
    }
  });
  return [...groups.values()].map(group => {
    const {item} = group;
    // Split direct traces only. Computed curves need all of their operands in
    // one query, and explicit overlays must share one set of axes.
    const split = !item.calculations?.length && item.options?.plotLayout !== 'overlay'
      && item.variables.length > 4;
    const count = split ? Math.ceil(item.variables.length / 4) : 1;
    const pages = Array.from({length:count}, (_,i) => {
      if (!split) return item;
      const title = (item.options?.title || item.name) + '（' + (i+1) + '/' + count + '）';
      return {...item, options:{...item.options, title}, variables:item.variables.slice(4*i,4*i+4), thresholds:i ? [] : item.thresholds};
    });
    return {...group,pages};
  });
}

async function draw(run: ReportRun, item: ReportItem, render: RenderReportPlot): Promise<PlotResult> {
  const reason = unavailable(run, item);
  if (reason) return {png: '', warning: reason};
  if (!item.variables.length) return {png: '', warning: Array.isArray(item.options?.plotVariableKeys)
    ? '未选择出图变量，仅导出文字结果。' : '此项没有关联遥测。请添加要查看的遥测曲线。'};
  try {
    const result = await render(run, item);
    return result.png || result.warning ? result : {png: '', warning: '该时段没有可用的遥测样本。'};
  } catch (error) {
    return {png: '', warning: message(error) || '历史查询失败，请重试。'};
  }
}

/** Expand only checked plots; never change the archived data. Read one figure at a time. */
export async function prepareReport(input: ReportExport, renderPlot: RenderReportPlot): Promise<ReportExport> {
  const runs: ReportRun[] = [];
  for (const run of input.runs) {
    const items = run.items.map(({png, caption, extraFigures, ...item}) => ({...item, plot: isPlotted(item)} as ReportItem));
    for (const {item, indices, pages} of figuresFor(run)) {
      const [first, ...peers] = indices;
      const pictures: NonNullable<ReportItem['extraFigures']> = [];
      const warnings: string[] = [];
      for (const page of pages) {
        const result = await draw(run, page, renderPlot);
        const title = page.options?.title || page.name;
        if (result.warning) warnings.push((pages.length > 1 ? title + ' ' : '') + result.warning);
        if (!result.png) continue;
        const conclusion = item.plotOnly ? '' : peers.length
          ? indices.map(i => run.items[i].name + ' ' + verdictLabels[run.items[i].verdict]).join('，')
          : [pages.length === 1 && item.actual, verdictLabels[item.verdict]].filter(Boolean).join(' · ');
        pictures.push({png:result.png, title, caption:[result.caption, conclusion].filter(Boolean).join(' · ') || undefined});
      }
      const [main, ...extraFigures] = pictures;
      items[first] = {...items[first], plot: !!main, png:main?.png, caption:main?.caption,
        ...(extraFigures.length ? {extraFigures} : {}),
        options: pages.length > 1 && main ? {...item.options, title:main.title} : item.options,
        warning: [item.warning, ...warnings].filter(Boolean).join(' ') || undefined};
      for (const i of peers) {
        items[i] = {...items[i], plot: false, caption: main ? '同图 · ' + (item.options?.title || item.name) : undefined,
          warning: [items[i].warning, ...warnings].filter(Boolean).join(' ') || undefined};
      }
    }
    runs.push({...run, items});
  }
  return {...input, runs};
}

function formatDate(date: Date) {
  return Number.isFinite(date.getTime()) ? dateTime.format(date) : '—';
}
function dateNs(ns?: string) {
  const date = ns && /^-?\d+$/.test(ns) ? new Date(Number(BigInt(ns) / 1_000_000n)) : undefined;
  return date && Number.isFinite(date.getTime()) ? dateTimeMs.format(date) : '—';
}
function range(start: string, end: string, day?: string) {
  const short = (text: string, date?: string) => date && text.startsWith(date + ' ') ? text.slice(11) : text;
  if (start === '—') return end === '—' ? '' : '截至 ' + short(end, day);
  if (end === '—') return '始于 ' + short(start, day);
  return short(start, day) + ' 至 ' + short(end, start.slice(0, 10));
}

function runInfo(run: ReportRun) {
  const start = formatDate(new Date(run.startedAtUtc || ''));
  const end = formatDate(new Date(run.finishedAtUtc || ''));
  const status = ({INCOMPLETE:'未完成',STOPPED:'已停止', ABORTED:'已中止', COMPLETED:'已完成', ERROR:'出错'} as Record<string,string>)[run.status];
  const database = run.databasePath?.split(/[\\/]/).pop();
  return {status, date: start.slice(0,10), period:range(start,end), database:database && displayName(database, '')};
}

export function reportFolder(path: string) {
  const end = Math.max(path.lastIndexOf('/'),path.lastIndexOf('\\'));
  return end < 0 ? '报告目录' : path.slice(0, end + 1);
}

function fileStem(run: ReportRun, title: string) {
  const stamp = new Date(run.startedAtUtc || Date.now());
  const date = Number.isFinite(stamp.getTime()) ? stamp.toLocaleDateString('sv-SE', {timeZone:'Asia/Shanghai'}) : '';
  return [title.trim().replace(/^[. ]+/, '').slice(0, 52) || '报告', date, (run.evidenceSha256 || run.runId).slice(-10)]
    .filter(Boolean).join('-').replace(/[<>:"/\\|?*]/g, '_') + '.docx';
}

function Counts({items}: {items: ReportItem[]}) {
  const count = (key: ReportItem['verdict']) => items.filter(item => !item.plotOnly && item.verdict === key).length;
  const pass = count('PASS'), fail = count('FAIL');
  return <div className="vtr-counts">
    {pass > 0 && <span data-verdict="PASS">通过 {pass}</span>}{fail > 0 && <span data-verdict="FAIL">失败 {fail}</span>}
    {(['INCOMPLETE', 'NOT_RUN', 'SKIPPED_BY_SELECTION', 'SKIPPED'] as const).map(key => {
      const total = count(key);
      return total ? <span key={key} data-verdict={key}>{verdictLabels[key]} {total}</span> : null;
    })}
    {pass + fail > 0 && <span>通过率 {+(pass * 100 / (pass + fail)).toFixed(2)}%</span>}
  </div>;
}

// Merge the archive with the current protocol in the telemetry owner, including
// when that workspace is in another window. Never transfer the full protocol.
export function comparisonSelection(archived: ReportVariable[], item: ReportItem,
  done: (rows: ReportVariable[], restore: boolean) => void): TelemetryBrowseRequest {
  const excluded = allPlotVariables(item);
  const used = new Set(excluded.map(identity));
  let finished = false;
  const finish = (rows: ReportVariable[], restore = true) => {
    if (finished) return;
    finished = true;
    done(rows, restore);
  };
  return {
    ids: [], max: 30, title: '选择对比曲线',
    comparison: { archived: unique(archived).filter(v => !used.has(identity(v))), excluded },
    completed: rows => finish(addReportVariables([], rows).filter(v => !used.has(identity(v)))),
    cancelled: restore => finish([], restore),
  };
}

function ReferencePicker({item, browse, update}: {
  item: ReportItem; browse(): void; update(value: ReportItem): void;
}) {
  const references = item.options?.variables ?? [];
  const linked = new Set(item.variables.map(identity));
  const selectable = stepSelection(item);
  const chips = selectable ? unique(references).filter(v => !linked.has(identity(v))) : allPlotVariables(item);
  return <div className="vtr-variables" data-repeat-labels={selectable && new Set(item.variables.map(v => v.name || v.telemetryId)).size < item.variables.length}>
    {selectable && <ReportVariableChoices variables={item.variables} options={item.options}
      update={plotVariableKeys => update({...item, options:{...item.options, plotVariableKeys}})}/>}
    {!!chips.length && <div className="vtr-chips">
      <strong>{selectable ? '对比曲线' : item.calculations?.length ? '输入与对比遥测' : '图中遥测'}</strong>
      {chips.map(v => <span key={identity(v)} className="vtr-chip"
        title={[v.name && v.name !== v.telemetryId && telemetryLabel(v.name), telemetryLabel(v.telemetryId), displayName(v.packetId || '', ''), displayName(v.sourceId || '', '')].filter(Boolean).join(' · ')}>
        <span>{telemetryLabel(v.name || v.telemetryId)}
          {v.name && v.name !== v.telemetryId && <small> · {telemetryLabel(v.telemetryId)}</small>}
        </span>
        {item.plotOnly && <label><input type="checkbox" aria-label={telemetryLabel(v.name || v.telemetryId) + '阶梯线'}
          checked={item.options?.stepIds?.includes(v.telemetryId) ?? false} onChange={e => {
            const ids = new Set(item.options?.stepIds);
            if (e.target.checked) ids.add(v.telemetryId); else ids.delete(v.telemetryId);
            update({...item, options:{...item.options, stepIds:[...ids]}});
          }}/>阶梯线</label>}
        {!linked.has(identity(v)) && <button type="button" aria-label={'移除 ' + telemetryLabel(v.telemetryId)}
          onClick={() => update({...item, options: {...item.options, variables: references.filter(other => identity(v) !== identity(other))}})}>×</button>}
      </span>)}
    </div>}
    <button type="button" className="vtr-browse" onClick={browse}
      title={item.plotOnly ? undefined : '浏览选取对比曲线。对比曲线不参与判读。'}>浏览选取对比曲线…</button>
  </div>;
}

export function ReportPreview({runs: initial, rememberDraft, renderPlot, onExport, onClose, locations, variables = [], telemetry, restore, onOpen}: PreviewProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  const [runs, setRuns] = useState(() => initial.map(run => ({...run,
    items: run.items.map(row => plotAction(run, row) ? {...row, plot: false} : row)})));
  const [runIndex, setRunIndex] = useState(0);
  const [indices, setIndices] = useState(() => runs.map(entry => Math.max(0, entry.items.findIndex(isPlotted))));
  const index = indices[runIndex] ?? 0;
  const [title, setTitle] = useState(runs.length > 1 ? '合并测试报告' : displayName(runs[0]?.name ?? '', '测试报告'));
  const [filename, setFilename] = useState('');
  const [notes, setNotes] = useState('');
  useDraftEffect(() => {
    rememberDraft?.({title, notes, filename, runs});
  }, [rememberDraft, title, notes, filename, runs]);
  const [append, setAppend] = useState(false);
  const [confirmAppend, setConfirmAppend] = useState(false);
  const [target, setTarget] = useState('');
  const [sourceId, setSourceId] = useState('');
  const [relativePath, setRelativePath] = useState('测试报告');
  const [xlsx, setXlsx] = useState(false);
  const [images, setImages] = useState(false);
  const [settings, setSettings] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState<Awaited<ReturnType<ExportReport>> & {backupPath?: string; xlsxPath?: string; imagesPath?: string}>();
  const [exportedPlots, setExportedPlots] = useState(0);
  const [loaded, setLoaded] = useState<{key: string; result: PlotResult}>();
  const [reload, setReload] = useState(0);
  const run = runs[runIndex];
  const item = run?.items[index];
  const meta = useMemo(() => runs.map(runInfo), [runs]);
  const info = meta[runIndex];
  const stepTime = item && 'stepTime' in item && item.stepTime === true;
  const windowName = item?.plotOnly ? '绘图' : stepTime ? '步骤' : item?.runTime ? '运行' : '判读';
  const interval = item && range(dateNs(item.startNs), dateNs(item.endNs), info.date);
  const flat = useMemo(() => runs.flatMap(r => r.items), [runs]);
  const visible = usePanelVisible();
  const [browsing, setBrowsing] = useState(false);
  const groups = useMemo(() => runs.map(figuresFor), [runs]);
  const [pageIndex, setPageIndex] = useState(0);
  const plotCount = groups.flat().reduce((n, group) => n + (group.item.variables.length ? group.pages.length : 0), 0);
  const figure = groups[runIndex]?.find(group => group.indices.includes(index));
  const page = Math.min(pageIndex, (figure?.pages.length ?? 1)-1);
  const shown = figure?.pages[page];
  const source = locations?.sources.find(v => v.id === sourceId) || locations?.sources[0];

  // Bind preview and export to exactly the same parameters. Only keep a few HD captures in memory.
  const cache = useRef(new Map<string, Promise<PlotResult>>());
  const cacheKey = (r: ReportRun, row: ReportItem) => JSON.stringify([r.modelId, r.runId, r.databasePath, row]);
  const pictureKey = shown ? cacheKey(run, shown) : '';
  const image = loaded?.key === pictureKey ? loaded.result : undefined;
  const cachedRender = useMemo<RenderReportPlot>(() => (r, row) => {
    const key = cacheKey(r, row);
    const map = cache.current;
    const existing = map.get(key);
    if (existing) return existing;
    if (map.size >= 8) map.delete(map.keys().next().value!);
    const next = renderPlot(r, row);
    map.set(key, next);
    const clear = () => {if (map.get(key) === next) map.delete(key);};
    next.then(value => {if (!value.png) clear();}, clear);
    return next;
  }, [renderPlot]);

  useEffect(() => {
    const current = dialog.current;
    if (visible && !browsing && current?.isConnected && !current.open) current.showModal();
    return () => {if (current?.open) current.close();};
  }, [visible, browsing]);
  useEffect(() => {
    if (!shown) return;
    let active = true;
    const timeout = window.setTimeout(() => {
      void draw(run, shown, cachedRender).then(result => {
        if (active) setLoaded({key: pictureKey, result});
      });
    }, 220);
    return () => {active = false; window.clearTimeout(timeout);};
  }, [pictureKey, reload, cachedRender]);

  const main = useRef<HTMLElement>(null);
  useEffect(() => { main.current?.scrollTo({top: 0}); }, [runIndex, index, !!figure]);
  function refreshPlot() {
    cache.current.delete(pictureKey);
    setLoaded(undefined);
    setReload(v => v + 1);
  }

  function updateItem(r: number, i: number, data: ReportItem) {
    setReceipt(undefined); setError(''); setConfirmAppend(false);
    setPageIndex(0);
    setRuns(current => current.map((entry, j) => j === r ? {...entry, items: entry.items.map((v, k) => k === i ? data : v)} : entry));
  }
  function selectRules(r: number, mode:'issues'|'all'|'none') {
    setReceipt(undefined); setError(''); setConfirmAppend(false); setPageIndex(0);
    setRuns(current => current.map((entry,j) => j !== r ? entry : {...entry,items:entry.items.map((row,i) => {
      if (!row.ruleId || row.plotOnly) return row;
      const selected = mode === 'all' || mode === 'issues' &&
        (row.processAlert || row.verdict === 'FAIL' || row.verdict === 'INCOMPLETE');
      return {...row,selected,plot:selected && (row.plot || !!initial[r].items[i]?.plot)};
    })}));
  }
  const options = item?.options ?? {};
  const option = (changes: ReportItem['options']) => updateItem(runIndex, index, {...item, options: {...options, ...changes}});
  const show = (r: number, i: number) => {setPageIndex(0); setRunIndex(r); setIndices(current => current.map((old, k) => k === r ? i : old));};
  function browseComparison() {
    if (!telemetry) { setError('请先启用遥测显示。'); return; }
    const request = comparisonSelection([...run.items.flatMap(allPlotVariables), ...variables], item, (rows, goBack) => {
      setBrowsing(false);
      if (rows.length) option({ variables: [...options.variables ?? [], ...rows] });
      if (goBack) restore?.();
    });
    setError('');
    setBrowsing(true);
    const failure = telemetry.browse(request);
    if (failure) { request.cancelled(false); setError(failure); }
  }
  async function save() {
    if (busy) return;
    const name = append ? target.trim() : filename.trim() || fileStem(runs[0], title);
    if (!name || /[<>:"/\\|?*]/.test(name) || (append && !/\.docx$/i.test(name))) {
      setSettings(true);
      setError(append ? '请输入已有的 .docx 文件名。' : '请填写有效的文件名，目录在上方单独指定。');
      return;
    }
    if (append && !confirmAppend) {setConfirmAppend(true); return;}
    setConfirmAppend(false);
    setBusy('准备报告…'); setError(''); setReceipt(undefined);
    try {
      let done = 0;
      const input = await prepareReport({
        runs, title: title.trim() || '测试报告', filename: name, append, notes, sourceId: source?.id,
        relativePath: relativePath.trim(), xlsx, images,
      }, (r, row) => {
        setBusy('绘图 ' + (++done) + '/' + plotCount);
        return cachedRender(r, row);
      });
      setBusy('写入 Word…');
      const exported = await onExport(input);
      const warnings = input.runs.flatMap(r => r.items.filter(v => v.selected && v.warning).map(v => v.name + ' · ' + v.warning));
      setExportedPlots(input.runs.reduce((n, entry) => n + entry.items.filter(i => i.selected && i.plot && i.png).length, 0));
      setReceipt({...exported, warnings: [...new Set([...exported.warnings ?? [], ...warnings])]});
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy('');
    }
  }
  return <dialog className="vtr-preview" data-compact={!figure && flat.length <= 4 && runs.length === 1} ref={dialog} aria-labelledby={id} aria-busy={!!busy}
    onCancel={e => {e.preventDefault(); if (!busy) onClose();}}>
    <header><h2 id={id}>报告预览</h2>{flat.length > 1 && <Counts items={flat}/>}
      <button className="vtr-close" aria-label="关闭" onClick={onClose} disabled={!!busy}>×</button></header>
    <fieldset disabled={!!busy} className="vtr-main">
      <aside>
        <div className="vtr-titles"><span title="纳入报告结果表">入表</span><strong>{runs.length === 1 ? '报告条目' : runs.length + ' 次运行'}</strong><span title="预览曲线并加入报告">出图</span></div>
        {runs.map((entry, r) => {
          const rules = entry.items.filter(row => row.ruleId);
          const steps = entry.items.length - rules.length;
          const onRules = !!entry.items[indices[r]]?.ruleId;
          return <section key={entry.runId + r}>
            <div className="vtr-run-heading">
              <button className="vtr-run" aria-pressed={runIndex === r} onClick={() => show(r, indices[r])}>
                <strong>{displayName(entry.name, '运行 ' + (r+1))}</strong>
                <small>{[meta[r].status,entry.version,entry.mode].filter(Boolean).join('　')}</small>
                {meta[r].period && <small>北京时间　{meta[r].period}</small>}
              </button>
              {!!steps && !!rules.length && <div className="vtr-tabs" role="group" aria-label="报告条目">
                <button aria-pressed={!onRules} onClick={() => show(r, entry.items.findIndex(row => !row.ruleId))}>执行步骤 {steps}</button>
                <button aria-pressed={onRules} onClick={() => show(r, entry.items.findIndex(row => row.ruleId))}>过程判读 {rules.length}</button>
              </div>}
              {onRules && rules.some(row=>!row.plotOnly) && <div className="vtr-select-rules" role="group" aria-label="过程判读入表范围">
                <button title="包括发生过异常及未完成的判读，保留仅绘图项" onClick={()=>selectRules(r,'issues')}>异常及未完成</button>
                <button onClick={()=>selectRules(r,'all')}>全部入表</button>
                <button title="清空勾选后可逐项选择，保留仅绘图项" onClick={()=>selectRules(r,'none')}>清空入表</button>
              </div>}
            </div>
            {entry.items.map((row, i) => onRules === !!row.ruleId && <React.Fragment key={row.id + i}>
              {onRules && row.ruleGroup !== entry.items[i-1]?.ruleGroup && row.ruleGroup &&
                <div className="vtr-rule-group" title={row.ruleGroup}>{displayName(row.ruleGroup, '过程判读')}</div>}
              <div className="vtr-row" data-active={r === runIndex && i === index}>
                {row.plotOnly ? <span aria-hidden="true">—</span> : <input type="checkbox" checked={row.selected} title="纳入报告结果表" aria-label={'纳入结果表 ' + displayName(row.name, String(i+1))}
                  onChange={e => {show(r, i); updateItem(r, i, {...row, selected: e.target.checked, plot: e.target.checked && row.plot});}}/>}
                <button onClick={() => show(r, i)} title={displayName(row.name,'第 ' + (i+1) + ' 项')}>
                  <span>{displayName(row.name, '第 ' + (i+1) + ' 项')}</span><small data-verdict={row.verdict}>{row.plotOnly ? '仅绘图' : row.processAlert && row.verdict !== 'FAIL' ? '曾异常' : verdictLabels[row.verdict]}</small>
                </button>
                <input type="checkbox" checked={isPlotted(row)} disabled={!!plotAction(entry, row)}
                  aria-label={'出图 ' + displayName(row.name, String(i+1))}
                  title={plotAction(entry, row) || (isPlotted(row) ? row.plotOnly ? '取消出图' : '取消曲线，保留文字结果' : '预览曲线并加入报告')}
                  onChange={e => {show(r, i); updateItem(r, i, {...row, plot: e.target.checked, selected:row.plotOnly ? e.target.checked : row.selected || e.target.checked});}}/>
              </div>
            </React.Fragment>)}
          </section>;
        })}
      </aside>
      {run && item && figure && <div className="vtr-control-panel">
        <div className="vtr-tools vtr-plot-controls">
          <div className="vtr-margins">
            {(['beforeSec', 'afterSec'] as const).map((field, n) => <label key={field}>{n ? '向后' : '向前'}
              <input type="number" value={options[field] ?? (item.plotOnly ? 0 : 5)} min={0} max={86400} step="any"
                onChange={e => option({[field]: Math.min(86400, Math.max(0, Number(e.target.value) || 0))})}/> s</label>)}
          </div>
          {item.plotOnly && <label>曲线布局<select aria-label="曲线布局" value={options.plotLayout ?? 'separate'}
            onChange={e => option({plotLayout:e.target.value === 'overlay' ? 'overlay' : 'separate'})}>
            <option value="separate">上下分图</option><option value="overlay">同图叠加</option>
          </select></label>}
          {!item.plotOnly && !!item.calculations?.length && <CurveModeSelect value={options.curveMode}
            onChange={curveMode => option({curveMode})}/>}
          <div className="vtr-flags">
            {([['showThresholds','阈值'], ['showWindow',windowName + '区间'], ['showCommands','发令']] as const).map(([field, label]) =>
              !(item.plotOnly && field === 'showThresholds') && <label key={field}><input type="checkbox" checked={options[field] !== false}
                onChange={e => option({[field]: e.target.checked})}/>{label}</label>)}
          </div>
          {image?.png && <button onClick={refreshPlot}>刷新曲线</button>}
        </div>
        <ReferencePicker key={runIndex + '-' + index} item={item}
          browse={browseComparison}
          update={data => updateItem(runIndex, index, data)}/>
        <div className="vtr-plot-labels">
          <label>图名<input value={options.title ?? ''} placeholder={displayName(item.name, '图名')} maxLength={128} onChange={e => option({title: e.target.value})}/></label>
          {!item.plotOnly && <label title="同组且时间窗和阈值兼容的曲线自动合并">分组<input value={options.group ?? ''} placeholder="自动" maxLength={64}
            onChange={e => option({group: e.target.value})}/></label>}
        </div>
      </div>}
      <main ref={main}>
        {run && <>
          {item ? <>
            <div className="vtr-summary">
              <div className="vtr-summary-line">
                <div className="vtr-summary-text">
                  <h3><span data-verdict={item.verdict}>{item.plotOnly ? '仅绘图' : verdictLabels[item.verdict]}</span>
                    <strong title={displayName(item.name, '第 ' + (index+1) + ' 项')}>{displayName(item.name, '第 ' + (index+1) + ' 项')}</strong>
                  </h3>
                  {!item.plotOnly && <p className="vtr-result">{telemetryLabel(item.actual) || '暂无实测记录'}</p>}
                </div>
                <div className="vtr-meta">
                  {item.phaseName&&<span>所属阶段　{item.phaseName}</span>}
                  {interval && <span title={windowName + '时段　' + interval}>{windowName}时段　{interval}</span>}
                  {info.database && <span title={'遥测记录　'+info.database}>{info.database}</span>}
                  {image?.png && <button type="button" className="vtr-enlarge" {...{popovertarget: id + '-large'}}>放大查看</button>}
                </div>
              </div>
              {item.warning && <p className="vtr-warning">{item.warning}</p>}
            </div>
            {figure ? <>
              {figure.pages.length > 1 && <div className="vtr-pages">
                <button type="button" disabled={!page} onClick={()=>setPageIndex(page-1)}>上一张</button>
                <span>第 {page+1} / {figure.pages.length} 张　{shown?.variables.length} 个变量</span>
                <button type="button" disabled={page+1 === figure.pages.length} onClick={()=>setPageIndex(page+1)}>下一张</button>
              </div>}
              <figure aria-busy={!image}>
                {!image ? <p role="status">正在读取{windowName}时段的遥测数据…</p> :
                  image.png ? <>
                    <div className="vtr-canvas">
                      <div className="vtr-picture">
                        <img alt={displayName(item.name,'') + ' ' + windowName + '时段曲线'} src={'data:image/png;base64,' + image.png}/>
                        {!item.options?.title && figure.indices.length === 1 && shown && shown.variables.length <= 4 && !shown.calculations?.length &&
                          <span className="vtr-title-slot" aria-hidden="true"
                            data-window={options.showWindow === false ? undefined : item.plotOnly ? '绘图区间' : '判读区间'}/>}
                      </div>
                    </div>
                    {image.warning && <p className="vtr-warning" role="status">{image.warning}</p>}
                    <div id={id + '-large'} className="vtr-large" {...{popover:'auto'}} role="dialog" aria-label="曲线大图">
                      <div className="vtr-large-tools">
                        <strong>曲线预览{figure.pages.length > 1 && <> · 第 {page+1} / {figure.pages.length} 张</>}</strong>
                        <label><input type="checkbox"/>原图大小</label>
                        <button type="button" {...{popovertarget: id + '-large', popovertargetaction:'hide'}}>关闭大图</button>
                      </div>
                      <div className="vtr-large-scroll">
                        <img alt={displayName(item.name,'') + ' ' + windowName + '时段曲线大图'} src={'data:image/png;base64,' + image.png}/>
                      </div>
                    </div>
                    {image.caption && <figcaption>{image.caption}</figcaption>}
                  </> : <div className="vtr-plot-error" role="status">
                    <strong>未生成曲线</strong><span>{image.warning}</span>
                    {!!figure.item.variables.length && <button type="button" onClick={refreshPlot}>重新出图</button>}
                  </div>}
              </figure>
              {figure.indices.length > 1 && <small>合并曲线 · {figure.indices.map(i => run.items[i].name).join('、')}</small>}
            </> : !item.plotOnly && plotAction(run, item) && <small>{plotAction(run, item)}</small>}
          </> : <p className="vtr-empty">该次运行没有判读条目。</p>}
          {!!run.anomalies.length && <details><summary>异常记录（{run.anomalies.length}）</summary>
            <ul>{run.anomalies.map((text, i) => <li key={i}>{telemetryLabel(text)}</li>)}</ul></details>}
        </>}
      </main>
    </fieldset>
    <fieldset disabled={!!busy} className="vtr-output" onChange={() => {setReceipt(undefined); setError(''); setConfirmAppend(false);}}>
      <label className="vtr-wide">结论与备注<textarea rows={1} placeholder={runs.length > 1 ? '写入本次导出的各项测试结论' : '写入测试结论，保留自动判定'} maxLength={4000} value={notes}
        onChange={e => setNotes(e.target.value)}/></label>
      {settings && <div className="vtr-settings">
        <label>报告标题<input value={title} maxLength={150} onChange={e => setTitle(e.target.value)}/></label>
        <label>{append ? '已有文档' : '文件名称'}<input key={String(append)}
          value={append ? target : filename} onChange={e => (append ? setTarget : setFilename)(e.target.value)}
          placeholder={append ? '当前目录中的已有文件名，例如 测试报告.docx' : '留空自动命名'}/></label>
        <label>保存位置{locations?.sources.length ? <select title={source?.path} value={source?.id || ''}
          onChange={e => setSourceId(e.target.value)}>
          {locations.sources.map(loc => <option key={loc.id} value={loc.id}>{loc.displayName}</option>)}
        </select> : <span className="vtr-default-root" title={locations?.defaultRoot}>默认目录</span>}</label>
        <label>子目录<input placeholder="根目录" value={relativePath} onChange={e => setRelativePath(e.target.value)}/></label>
        <div className="vtr-flags">
          <label><input type="checkbox" checked={xlsx} onChange={e => setXlsx(e.target.checked)}/>附带 Excel</label>
          <label><input type="checkbox" checked={images} onChange={e => setImages(e.target.checked)}/>另存图片</label>
        </div>
        {(source || locations?.defaultRoot) && <small>{[source?.path || locations?.defaultRoot, relativePath].filter(Boolean).join('\\')}</small>}
      </div>}
    </fieldset>
    {confirmAppend && <div className="vtr-feedback" role="status">将先备份「{target}」，再在文档末尾追加 {runs.length} 次运行。
      <button onClick={() => setConfirmAppend(false)}>暂不追加</button></div>}
    {error && <div className="vtr-feedback" role="alert">{error}</div>}
    {receipt && <div role="status" className="vtr-feedback">
      <strong>{append ? '已追加到文档' : '报告已生成'}</strong>
      {!onOpen && <p>保存位置　{reportFolder(receipt.path)}</p>}
      {onOpen && <><button onClick={() => onOpen(receipt.path, false)}>打开文件</button>
        <button onClick={() => onOpen(receipt.path, true)}>定位文件夹</button></>}
      {receipt.backupPath && <p>原文档备份　{receipt.backupPath}</p>}
      {receipt.xlsxPath && <p>已附带 Excel</p>}
      {receipt.imagesPath && <p>已另存图片</p>}
      {!!receipt.warnings?.length && <details><summary>导出提示（{receipt.warnings.length}）</summary>
        {receipt.warnings.map((warning, i) => <p key={i}>{warning}</p>)}</details>}
    </div>}
    <footer>
      <span role="status">{busy || ('入表 ' + flat.filter(i => i.selected && !i.plotOnly).length + ' 项 · ' +
        (receipt ? '已导出 ' + exportedPlots : '计划出图 ' + plotCount) + ' 张')}</span>
      <button disabled={!!busy} aria-expanded={settings} onClick={() => setSettings(!settings)}>导出设置</button>
      <select disabled={!!busy} value={append ? 'append' : 'new'} aria-label="导出方式" onChange={e => {
        setAppend(e.target.value === 'append'); setSettings(true); setReceipt(undefined); setError(''); setConfirmAppend(false);
      }}>
        <option value="new">{runs.length > 1 ? '合并新建 Word' : '新建 Word'}</option>
        <option value="append">追加到已有 Word</option>
      </select>
      <button disabled={!!busy} onClick={onClose}>{receipt ? '完成' : '取消'}</button>
      <button disabled={!!busy || !runs.length} className="vtr-primary" onClick={() => void save()}>
        {confirmAppend ? '确认追加' : append ? '追加报告' : runs.length > 1 ? '合并导出' : '生成 Word'}</button>
    </footer>
  </dialog>;
}
