import { useSearchHighlight, ClearSearch } from '../../vtsuite-library-ui/src/search-highlight.js';
import React, { useEffect, useState } from 'react';

export type IssueSeverity = 'error' | 'warning' | 'all';
export type ProtocolIssue = Record<string, any>;

interface IssuePanelProps {
  issues: ProtocolIssue[];
  severity: IssueSeverity;
  query: string;
  errorTotal: number;
  warningTotal: number;
  issueTotal: number;
  matchedTotal: number;
  offset: number;
  nextOffset?: number | null;
  loading?: boolean;
  onSeverity(value: IssueSeverity): void;
  onQuery(value: string): void;
  onNext(): void;
  onLocate(issue: ProtocolIssue, edit: boolean): void;
}

const valueText = (value: unknown) =>
  value === undefined || value === null || value === '' ? '—' : String(value);

function positionText(issue: ProtocolIssue) {
  const table = issue.table_index ?? issue.source_table_index ?? issue.sourceTableIndex;
  const row = issue.row_index ?? issue.source_row_index ?? issue.sourceRowIndex;
  const draftRow = issue.draftRowIndex ?? issue.draft_row_index;
  const line = issue.xml_line ?? issue.line ?? issue.lineNumber;
  const column = issue.xml_column ?? issue.column ?? issue.columnNumber;
  const cells: string[] = [];
  if (table !== undefined) cells.push('表 ' + (Number(table) + 1));
  if (row !== undefined) cells.push('行 ' + (Number(row) + 1));
  if (draftRow !== undefined) cells.push('草稿行 ' + (Number(draftRow) + 1));
  if (line !== undefined) cells.push('XML ' + line + (column !== undefined ? ':' + column : ''));
  const packet = issue.packetName ?? issue.packet_name ?? issue.packetId ?? issue.packet_id;
  if (packet) cells.push('分包 ' + String(packet));
  return cells.join(' · ') || '协议级问题';
}

export function IssuePanel({ issues, severity, query, errorTotal, warningTotal,
  issueTotal, matchedTotal, offset, nextOffset, loading, onSeverity, onQuery,
  onNext, onLocate }: IssuePanelProps) {
  const [search, setSearch] = useState(query);
  const highlight = useSearchHighlight(query);
  useEffect(() => setSearch(query), [query]);
  const commitSearch = () => onQuery(search.trim());

  return <section className="vtm-diagnostic-panel" aria-label="协议诊断">
    <nav className="vtm-diagnostic-tabs" aria-label="诊断级别">
      <button type="button" aria-pressed={severity === 'error'} onClick={() => onSeverity('error')}>
        错误 <b>{errorTotal}</b>
      </button>
      <button type="button" aria-pressed={severity === 'warning'} onClick={() => onSeverity('warning')}>
        警告 <b>{warningTotal}</b>
      </button>
      <button type="button" aria-pressed={severity === 'all'} onClick={() => onSeverity('all')}>
        全部 <b>{issueTotal}</b>
      </button>
      <span className="vtm-flex"/>
      <span className="vtm-diagnostic-match">匹配 {matchedTotal}</span>
      <input aria-label="筛选诊断" placeholder="ID、字段、错误码、说明"
        value={search} onChange={event => setSearch(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter') commitSearch(); }}/>
      <ClearSearch label="清空诊断搜索" value={search || query} onClear={() => { setSearch(''); onQuery(''); }}/>
      <button type="button" disabled={loading} onClick={commitSearch}>筛选</button>
    </nav>
    <div className="vtm-diagnostic-scroll" aria-busy={!!loading}>
      {!issues.length && <p className="vtm-diagnostic-empty">{loading ? '正在读取诊断…' : '没有匹配的问题。'}</p>}
      {issues.map((issue, index) => {
        const level = String(issue.severity ?? 'info').toLowerCase();
        const id = issue.telemetryId ?? issue.telemetry_id ?? issue.id;
        const name = issue.name ?? issue.telemetryName ?? issue.telemetry_name;
        const label = level === 'error' ? '错误' : level === 'warning' ? '警告' : '提示';
        const field = issue.field ?? issue.field_name ?? issue.fieldName;
        const source = issue.sourceName ?? issue.groupName ?? issue.sourceId ?? issue.source_id;
        return <article className={'vtm-diagnostic-row vtm-diagnostic-' + level}
          key={JSON.stringify([issue.sourceId ?? issue.source_id, issue.table_index ?? issue.source_table_index,
            issue.row_index ?? issue.source_row_index, issue.code, index])}>
          <div className="vtm-diagnostic-summary">
            <span className="vtm-diagnostic-level">{label}</span>
            <strong>{highlight(valueText(id))}</strong>
            {name && <span>{highlight(String(name))}</span>}
            {field && <span>字段 {highlight(String(field))}</span>}
            {source && <span>{highlight(String(source))}</span>}
            <small>{highlight(positionText(issue))}</small>
          </div>
          <p>{highlight(String(issue.message ?? issue.text ?? issue.code ?? '未提供问题说明。'))}</p>
          {(issue.functionCode || issue.functionName || issue.parameters)
            && <details><summary>原始换算信息</summary>
              {issue.functionCode && <p>函数代码：{highlight(String(issue.functionCode))}</p>}
              {issue.functionName && <p>函数名称：{highlight(String(issue.functionName))}</p>}
              {issue.parameters && <p>函数参数：{highlight(JSON.stringify(issue.parameters))}</p>}
              {issue.originalValue !== undefined && issue.originalValue !== null
                && <p>原始系数：{highlight(valueText(issue.originalValue))}</p>}
            </details>}
          {issue.hint && <details><summary>修正建议</summary><p>{highlight(String(issue.hint))}</p></details>}
          {issue.suggestion && !issue.hint
            && <details><summary>修正建议</summary><p>{highlight(String(issue.suggestion))}</p></details>}
          <footer>
            <button type="button" onClick={() => onLocate(issue, false)}>定位</button>
            <button type="button" onClick={() => onLocate(issue, true)}>定位并编辑</button>
            <button type="button" onClick={() => {
              const text = [
                valueText(id), valueText(issue.name), valueText(field),
                positionText(issue), valueText(issue.code),
                String(issue.message ?? issue.text ?? ''),
              ].join(' · ');
              void navigator.clipboard?.writeText(text);
            }}>复制问题位置</button>
            <button type="button" onClick={() => {
              void navigator.clipboard?.writeText(JSON.stringify(issue, null, 2));
            }}>复制完整问题</button>
          </footer>
        </article>;
      })}
    </div>
    <footer className="vtm-diagnostic-pagination">
      <span>{matchedTotal === 0 ? 0 : offset + 1} / {matchedTotal}</span>
      <button type="button" disabled={loading || nextOffset == null} onClick={onNext}>下一页</button>
    </footer>
  </section>;
}
