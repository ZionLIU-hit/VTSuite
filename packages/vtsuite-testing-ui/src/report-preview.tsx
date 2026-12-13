import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ExportReport, RenderReportPlot, ReportExport, ReportItem, ReportRun, ReportVariable } from '../../vtsuite-library-ui/src/report-types.js';

type Locations = {sources: {id: string; displayName: string; path: string}[]; defaultRoot: string};
type PreviewProps = {
  runs: ReportRun[];
  renderPlot: RenderReportPlot;
  onExport: ExportReport;
  onClose(): void;
  locations?: Locations;
  variables?: ReportVariable[];
  onOpen?(path: string, folder: boolean): void;
};
type Figure = {item: ReportItem; indices: number[]};
type PlotResult = Awaited<ReturnType<RenderReportPlot>>;

const verdictLabels = {PASS: '通过', FAIL: '失败', INCOMPLETE: '未完成', SKIPPED: '跳过', INFO: '记录'};
const identity = (v: ReportVariable) => JSON.stringify([v.sourceId ?? '', v.packetId ?? '', v.telemetryId]);
const unique = (variables: ReportVariable[]) => [...new Map(variables.map(v => [identity(v), v])).values()];
const plotVariables = (item: ReportItem) => unique([...item.variables, ...item.options?.variables ?? []]);
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const isPlotted = (item: ReportItem) => item.selected && item.plot;
const canPlot = (run: ReportRun, item: ReportItem) => Boolean(run.databasePath && item.startNs && item.endNs);
const dateOptions: Intl.DateTimeFormatOptions = {timeZone: 'Asia/Shanghai', hour12: false,
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'};
const dateTime = new Intl.DateTimeFormat('zh-CN', dateOptions);
const dateTimeMs = new Intl.DateTimeFormat('zh-CN', {...dateOptions, fractionalSecondDigits: 3});

// A group never crosses recordings, judgement windows or different threshold reference curves.
function figuresFor(run: ReportRun): Figure[] {
  const groups = new Map<string, Figure>();
  run.items.forEach((item, index) => {
    if (!isPlotted(item)) return;
    const opts = item.options ?? {};
    const variables = plotVariables(item);
    const thresholds = opts.showThresholds === false ? [] : item.thresholds ?? [];
    const group = opts.group?.trim();
    const key = JSON.stringify([
      group ? ['group', group] : ['auto', variables.map(identity), opts.title?.trim()],
      item.startNs, item.endNs, item.violationNs, opts.beforeSec ?? 5, opts.afterSec ?? 5,
      opts.showWindow !== false, opts.showCommands !== false, opts.showThresholds !== false,
      thresholds, thresholds.length && variables.length ? identity(variables[0]) : null,
      // Invalid entries must never inherit another curve simply by sharing a group label.
      !variables.length || !item.startNs || !item.endNs ? index : null,
    ]);
    const existing = groups.get(key);
    if (existing) {
      existing.indices.push(index);
      existing.item.variables = unique([...existing.item.variables, ...variables]);
      if (group) existing.item.options = {...existing.item.options, title: group};
    } else {
      groups.set(key, {indices: [index], item: {...item, variables}});
    }
  });
  return [...groups.values()];
}

async function draw(run: ReportRun, item: ReportItem, render: RenderReportPlot): Promise<PlotResult> {
  if (!run.databasePath) return {png: '', warning: '未关联遥测数据库，仅保留判读结果。'};
  if (!item.variables.length) return {png: '', warning: '未选择绘图变量。'};
  if (!item.startNs || !item.endNs) return {png: '', warning: '缺少判读时间，无法出图。'};
  try {
    const result = await render(run, item);
    return result.png || result.warning ? result : {png: '', warning: '没有可用曲线。'};
  } catch (error) {
    return {png: '', warning: message(error)};
  }
}

/** Expand only checked plots; never change the archived data. Read one figure at a time. */
export async function prepareReport(input: ReportExport, renderPlot: RenderReportPlot): Promise<ReportExport> {
  const runs: ReportRun[] = [];
  for (const run of input.runs) {
    const items = run.items.map(({png, caption, ...item}) => ({...item, plot: isPlotted(item)} as ReportItem));
    for (const {item, indices} of figuresFor(run)) {
      const [first, ...peers] = indices;
      const result = await draw(run, item, renderPlot);
      const conclusion = peers.length
        ? indices.map(i => run.items[i].name + ' ' + verdictLabels[run.items[i].verdict]).join('，')
        : [item.actual, verdictLabels[item.verdict]].filter(Boolean).join(' · ');
      items[first] = {...item, ...result, caption: result.png ? [result.caption, conclusion].filter(Boolean).join(' · ') : undefined,
        warning: [item.warning, result.warning].filter(Boolean).join(' ') || undefined};
      for (const i of peers) {
        items[i] = {...items[i], plot: false, caption: result.png ? '同图 · ' + (item.options?.title || item.name) : undefined,
          warning: [items[i].warning, result.warning].filter(Boolean).join(' ') || undefined};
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
function fileStem(run: ReportRun, title: string) {
  const stamp = new Date(run.startedAtUtc || Date.now());
  const date = Number.isFinite(stamp.getTime()) ? stamp.toLocaleDateString('sv-SE', {timeZone:'Asia/Shanghai'}) : '';
  return [title.trim().replace(/^[. ]+/, '').slice(0, 52) || '报告', date, (run.evidenceSha256 || run.runId).slice(-10)]
    .filter(Boolean).join('-').replace(/[<>:"/\\|?*]/g, '_') + '.docx';
}

function Counts({items}: {items: ReportItem[]}) {
  const count = (key: ReportItem['verdict']) => items.filter(item => item.verdict === key).length;
  const pass = count('PASS'), fail = count('FAIL'), pending = count('INCOMPLETE'), skipped = count('SKIPPED');
  return <div className="vtr-counts">
    <span data-verdict="PASS">通过 {pass}</span><span data-verdict="FAIL">失败 {fail}</span>
    {pending > 0 && <span>未完成 {pending}</span>}{skipped > 0 && <span>跳过 {skipped}</span>}
    {pass + fail > 0 && <span>通过率 {+(pass * 100 / (pass + fail)).toFixed(2)}%</span>}
  </div>;
}

function ReferencePicker({item, choices, update}: {
  item: ReportItem; choices: ReportVariable[]; update(value: ReportItem): void;
}) {
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const listId = useId();
  const references = item.options?.variables ?? [];
  const linked = new Set(item.variables.map(identity));
  const key = (v: ReportVariable) => [v.telemetryId, v.name !== v.telemetryId && v.name, v.sourceId, v.packetId].filter(Boolean).join(' · ');
  const options = choices.filter(v => !linked.has(identity(v)) && key(v).toLowerCase().includes(text.trim().toLowerCase()));
  function change(variables: ReportVariable[]) {
    update({...item, options: {...item.options, variables}});
    setText(''); setError('');
  }
  function add() {
    const id = text.trim();
    if (!id) return;
    const matches = choices.filter(v => key(v) === id || v.telemetryId === id || v.name === id);
    if (matches.length > 1) return setError('有多个同名变量，请选择具体来源。');
    const variable = matches[0] || {telemetryId: id};
    if (plotVariables(item).some(v => identity(v) === identity(variable))) return setError('该变量已在图中。');
    change([...references, variable]);
  }
  return <div className="vtr-variables">
    <span>绘图变量</span>
    {plotVariables(item).map(v => <span key={identity(v)} className="vtr-chip" title={key(v)}>
      {v.name || v.telemetryId}
      {!linked.has(identity(v)) && <button type="button" aria-label={'移除 ' + v.telemetryId}
        onClick={() => change(references.filter(other => identity(v) !== identity(other)))}>×</button>}
    </span>)}
    <div className="vtr-inline"><input list={listId} aria-label="附加遥测" placeholder="输入遥测 ID" value={text} maxLength={256}
      onKeyDown={e => {if (e.key === 'Enter' && !e.nativeEvent.isComposing) {e.preventDefault(); add();}}}
      onChange={e => {setText(e.target.value); setError('');}}/>
    <datalist id={listId}>{options.slice(0, 100).map(v => <option key={identity(v)} value={key(v)}/>)}</datalist>
    <button type="button" disabled={!text.trim()} onClick={add}>添加</button></div>
    {error && <span role="alert">{error}</span>}
  </div>;
}

export function ReportPreview({runs: initial, renderPlot, onExport, onClose, locations, variables = [], onOpen}: PreviewProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  const [runs, setRuns] = useState(() => initial.map(run => ({...run,
    items: run.items.map(row => canPlot(run, row) ? row : {...row, plot: false})})));
  const [runIndex, setRunIndex] = useState(0);
  const [index, setIndex] = useState(() => Math.max(0, runs[0]?.items.findIndex(isPlotted) ?? 0));
  const [title, setTitle] = useState(runs.length > 1 ? '合并测试报告' : runs[0]?.name || '测试报告');
  const [filename, setFilename] = useState(() => initial.length ? fileStem(initial[0], title) : '');
  const [notes, setNotes] = useState('');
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
  const [loaded, setLoaded] = useState<{key: string; result: PlotResult}>();
  const [reload, setReload] = useState(0);
  const run = runs[runIndex];
  const item = run?.items[index];
  const flat = useMemo(() => runs.flatMap(r => r.items), [runs]);
  const choices = useMemo(() => unique([...flat.flatMap(plotVariables), ...variables]), [flat, variables]);
  const groups = useMemo(() => runs.map(figuresFor), [runs]);
  const plotCount = groups.reduce((n, group) => n + group.length, 0);
  const figure = groups[runIndex]?.find(group => group.indices.includes(index));
  const source = locations?.sources.find(v => v.id === sourceId) || locations?.sources[0];

  // Bind preview and export to exactly the same parameters. Only keep a few HD captures in memory.
  const cache = useRef(new Map<string, Promise<PlotResult>>());
  const cacheKey = (r: ReportRun, row: ReportItem) => JSON.stringify([r.modelId, r.runId, r.databasePath, row]);
  const pictureKey = figure ? cacheKey(run, figure.item) : '';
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
    if (!current?.open) current?.showModal();
    return () => {if (current?.open) current.close();};
  }, []);
  useEffect(() => {
    if (!figure) return;
    let active = true;
    const timeout = window.setTimeout(() => {
      void draw(run, figure.item, cachedRender).then(result => {
        if (active) setLoaded({key: pictureKey, result});
      });
    }, 220);
    return () => {active = false; window.clearTimeout(timeout);};
  }, [pictureKey, reload, cachedRender]);

  function updateItem(r: number, i: number, data: ReportItem) {
    setRuns(current => current.map((entry, j) => j === r ? {...entry, items: entry.items.map((v, k) => k === i ? data : v)} : entry));
  }
  const options = item?.options ?? {};
  const option = (changes: ReportItem['options']) => updateItem(runIndex, index, {...item, options: {...options, ...changes}});
  const show = (r: number, i: number) => {setRunIndex(r); setIndex(i);};
  async function save() {
    if (busy) return;
    const name = (append ? target : filename).trim();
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
      setReceipt({...exported, warnings: [...new Set([...exported.warnings ?? [], ...warnings])]});
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy('');
    }
  }
  return <dialog className="vtr-preview" ref={dialog} aria-labelledby={id} aria-busy={!!busy}
    onCancel={e => {e.preventDefault(); if (!busy) onClose();}}>
    <header><h2 id={id}>报告预览</h2><Counts items={flat}/>
      <button className="vtr-close" aria-label="关闭" onClick={onClose} disabled={!!busy}>×</button></header>
    <fieldset disabled={!!busy} className="vtr-main" onChange={() => {setReceipt(undefined); setError(''); setConfirmAppend(false);}}>
      <aside>
        <div className="vtr-titles"><span>结果</span><strong>{runs.length} 次运行</strong><span>出图</span></div>
        {runs.map((entry, r) => <section key={entry.runId + r}>
          <button className="vtr-run" aria-pressed={runIndex === r} onClick={() => show(r, 0)}>
            <strong>{entry.name}</strong>
            <small>{formatDate(new Date(entry.startedAtUtc || ''))} · {entry.items.length} 项</small>
          </button>
          {entry.items.map((row, i) => <div className="vtr-row" key={row.id + i} data-active={r === runIndex && i === index}>
            <input type="checkbox" checked={row.selected} aria-label={'纳入结果 ' + row.name}
              onChange={e => updateItem(r, i, {...row, selected: e.target.checked})}/>
            <button onClick={() => show(r, i)} title={row.name}>
              <span>{row.name}</span><small data-verdict={row.verdict}>{verdictLabels[row.verdict]}</small>
            </button>
            <input type="checkbox" checked={isPlotted(row)} aria-label={'出图 ' + row.name}
              disabled={!canPlot(entry, row)}
              onChange={e => {show(r, i); updateItem(r, i, {...row, selected: true, plot: e.target.checked});}}/>
          </div>)}
        </section>)}
      </aside>
      <main>
        {run && <>
          <div className="vtr-meta">
            <strong>{run.name}</strong>
            <span>北京时间 {formatDate(new Date(run.startedAtUtc || ''))} 至 {formatDate(new Date(run.finishedAtUtc || ''))}</span>
            {run.version && <span>版本 {run.version}</span>}
            {run.databasePath ? <span className="vtr-path" title={run.databasePath}>{run.databasePath.split(/[\\/]/).pop()}</span>
              : <span className="vtr-warning">未关联数据库，仅导出结果。</span>}
          </div>
          {!!run.anomalies.length && <details><summary>异常记录（{run.anomalies.length}）</summary>
            <ul>{run.anomalies.map((text, i) => <li key={i}>{text}</li>)}</ul></details>}
          {item ? <>
            <h3>{item.name}<span data-verdict={item.verdict}>{verdictLabels[item.verdict]}</span></h3>
            <dl>
              <dt>判读要求</dt><dd>{item.requirement || '—'}</dd>
              <dt>实测结果</dt><dd>{item.actual || '—'}</dd>
              {(item.startNs || item.endNs) && <><dt>时间区间</dt><dd>{dateNs(item.startNs)} 至 {dateNs(item.endNs)}</dd></>}
            </dl>
            {item.warning && <p className="vtr-warning">{item.warning}</p>}
            {figure ? <>
              <div className="vtr-tools">
                {(['beforeSec', 'afterSec'] as const).map((field, n) => <label key={field}>{n ? '向后' : '向前'}
                  <input type="number" value={options[field] ?? 5} min={0} max={86400} step="any"
                    onChange={e => option({[field]: Math.min(86400, Math.max(0, Number(e.target.value) || 0))})}/> 秒</label>)}
                {([['showThresholds','阈值'], ['showWindow','判读区间'], ['showCommands','发令']] as const).map(([field, label]) =>
                  <label key={field}><input type="checkbox" checked={options[field] !== false}
                    onChange={e => option({[field]: e.target.checked})}/>{label}</label>)}
                <button onClick={() => {cache.current.delete(pictureKey); setLoaded(undefined); setReload(v => v + 1);}}>刷新曲线</button>
              </div>
              <figure>
                {image?.png ? <img alt={item.name + ' 判读曲线'} src={'data:image/png;base64,' + image.png}/> :
                  !image && <p role="status">正在读取历史数据…</p>}
                {image?.warning && <p className="vtr-warning" role="status">{image.warning}</p>}
                {image?.caption && <figcaption>{image.caption}</figcaption>}
              </figure>
              <ReferencePicker key={runIndex + '-' + index} item={item} choices={choices}
                update={data => updateItem(runIndex, index, data)}/>
              <div className="vtr-tools">
                <label>图名<input value={options.title ?? ''} placeholder={item.name} maxLength={128} onChange={e => option({title: e.target.value})}/></label>
                <label title="同组且时间窗和阈值兼容的曲线自动合并">分组<input value={options.group ?? ''} placeholder="自动" maxLength={64}
                  onChange={e => option({group: e.target.value})}/></label>
              </div>
              {figure.indices.length > 1 && <small>合并曲线 · {figure.indices.map(i => run.items[i].name).join('、')}</small>}
            </> : <p className="vtr-empty">{!item.selected ? '该项未纳入结果表。' :
              !item.startNs || !item.endNs ? '该项缺少判读时间，仅保留结果。' :
              run.databasePath ? '勾选左侧「出图」可预览曲线。' : '仅保留结果。'}</p>}
          </> : <p className="vtr-empty">该次运行没有判读条目。</p>}
        </>}
      </main>
    </fieldset>
    <fieldset disabled={!!busy} className="vtr-output" onChange={() => {setReceipt(undefined); setError(''); setConfirmAppend(false);}}>
      <label className="vtr-wide">结论与备注<textarea rows={2} placeholder="可选" maxLength={4000} value={notes}
        onChange={e => setNotes(e.target.value)}/></label>
      {settings && <div className="vtr-settings">
        <label className="vtr-wide">报告标题<input value={title} maxLength={150} onChange={e => setTitle(e.target.value)}/></label>
        <div className="vtr-tools">
          <label>保存位置{locations?.sources.length ? <select title={source?.path} value={source?.id || ''}
            onChange={e => setSourceId(e.target.value)}>
            {locations.sources.map(loc => <option key={loc.id} value={loc.id}>{loc.displayName}</option>)}
          </select> : <span title={locations?.defaultRoot}>默认目录</span>}</label>
          <label>子目录<input placeholder="根目录" value={relativePath} onChange={e => setRelativePath(e.target.value)}/></label>
          <label><input type="checkbox" checked={xlsx} onChange={e => setXlsx(e.target.checked)}/>附带 Excel</label>
          <label><input type="checkbox" checked={images} onChange={e => setImages(e.target.checked)}/>另存图片</label>
        </div>
        <label className="vtr-wide">{append ? '已有文档' : '文件名称'}<input key={String(append)}
          value={append ? target : filename} onChange={e => (append ? setTarget : setFilename)(e.target.value)}
          placeholder={append ? '当前目录中的已有文件名，例如 测试报告.docx' : '报告文件名'}/></label>
        {(source || locations?.defaultRoot) && <small>{[source?.path || locations?.defaultRoot, relativePath].filter(Boolean).join('\\')}</small>}
      </div>}
    </fieldset>
    {confirmAppend && <div className="vtr-feedback" role="status">将先备份「{target}」，再在文档末尾追加 {runs.length} 次运行。
      <button onClick={() => setConfirmAppend(false)}>暂不追加</button></div>}
    {error && <div className="vtr-feedback" role="alert">{error}</div>}
    {receipt && <div role="status" className="vtr-feedback">
      <strong>{append ? '已追加 ' : '已生成 '}</strong>{receipt.path}
      {onOpen && <><button onClick={() => onOpen(receipt.path, false)}>打开文件</button>
        <button onClick={() => onOpen(receipt.path, true)}>定位文件夹</button></>}
      {receipt.backupPath && <p>原文档备份　{receipt.backupPath}</p>}
      {receipt.xlsxPath && <p>Excel　{receipt.xlsxPath}</p>}
      {receipt.imagesPath && <p>图片　{receipt.imagesPath}</p>}
      {!!receipt.warnings?.length && <details><summary>导出提示（{receipt.warnings.length}）</summary>
        {receipt.warnings.map((warning, i) => <p key={i}>{warning}</p>)}</details>}
    </div>}
    <footer>
      <span role="status">{busy || ('已选 ' + flat.filter(i => i.selected).length + ' 项 · ' + plotCount + ' 张图')}</span>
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
