import { useSearchHighlight } from '../../vtsuite-library-ui/src/search-highlight.js';
import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';
import React, { useEffect, useMemo, useState } from 'react';
import { statusLabels, statusTone, type Call } from './model.js';
import { deleteRunMeta, readRunMetaStore, readableRunText, type FailureAttributionKind } from './run-meta.js';
import type { MonitorTarget } from './controller.js';

export type RecordSummary = {
  runId: string; name: string; mode: string; status: string; specificationId?: string;
  publicationRevision?: number; startedAtUtc?: string; finishedAtUtc?: string;
  archivedAtUtc?: string; stepCount?: number; abnormalCount?: number;
};
type PendingWarning = { count: number; files: Array<{ fileName: string; code: string }> };
type RecordList = { records: RecordSummary[]; nextOffset?: number | null; total?: number; pendingWarning?: PendingWarning };

export function PendingRecordWarning({ warning }: { warning?: PendingWarning }) {
  if (!warning?.count) return null;
  const details = warning.files.map(item => `${item.fileName}（${item.code}）`).join('\n');
  return <p role="status" className="vt-run-explorer-hint" title={details}>
    {warning.count} 份待归档文件异常，已保留原件。请检查 {warning.files[0]?.fileName}{warning.count > 1 ? ' 等文件' : ''}。
  </p>;
}
const mode = (item: RecordSummary) => item.mode === 'JUDGE' ? '伴随判读' : '主动执行';
const title = (item: RecordSummary) => readableRunText(item.name) || '测试运行';
const result = (item: RecordSummary) => statusLabels[item.status] ?? item.status;
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
export const attributions: Record<FailureAttributionKind, string> = { SPEC_DEFECT: '细则误设', SW_DEFECT: '软件缺陷', PENDING: '待查' };
export function recordTime(item: RecordSummary) {
  const time = Date.parse(item.finishedAtUtc ?? item.archivedAtUtc ?? item.startedAtUtc ?? '');
  return Number.isFinite(time) ? dateFormat.format(time).replaceAll('/', '-') : '';
}

// Files arrive newest first. Do not suggest a later run as the comparison baseline.
export function precedingRecord(items: RecordSummary[], index: number) {
  const current = items[index];
  if (!current) return;
  return items.slice(index + 1).find(other => other.runId !== current.runId &&
    (current.specificationId && other.specificationId ? current.specificationId === other.specificationId
      : !!current.name && current.name === other.name))?.runId;
}

