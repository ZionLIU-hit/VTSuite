import { useSearchHighlight } from '../../vtsuite-library-ui/src/search-highlight.js';
import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';
import React, { useEffect, useMemo, useState } from 'react';
import { statusLabels, statusTone, type Call } from './model.js';
import { readRunMetaStore, readableRunText, type FailureAttributionKind } from './run-meta.js';
import type { MonitorTarget } from './controller.js';

export type RecordSummary = {
  runId: string; name: string; mode: string; status: string; specificationId?: string;
  publicationRevision?: number; startedAtUtc?: string; finishedAtUtc?: string;
  archivedAtUtc?: string; stepCount?: number; abnormalCount?: number;
};
type RecordList = { records: RecordSummary[]; nextOffset?: number | null; total?: number };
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
  const [error, setError] = useState('');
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
    if (!onReport || exporting || !checked.length) return;
    setExporting(true);
    try { await onReport(checked); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setExporting(false); }
  }
  return <section className="vt-record-explorer" aria-label="历史记录" aria-busy={loading}>
    <div className="vt-run-explorer-search">
      <input type="search" aria-label="搜索历史记录" placeholder="名称、日期或结果" title="多个关键词用空格分隔" value={query} onChange={e => setQuery(e.target.value)}/>
      <button type="button" disabled={loading} aria-label="刷新历史记录" onClick={() => {
        setOffset(0); refresh(n => n + 1);
      }}><span aria-hidden="true">↻</span><span className="vt-run-refresh-text">刷新</span></button>
    </div>
    {error && <p role="alert" className="vt-run-explorer-hint">{error}</p>}
    <div className="vt-run-explorer-list" data-list="history">
      {!visible.length && !loading && !error && <p className="vt-run-explorer-hint">{keyword
        ? list.nextOffset != null ? '正在搜索更早记录…' : '没有匹配的记录' : '暂无历史记录'}</p>}
      {visible.map(({item, index, tag, time}) => {
        const selected = target.runId === item.runId;
        const attribute = meta[item.runId]?.attribution;
        const details = [title(item), mode(item), time, result(item), tag, attribute?.reason,
          meta[item.runId]?.dutVersion, item.stepCount && item.stepCount + ' 步'].filter(Boolean).join('　');
        return <div key={item.runId} className={'vt-run-tree-row vt-record-row' + (selected ? ' is-selected' : '')}>
          {onReport && <input type="checkbox" title="选择此记录生成报告" aria-label={'选择报告 ' + title(item) + ' ' + time}
            checked={checked.includes(item.runId)} disabled={exporting} onChange={e => setChecked(e.currentTarget.checked
              ? [...checked, item.runId] : checked.filter(id => id !== item.runId))}/>}
          <button type="button" title={details} aria-current={selected ? 'true' : undefined}
            onClick={() => select(item.runId, precedingRecord(records, index))}>
            <span className="vt-record-line"><strong>{highlight(title(item))}</strong><b data-tone={statusTone(item.status)}>{highlight(result(item))}</b></span>
            <small>{time && <span>{highlight(time)}</span>}<span>{highlight(mode(item))}</span></small>
            {(tag || !!item.abnormalCount || item.publicationRevision != null) && <small>
              {item.publicationRevision != null && <span>第 {item.publicationRevision} 版</span>}
              {tag && <span className="vt-record-attribution">{highlight(tag)}{attribute?.kind === 'SPEC_DEFECT' && '（作废）'}</span>}
              {!!item.abnormalCount && <span className="vt-record-alert">异常 {item.abnormalCount}</span>}
            </small>}
          </button>
        </div>;
      })}
      {loading ? <p role="status" className="vt-run-explorer-hint">正在读取…</p> :
        list.nextOffset != null && <button type="button" className="vt-run-open-review" onClick={() => {
          if (offset === list.nextOffset) refresh(n => n + 1);
          else setOffset(list.nextOffset!);
        }}>
          加载更多（{records.length}{list.total != null ? ' / ' + list.total : ''}）</button>}
    </div>
    {onReport && checked.length > 0 && <div className="vt-record-report-actions">
      <button type="button" disabled={exporting} onClick={() => void exportSelection()}>
        {checked.length > 1 ? '合并报告' : '查看报告'}（{checked.length}）</button>
      <button type="button" disabled={exporting} onClick={() => setChecked([])}>清空</button>
    </div>}
  </section>;
}
