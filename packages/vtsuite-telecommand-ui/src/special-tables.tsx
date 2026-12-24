import { useSearchHighlight, ClearSearch } from '../../vtsuite-library-ui/src/search-highlight.js';
import { TableHead } from './catalog-head.js';
import React, { useEffect, useRef, useState } from 'react';
import { compileInjection, resolveInitial, type TableInfo, type ParameterDefinition, type ParameterItem } from './parameter-table.js';
import { compileReplacement, type ReplacementRow } from './telemetry-replacement.js';
import type { TelecommandController } from './controller.js';

interface TableProps { controller: TelecommandController; modelId: string }
type Search = (query: string, offset: number, signal: AbortSignal) => Promise<Page>;
interface Page { info: TableInfo | null; rows: ParameterDefinition[]; total: number }
const blank: Page = { info: null, rows: [], total: 0 };
export function useTable({ controller, modelId, search }: Partial<TableProps> & { search?: Search }, refresh = 0) {
  const [query, setQuery] = useState(''), [offset, setOffset] = useState(0);
  const [page, setPage] = useState<Page>(blank), [error, setError] = useState(''), [pending, setPending] = useState(true);
  useEffect(() => {
    const abort = new AbortController();
    setPending(true);
    const timer = window.setTimeout(() => {
      const request = search ? search(query, offset, abort.signal) :
        controller!.request('parameter_table', { action: 'search', query, offset }, modelId, abort.signal);
      request.then(result => {
        if (abort.signal.aborted) return;
        setPage({ info: result.info, rows: result.rows, total: result.total });
        setError('');
      }, reason => {
        if (!abort.signal.aborted) { setPage(blank); setError(reason.message); }
      }).finally(() => { if (!abort.signal.aborted) setPending(false); });
    }, query ? 130 : 0);
    return () => { window.clearTimeout(timer); abort.abort(); };
  }, [controller, modelId, query, offset, refresh, search]);
  return { ...page, error, pending, query, offset, search: (text: string) => { setOffset(0); setQuery(text); }, setOffset };
}
export function ParameterList({ table, add, selected = [], disabled = false, refresh }: {
  refresh?(): void;
  table: ReturnType<typeof useTable>; add?(field: ParameterDefinition): void; selected?: ParameterItem[]; disabled?: boolean;
}) {
  const source = table.info ? table.info.filename + ' · ' + table.info.sheet : '';
  const highlight = useSearchHighlight(table.pending ? '' : table.query);
  return <>
    <div className="vtc-pt-bar">
      {refresh && <strong title={source}>参数总表</strong>}
      <input type="search" placeholder="搜索名称、编码、变量符号或分组" aria-label="搜索参数总表" title="多个关键词用空格分隔"
        value={table.query} onChange={e => table.search(e.target.value)}/>
      <ClearSearch value={table.query} onClear={() => table.search('')} />
      {refresh && <span className="vtc-pt-file" title={source}>{source}</span>}
      <span className="vtc-pt-total">{table.total ? (table.offset + 1) + '–' + (table.offset + table.rows.length) + ' / ' + table.total : '0 项'}</span>
      {table.total > 60 && <>
        <button aria-label="上一页" title="上一页" disabled={table.pending || table.offset === 0} onClick={() => table.setOffset(table.offset - 60)}>‹</button>
        <button aria-label="下一页" title="下一页" disabled={table.pending || table.offset + 60 >= table.total} onClick={() => table.setOffset(table.offset + 60)}>›</button>
      </>}
      {refresh && <button title={source} disabled={table.pending} onClick={refresh}>刷新</button>}
    </div>
    <div className="vtc-pt-scroll" key={table.offset + ':' + table.query}>
      <table><TableHead name="parameters" titles={['编码','参数名称','变量符号','类型','分组',...(add ? [''] : [])]} bases={[95,166,166,82,126,68]} minimum={[64,86,86,64,64,65]} grow={[0,2,2,0,1,0]}/>
        <tbody>{table.rows.map(field => {
          const present = selected.some(item => item.field.row === field.row);
          const blocked = present || table.pending || disabled;
          return <tr key={field.row} title={[field.variable, field.description, '第 ' + field.row + ' 行'].filter(Boolean).join(' · ')}
            onDoubleClick={() => { if (!blocked) add?.(field); }}>
            <td><code>{highlight(field.code)}</code></td><td>{highlight(field.name)}</td><td>{highlight(field.symbol || field.variable || '—')}</td>
            <td>{field.type}{field.little && ' LE'}</td><td>{highlight(field.group || '—')}</td>
            {add && <td><button disabled={blocked} onClick={() => add(field)}>{present ? '已选' : '加入'}</button></td>}
          </tr>;
        })}</tbody></table>
      {!table.rows.length && <p>{table.pending ? '读取中…' : '未找到匹配的参数'}</p>}
    </div>
  </>;
}