export function RecordExplorer({ modelId, active, target, call, select, onReport, refreshTick }: {
  modelId: string; active: boolean; target: Extract<MonitorTarget, { kind: 'record' }>; call: Call;
  select(runId: string, previousRunId?: string): void; refreshTick?: number;
  onReport?(ids: string[]): Promise<void>;
}) {
  const [query, setQuery] = useState('');
  const highlight = useSearchHighlight(query);
  const [checked, setChecked] = useState<string[]>([]);
  const [offset, setOffset] = useState(0);
  const [revision, refresh] = useState(0);
  const [list, setList] = useState<RecordList>({ records: [] });
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const busy = exporting || deleting;
  const meta = useMemo(() => readRunMetaStore(modelId).runs, [modelId, refreshTick, revision]);
  useEffect(() => {
    let stale = false;
    setLoading(true);
    setError('');
    void call<RecordList>('test.record.list', { offset, limit: 30 }).then(page => {
      if (stale) return;
      setList(prior => {
        const entries = offset ? [...prior.records, ...page.records] : page.records;
        return { ...page, records: [...new Map(entries.map(item => [item.runId, item])).values()] };
      });
    }).catch(reason => {
      if (!stale) setError(reason instanceof Error ? reason.message : String(reason));
    }).finally(() => { if (!stale) setLoading(false); });
    return () => { stale = true; };
  }, [call, modelId, offset, revision]);

  const records = list.records;
  useEffect(() => {
    if (!active || loading || error || !records.length) return;
    const index = records.findIndex(item => item.runId === target.runId);
    if (index < 0 && target.runId && list.nextOffset != null) {
      setOffset(list.nextOffset);
      return;
    }
    const nextIndex = Math.max(index, 0);
    const id = records[nextIndex].runId;
    const previous = precedingRecord(records, nextIndex);
    if (target.runId !== id || target.previousRunId !== previous) select(id, previous);
  }, [active, records, target, loading, error, select, list.nextOffset]);

  const keyword = query.trim();
  const entries = useMemo(() => records.map((item, index) => {
    const attribution = meta[item.runId]?.attribution;
    const tag = attribution && attributions[attribution.kind];
    const time = recordTime(item);
    return { item, index, tag, time };
  }), [records, meta]);
  const visible = useMemo(() => {
    const matches = createSearchMatcher(keyword);
    return entries.filter(({item, tag, time}) => {
      const info = meta[item.runId];
      return matches([title(item), mode(item), item.mode, result(item), item.status, time, tag, info?.dutVersion,
        info?.attribution?.reason, item.specificationId, item.runId, item.stepCount ? item.stepCount + '步' : '',
        item.abnormalCount ? '异常 ' + item.abnormalCount : '', item.publicationRevision ? '第' + item.publicationRevision + '版' : '']);
    });
  }, [entries, keyword, meta]);

  // Keep the original record order and comparison baseline. Search older summaries
  // only while a query is active, stopping once a page of matches is available.
  useEffect(() => {
    const next = list.nextOffset;
    if (!active || !keyword || error || loading || next == null || next <= offset || visible.length >= 30) return;
    const timer = setTimeout(() => setOffset(next), 240);
    return () => clearTimeout(timer);
  }, [active, keyword, error, loading, offset, list.nextOffset, visible.length]);

  async function exportSelection() {
    if (!onReport || busy || !checked.length) return;
    setExporting(true);
    try { await onReport(checked); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setExporting(false); }
  }
  async function deleteSelection(ids: string[]) {
    if (busy || !ids.length) return;
    const prompt = ids.length === 1
      ? '确认删除这条历史记录？删除后将移除对应归档文件且无法恢复。'
      : `确认删除选中的 ${ids.length} 条历史记录？删除后将移除对应归档文件且无法恢复。`;
    if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(prompt)) return;
    setDeleting(true);
    setError('');
    try {
      const response = await call<{ deleted?: string[] }>('test.record.delete', { runIds: ids });
      const deletedSet = new Set(response.deleted?.length ? response.deleted : ids);
      deleteRunMeta(modelId, [...deletedSet]);
      const remaining = records.filter(item => !deletedSet.has(item.runId));
      setList(prior => ({
        ...prior,
        records: remaining,
        ...(prior.total != null ? { total: Math.max(0, prior.total - deletedSet.size) } : {}),
      }));
      setChecked(prior => prior.filter(id => !deletedSet.has(id)));
      if (deletedSet.has(target.runId)) {
        if (remaining.length) select(remaining[0].runId, precedingRecord(remaining, 0));
        else select('', undefined);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setDeleting(false);
    }
  }
  return <section className="vt-record-explorer" aria-label="历史记录" aria-busy={loading}>
    <div className="vt-run-explorer-search">
      <input type="search" aria-label="搜索历史记录" placeholder="名称、日期或结果" title="多个关键词用空格分隔" value={query} onChange={e => setQuery(e.target.value)}/>
      <button type="button" className="vt-run-search-icon" disabled={loading} title="刷新历史记录" aria-label="刷新历史记录" onClick={() => {
        setOffset(0); refresh(n => n + 1);
      }}><span aria-hidden="true">↻</span></button>
    </div>
    {error && <p role="alert" className="vt-run-explorer-hint">{error}</p>}
    {!error && <PendingRecordWarning warning={list.pendingWarning}/>}
    <div className="vt-run-explorer-list" data-list="history">
      {!visible.length && !loading && !error && <p className="vt-run-explorer-hint">{keyword
        ? list.nextOffset != null ? '正在搜索更早记录…' : '没有匹配的记录' : '暂无历史记录'}</p>}
      {visible.map(({item, index, tag, time}, position) => {
        const day=time.slice(0,10);
        const newDay=!position || day!==visible[position-1].time.slice(0,10);
        const selected = target.runId === item.runId;
        const attribute = meta[item.runId]?.attribution;
        const version=item.publicationRevision != null ? '第 '+item.publicationRevision+' 版' : '';
        const attribution=tag && attribute?.kind==='SPEC_DEFECT' ? tag+'（作废）' : tag;
        const details = [title(item), mode(item), time, result(item), version, attribution, attribute?.reason,
          item.abnormalCount && '异常 '+item.abnormalCount+' 条',
          meta[item.runId]?.dutVersion, item.stepCount && item.stepCount + ' 步'].filter(Boolean).join('　');
        return <React.Fragment key={item.runId}>
          {newDay && <div className="vt-record-day">{day ? highlight(day) : '时间未记录'}</div>}
          <div className={'vt-run-tree-row vt-record-row' + (selected ? ' is-selected' : '')}>
          <input type="checkbox" title="选择此记录" aria-label={'选择记录 ' + title(item) + ' ' + time}
            checked={checked.includes(item.runId)} disabled={busy} onChange={e => setChecked(e.currentTarget.checked
              ? [...checked, item.runId] : checked.filter(id => id !== item.runId))}/>
          <button type="button" title={details} aria-label={details} aria-current={selected ? 'true' : undefined}
            onClick={() => select(item.runId, precedingRecord(records, index))}>
            <span className="vt-record-name">{highlight(title(item))}</span>
            <span className="vt-record-mode">{highlight(mode(item))}</span>
            {version && <span className="vt-record-version">{version}</span>}
            {attribution && <span className="vt-record-attribution">{highlight(attribution)}</span>}
            {time && <time>{highlight(time.slice(11))}</time>}
            <span className="vt-record-result" data-tone={statusTone(item.status)} data-alert={!!item.abnormalCount || !!tag || undefined}>
              {highlight(result(item))}
            </span>
          </button>
          <button type="button" className="vt-record-delete" title="删除此历史记录" aria-label={'删除记录 ' + title(item) + ' ' + time}
            disabled={busy} onClick={() => void deleteSelection([item.runId])}>
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round">
              <path d="M2 4h12M6 2h4M4 4l.6 10h6.8L12 4M6.8 7v4M9.2 7v4"/>
            </svg>
          </button>
          </div>
        </React.Fragment>;
      })}
      {loading ? <p role="status" className="vt-run-explorer-hint">正在读取…</p> :
        list.nextOffset != null && <button type="button" className="vt-run-open-review" onClick={() => {
          if (offset === list.nextOffset) refresh(n => n + 1);
          else setOffset(list.nextOffset!);
        }}>
          加载更多（{records.length}{list.total != null ? ' / ' + list.total : ''}）</button>}
    </div>
    {checked.length > 0 && <div className="vt-record-report-actions">
      {onReport && <button type="button" disabled={busy} onClick={() => void exportSelection()}>
        {checked.length > 1 ? '合并报告' : '查看报告'}（{checked.length}）</button>}
      <button type="button" className="vt-record-batch-delete" disabled={busy} onClick={() => void deleteSelection(checked)}>
        删除（{checked.length}）</button>
      <button type="button" disabled={busy} onClick={() => setChecked([])}>清空</button>
    </div>}
  </section>;
}
