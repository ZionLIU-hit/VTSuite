import { SizingTable } from './column-sizing.js';
import React, { useEffect, useRef, useState } from 'react';
import type { Definition, TelemetryController } from './controller.js';
import type { TmResult } from './remote.js';

const fields = [
  ['source_order', '序号', true], ['id', '遥测 ID', true], ['name', '名称', true],
  ['stream_position', '起始字节', true], ['declared_length', '占用字节', true],
  ['data_type', '数据类型', true], ['scale', '比例系数', true], ['source_symbol', '变量名', false],
] as const;
const pageSize = 20;
type ColumnMap = Record<string, number>;
type MapperProps = {
  controller: TelemetryController;
  draft: TmResult;
  protocol: Definition;
  onDraft(draft: TmResult, protocol: Definition): void;
};

// Mirror the native import checks before the user applies a draft.
export function invalidMappingFields(mapping: ColumnMap, columnCount: number) {
  return fields.filter(([key, , required]) => {
    const index = mapping[key] ?? -1;
    if (index < 0) return required;
    return !Number.isInteger(index) || index >= columnCount || fields.some(([other]) => key !== other && mapping[other] === index);
  }).map(([key]) => key);
}

function tableLabel(table: Definition) {
  return ['表 ' + (table.table_index + 1), table.subsystem || table.title, table.rowTotal + ' 行'].filter(Boolean).join(' · ');
}

export function ImportTableMapper(props: MapperProps) {
  return <TableMapper key={props.draft.draftId} {...props}/>;
}

function TableMapper({ controller, draft, protocol, onDraft }: MapperProps) {
  const [query, setQuery] = useState<{ tableIndex?: number; rowOffset: number }>({ rowOffset: 0 });
  const [page, setPage] = useState<TmResult>();
  const mappedTable = useRef<number>();
  const [mapping, setMapping] = useState<ColumnMap>({});
  const [readError, setReadError] = useState('');
  const [loading, setLoading] = useState(true);
  const tableIndex: number | undefined = page?.table.table_index;

  // Opening this panel only requests a read-only page. Page changes keep in-progress choices.
  useEffect(() => {
    const abort = new AbortController();
    setLoading(true);
    setReadError('');
    controller.request('tm.protocol.importTablePage', {
      draftId: draft.draftId, ...query, rowLimit: pageSize,
    }, undefined, abort.signal).then(next => {
      if (abort.signal.aborted) return;
      if (mappedTable.current !== next.table.table_index) {
        mappedTable.current = next.table.table_index;
        setMapping(next.table.header_mapping ?? {});
      }
      setPage(next);
    }).catch(error => {
      if (!abort.signal.aborted) setReadError(error instanceof Error ? error.message : String(error));
    }).finally(() => {
      if (!abort.signal.aborted) setLoading(false);
    });
    return () => abort.abort();
  }, [controller, draft.draftId, query]);

  const apply = () => controller.run('重新映射来源表', async () => {
    await controller.request('tm.protocol.importValidate', { draftId: draft.draftId, protocol });
    const fieldToColumn = { ...mapping };
    if (Number(fieldToColumn.source_symbol) < 0) delete fieldToColumn.source_symbol;
    const next = await controller.request('tm.protocol.importRemap', { draftId: draft.draftId, tableIndex, fieldToColumn });
    const definitions = [...(next.definitions ?? next.protocol?.telemetry ?? [])];
    for (let offset = definitions.length; offset < next.total;) {
      const part = await controller.request('tm.protocol.importPage', { draftId: next.draftId, offset, limit: 200 });
      const rows = part.definitions ?? [];
      if (!rows.length) throw new Error('重映射后的协议分页不完整。');
      definitions.push(...rows);
      offset = definitions.length;
    }
    onDraft({ ...draft, ...next, warningReviewRequired: false, warningReviewAccepted: false },
      { ...next.protocol, telemetry: definitions });
  });

  const retry = readError && <div role="alert" className="vtm-map-error">
    {readError} <button type="button" onClick={() => setQuery({ ...query })}>重新读取</button>
  </div>;
  if (!page) return retry || <div role="status">正在读取来源表…</div>;

  const busy = loading || !!controller.getSnapshot().busy;
  const headers: string[] = page.table.headers ?? [];
  const columns = headers.map((header, i) => `第 ${i + 1} 列 · ${header || '无表头'}`);
  const invalid = invalidMappingFields(mapping, headers.length);
  const first = page.rowTotal ? page.rowOffset + 1 : 0;
  const last = Math.min(page.rowTotal, page.rowOffset + (page.rows?.length ?? 0));
  return <section className="vtm-import-mapping" aria-label="来源映射" aria-busy={loading}>
    <div className="vtm-map-controls">
      <label>来源表
        <select value={tableIndex} disabled={busy} title={tableLabel({ ...page.table, rowTotal: page.rowTotal })}
          onChange={e => setQuery({ tableIndex: Number(e.target.value), rowOffset: 0 })}>
          {(page.tables ?? []).map((table: Definition) =>
            <option key={table.table_index} value={table.table_index}>{tableLabel(table)}</option>)}
        </select>
      </label>
      <span>原文件只读</span>
      <button type="button" disabled={busy || !!invalid.length || !!readError} onClick={() => void apply()}>
        应用映射到草稿
      </button>
    </div>
    {retry}
    <div className="vtm-map-fields">
      {fields.map(([key, label, required]) => <label key={key}>
        <span>{label}</span>
        <select aria-required={required} aria-invalid={invalid.includes(key)} disabled={busy || !!readError}
          title={columns[mapping[key]]} value={mapping[key] ?? -1}
          onChange={e => setMapping({ ...mapping, [key]: Number(e.target.value) })}>
          <option value={-1}>{required ? '选择来源列' : '保留原值'}</option>
          {columns.map((column, i) => <option key={i} value={i}>{column}</option>)}
        </select>
      </label>)}
    </div>
    {!!invalid.length && <div role="alert" className="vtm-map-error">请为标记的字段选择不同的来源列，变量名可保留原值。</div>}
    <div className="vtm-map-preview">
      <b>原始数据</b>
      <span aria-live="polite">{loading ? '正在读取…' : `${first}–${last} / ${page.rowTotal} 行`}</span>
      <button type="button" disabled={busy || !page.rowOffset}
        onClick={() => setQuery({ tableIndex, rowOffset: Math.max(0, page.rowOffset - pageSize) })}>上一页</button>
      <button type="button" disabled={busy || page.nextRowOffset == null}
        onClick={() => setQuery({ tableIndex, rowOffset: page.nextRowOffset })}>下一页</button>
    </div>
    <div className="vtm-source-table" tabIndex={0} aria-label="来源表原始数据">
      <SizingTable id="source" labels={['来源行号', ...headers.map((header, index) => header || '第' + (index + 1) + '列')]}
        sizes={[96]} wrapped={false}>
        <tbody>{(page.rows ?? []).map((row: Definition, index: number) => <tr key={row.row_index ?? index}>
          <td>{row.row_index ?? index}</td>
          {(row.cells ?? []).map((cell: unknown, column: number) => <td key={column}>{String(cell ?? '')}</td>)}
        </tr>)}</tbody>
      </SizingTable>
    </div>
  </section>;
}
