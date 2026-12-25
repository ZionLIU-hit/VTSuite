import { useSearchHighlight, ClearSearch } from '../../vtsuite-library-ui/src/search-highlight.js';
import React, { useLayoutEffect, useRef, useState } from 'react';
import { MemoryGrid, MemorySplitter } from './memory-grid.js';
import type { useTable } from './special-tables.js';
import type { compileInjection, ParameterDefinition, ParameterItem } from './parameter-table.js';
import { appendParameters, selectParameters, type ParameterSelection } from './parameter-table-selection.js';

type Props = {
  table: ReturnType<typeof useTable>; items: ParameterItem[]; setItems(items: ParameterItem[]): void;
  disabled: boolean; restoring: boolean; encoded: ReturnType<typeof compileInjection>; manage(): void;
  title?: string; headerExtra?: React.ReactNode;
};

const sourceColumns = [['参数名称', 156], ['编码', 62], ['类型', 82], ['量纲', 58], ['变量符号', 120], ['说明', 148]] as const;
const entryColumns = [['参数名称', 166], ['参数编码', 86], ['数据类型', 92], ['注入值', 168], ['变量符号', 135]] as const;
function tooltip(field: ParameterDefinition) {
  return [field.name, field.symbol, field.variable, field.group, field.description, '第 ' + field.row + ' 行'].filter(Boolean).join(' · ');
}