export function InjectionRows({ table, items, setItems, restoring, disabled = false, encoded = compileInjection(items), refresh }: {
  refresh?(): void;
  table: ReturnType<typeof useTable>; items: ParameterItem[]; setItems(items: ParameterItem[]): void;
  restoring: boolean; disabled?: boolean; encoded?: ReturnType<typeof compileInjection>;
}) {
  const move = (index: number, delta: number) => {
    const next = items.slice();
    next.splice(index + delta, 0, next.splice(index, 1)[0]);
    setItems(next);
  };
  return <>
      {!restoring && <ParameterList table={table} refresh={refresh} selected={items} disabled={disabled}
        add={field => setItems([...items, { field, value: resolveInitial(field) }])}/>}
      <div className="vtc-pt-bar"><strong>本次注入 · {items.length} 项</strong>
        {items.length > 0 && <button disabled={disabled} onClick={() => setItems([])}>清空</button>}
      </div>
      {items.length > 0 && <div className="vtc-pt-scroll"><table>
        <TableHead name="parameter-entries" titles={['编码','名称 / 变量符号','本次值','编码及数值 HEX','顺序']} bases={[102,182,144,170,110]} minimum={[64,126,132,126,110]}/>
        <tbody>{items.map(({ field, value }, index) => {
          const update = (text: string) => setItems(items.map((item, i) => i === index ? { field, value: text } : item));
          const output = encoded.parts[index];
          return <tr key={field.row}>
            <td><code>{field.code}</code></td><td title={field.description}>{field.name}<small>{field.symbol || field.variable} · {field.type} {field.little ? 'LE' : 'BE'}</small></td>
            <td>{field.options.length ? <select aria-label={field.name + ' 本次值'} disabled={disabled} value={value} onChange={e => update(e.target.value)}>
              <option value="">请选择</option>
              {field.options.map((option, i) => <option key={i} value={option.value}>{option.label} ({option.value})</option>)}
            </select> : <input aria-label={field.name + ' 本次值'} disabled={disabled} value={value} onChange={e => update(e.target.value)}/>} {field.unit}</td>
            <td>{output.error ? <span className="vtc-form-error">{output.error}</span> : <code>{output.hex}</code>}</td>
            <td><button disabled={disabled || !index} aria-label={'上移 ' + field.name} onClick={() => move(index, -1)}>↑</button>
              <button disabled={disabled || index === items.length - 1} aria-label={'下移 ' + field.name} onClick={() => move(index, 1)}>↓</button>
              <button disabled={disabled} onClick={() => setItems(items.filter((_, i) => i !== index))}>移除</button></td>
          </tr>;
        })}</tbody>
      </table></div>}
  </>;
}

export function ReplacementTable({ rows, setRows, encoded = compileReplacement(rows), disabled = false }: {
  rows: (ReplacementRow & { id: number })[]; setRows(rows: (ReplacementRow & { id: number })[]): void;
  encoded?: ReturnType<typeof compileReplacement>; disabled?: boolean;
}) {
  const id = useRef(rows.length);
  const update = (index: number, patch: Partial<ReplacementRow>) =>
    setRows(rows.map((row, i) => i === index ? { ...row, ...patch } : row));
  const remove = (index: number) => {
    const remaining = rows.filter((_, i) => i !== index);
    // If an automatic row becomes first, keep the previously displayed offset as a manual start.
    if (index === 0 && remaining.length && encoded.parts[1].automatic) {
      remaining[0] = { ...remaining[0], offset: String(encoded.parts[1].offset ?? '') };
    }
    setRows(remaining);
  };
  return <section className="vtc-pt" aria-label="遥测替换">
    <div className="vtc-pt-bar">
      <strong>遥测替换 · {rows.length} / 255</strong>
      <span title="首条填写偏移，后续留空自动接续">首条填写偏移，后续留空自动接续</span>
      <button disabled={disabled || rows.length >= 255} onClick={() => setRows([...rows, { id: ++id.current, address: '', length: '6', offset: '' }])}>添加条目</button>
      {rows.length > 0 && <button disabled={disabled} onClick={() => setRows([])}>清空</button>}
    </div>
    {rows.length > 0 && <div className="vtc-pt-scroll" style={{ maxHeight: '40vh' }}>
      <table>
        <TableHead name="memory-ranges" titles={['序号','地址 HEX','长度（字节）','包 4 偏移','条目 HEX','']} bases={[56,135,120,132,155,75]} minimum={[56,120,120,126,96,68]} grow={[0,2,1,1,2,0]}/>
        <tbody>{rows.map((row, index) => {
          const result = encoded.parts[index], label = '第 ' + (index + 1) + ' 条';
          return <tr key={row.id}>
            <td>{index + 1}</td>
            <td><input aria-label={label + '地址'} autoFocus disabled={disabled} spellCheck={false} value={row.address} onChange={event => update(index, { address: event.target.value })}/></td>
            <td><input aria-label={label + '长度'} disabled={disabled} value={row.length} onChange={event => update(index, { length: event.target.value })}/></td>
            <td><input aria-label={label + '包 4 偏移'} disabled={disabled} value={row.offset}
              placeholder={result.automatic ? result.offset === undefined ? '无法接续' : '自动 ' + result.offset : '手动填写'}
              onChange={event => update(index, { offset: event.target.value })}/></td>
            <td>{result.error ? <span className="vtc-form-error">{result.error}</span> : <code>{result.hex}</code>}</td>
            <td><button disabled={disabled} aria-label={'移除' + label} onClick={() => remove(index)}>移除</button></td>
          </tr>;
        })}</tbody>
      </table>
    </div>}
  </section>;
}