export function ParameterInjectionGrid({ table, items, setItems, encoded, disabled, restoring, manage, title, headerExtra }: Props) {
  const highlight = useSearchHighlight(table.pending ? '' : table.query);
  const [ratio, setRatio] = useState(46);
  const [picked, setPicked] = useState<ParameterSelection>(new Map());
  const anchor = useRef<number>();
  const [currentRow, setCurrentRow] = useState<number>();
  const current = items.findIndex(item => item.field.row === currentRow);
  const active = useRef<HTMLTableRowElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const taken = new Set(items.map(item => item.field.row));
  const locked = disabled || table.pending || restoring;
  const choose = (field: ParameterDefinition, shift: boolean, toggle: boolean) => {
    if (locked || taken.has(field.row)) return;
    const available = table.rows.filter(f => !taken.has(f.row));
    setPicked(selectParameters(picked, available, field.row, anchor.current, shift, toggle));
    if (!shift || anchor.current === undefined) anchor.current = field.row;
  };
  const clearPicked = () => { setPicked(new Map()); anchor.current = undefined; };
  const add = (selection: ParameterSelection) => {
    if (locked) return;
    const next = appendParameters(items, selection);
    if (next.length === items.length) return;
    setItems(next);
    clearPicked();
    setCurrentRow(next[next.length - 1].field.row);
  };
  const move = (delta: number) => {
    const target = current + delta;
    if (disabled || current < 0 || target < 0 || target >= items.length) return;
    const next = items.slice();
    next.splice(target, 0, next.splice(current, 1)[0]);
    setItems(next);
  };
  const remove = () => {
    if (disabled || current < 0) return;
    const next = items.filter((_, index) => index !== current);
    setItems(next);
    setCurrentRow(next[Math.min(next.length - 1, current)]?.field.row);
  };
  useLayoutEffect(() => {
    const row = active.current, pane = scroll.current;
    if (!row || !pane) return;
    const bounds = row.getBoundingClientRect(), view = pane.getBoundingClientRect();
    const top = view.top + (pane.querySelector('thead')?.offsetHeight ?? 0);
    if (bounds.top < top) pane.scrollTop -= top - bounds.top;
    else if (bounds.bottom > view.bottom) pane.scrollTop += bounds.bottom - view.bottom;
  }, [current, currentRow]);
  const source = table.info ? table.info.filename + ' · ' + table.info.sheet : '';
  const loading = table.pending && !table.info;
  const page = table.total > 60;
  const firstError = encoded.parts.findIndex(part => part.error);
  return <div className="vtc-pt-panes" style={{ gridTemplateRows: restoring ? '1fr' : 'minmax(114px,' + ratio + 'fr) 8px minmax(114px,' + (100 - ratio) + 'fr)' }}>
    {!restoring && <>
      <section className="vtc-pt-pane">
        <div className="vtc-pt-tools">
          <strong title={title || source}>{title || '参数总表'}</strong>
          <input type="search" aria-label="搜索参数总表" placeholder="搜索名称、编码、变量符号、分组或说明…" value={table.query}
            disabled={disabled || !table.info} onChange={e => { clearPicked(); table.search(e.target.value); }}/>
          {!disabled && table.info && <ClearSearch value={table.query} onClear={() => { clearPicked(); table.search(''); }} />}
          {source && <span className="vtc-pt-file" title={source}>{source}</span>}
          {table.info && <span className="vtc-pt-total">{page ? (table.offset + 1) + '–' + (table.offset + table.rows.length) + ' / ' : ''}{table.total} 项</span>}
          {page && <>
            <button aria-label="上一页" title="上一页" disabled={locked || !table.offset} onClick={() => table.setOffset(table.offset - 60)}>‹</button>
            <button aria-label="下一页" title="下一页" disabled={locked || table.offset + 60 >= table.total} onClick={() => table.setOffset(table.offset + 60)}>›</button>
          </>}
          <button disabled={disabled || loading} onClick={manage} title={source || '加载 XLSX'}>{table.info ? '管理总表' : '加载 XLSX'}</button>
          {headerExtra}
        </div>
        <div className="vtc-pt-grid vtc-pt-library" key={table.offset + ':' + table.query} aria-busy={table.pending}
          onKeyDown={e => {
            if (locked || !(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'a') return;
            e.preventDefault();
            setPicked(new Map(table.rows.filter(field => !taken.has(field.row)).map(field => [field.row, field])));
          }}>
          <MemoryGrid name="注入参数总表" columns={sourceColumns}>
            {table.rows.map(field => {
              const present = taken.has(field.row);
              return <tr key={field.row} title={tooltip(field)} tabIndex={present || locked ? -1 : 0}
                aria-selected={picked.has(field.row)} aria-disabled={present || locked}
                onClick={e => choose(field, e.shiftKey, e.ctrlKey || e.metaKey)}
                onDoubleClick={() => add(new Map([[field.row, field]]))}
                onKeyDown={e => {
                  if (e.key === ' ') { e.preventDefault(); choose(field, e.shiftKey, true); }
                  if (e.key === 'Enter') { e.preventDefault(); add(picked.has(field.row) ? picked : new Map([[field.row, field]])); }
                }}>
                <td>{present && <span className="vtc-pt-added" aria-label="已加入">✓</span>}{highlight(field.name)}</td>
                <td><code>{highlight(field.code)}</code></td><td>{field.type}{field.little && ' LE'}</td>
                <td>{field.unit}</td><td>{highlight(field.symbol || field.variable)}</td><td>{highlight(field.description)}</td>
              </tr>;
            })}
          </MemoryGrid>
          {!table.rows.length && <p>{loading ? '读取中…' : !table.info ? '尚未加载参数总表' : '未找到匹配的参数'}</p>}
        </div>
      </section>
      <MemorySplitter ratio={ratio} onChange={setRatio}/>
    </>}
    <section className="vtc-pt-pane">
      <div className="vtc-pt-tools">
        <strong>本次注入 <span>{items.length} 项</span></strong>
        {!restoring && <button className="vtc-pt-add" disabled={locked || !picked.size}
          aria-label="加入本次注入表" title="按 Ctrl 或 Shift 多选，双击单行直接加入" onClick={() => add(picked)}>
          加入<span className="vtc-tool-detail">本次注入表</span>{picked.size ? ' (' + picked.size + ')' : ''}
        </button>}
        <button disabled={disabled || current < 0} onClick={remove}>移除</button>
        <button disabled={disabled || !items.length} onClick={() => { setItems([]); setCurrentRow(undefined); }}>清空</button>
        <button disabled={disabled || current <= 0} onClick={() => move(-1)}>上移</button>
        <button disabled={disabled || current < 0 || current + 1 >= items.length} onClick={() => move(1)}>下移</button>
        {restoring && headerExtra}
      </div>
      <div className="vtc-pt-grid" ref={scroll}>
        <MemoryGrid name="本次注入表" columns={entryColumns}>
          {items.map(({ field, value }, index) => {
            const output = encoded.parts[index];
            const update = (text: string) => setItems(items.map((item, i) => i === index ? { field, value: text } : item));
            const input = { 'aria-label': field.name + ' 本次值', disabled, value, 'aria-invalid': !!output.error,
              title: output.error || output.hex, onFocus: () => setCurrentRow(field.row) };
            return <tr key={field.row} aria-selected={current === index} ref={current === index ? active : undefined}
              onClick={() => setCurrentRow(field.row)} title={tooltip(field)}>
              <td>{field.name}</td><td><code>{field.code}</code></td><td>{field.type}{field.little && ' LE'}</td>
              <td><div className="vtc-pt-value">
                {field.options.length ? <select {...input} onChange={e => update(e.target.value)}>
                  <option value="">请选择</option>
                  {field.options.map((option, i) => <option key={i} value={option.value}>{option.label} ({option.value})</option>)}
                </select> : <input {...input} spellCheck={false} onChange={e => update(e.target.value)}/>}
                {field.unit && <span>{field.unit}</span>}
              </div></td>
              <td>{field.symbol || field.variable}</td>
            </tr>;
          })}
        </MemoryGrid>
        {!items.length && <p>双击参数或多选后加入</p>}
      </div>
      {firstError >= 0 && <span className="vtc-form-error" role="status">{items[firstError].field.name} · {encoded.parts[firstError].error}</span>}
    </section>
  </div>;
}
