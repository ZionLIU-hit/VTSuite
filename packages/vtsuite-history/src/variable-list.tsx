import { useSearchHighlight, ClearSearch } from '../../vtsuite-library-ui/src/search-highlight.js';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';

export type VariableRow<T> = {
  key: string; value: T; id: string; name?: string; unit?: string; detail?: string; search: unknown[];
};

// Both live telemetry and history can contain the same ID on different packets.
export function VariableList<T>({ rows, selected, query, onQuery, onToggle, onAccept, label, empty, limit }: {
  rows: VariableRow<T>[]; selected: Set<string>; query: string; onQuery(value: string): void;
  onToggle(value: T): void; onAccept(value: T): void; label: string; empty: string; limit: number;
}) {
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const frame = requestAnimationFrame(() => search.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);
  const [count, setCount] = useState(120);
  const highlight = useSearchHighlight(query);
  const filtered = useMemo(() => {
    if (!query.trim()) return rows;
    const match = createSearchMatcher(query);
    return rows.filter(row => match([row.id, row.name, row.unit, row.detail, ...row.search]));
  }, [rows, query]);
  return <>
    <div className="vh-input-row vh-variable-search"><input ref={search} aria-label={'搜索' + label} value={query}
      onChange={event => { setCount(120); onQuery(event.target.value); }} placeholder="ID / 名称 / 变量名"/>
      <ClearSearch value={query} onClear={() => { setCount(120); onQuery(''); }}/>
      <span className="vh-muted">{filtered.length}</span></div>
    <div className="vh-variables" role="listbox" aria-label={label + '目录'} aria-multiselectable="true" key={query}
      onScroll={event => {
        const el = event.currentTarget;
        if (count < filtered.length && el.scrollTop + el.clientHeight >= el.scrollHeight - 300) setCount(count + 120);
      }}>
      {filtered.slice(0, count).map(row => {
        const checked = selected.has(row.key);
        const locked = !checked && selected.size >= limit;
        return <div className="vh-variable-row" key={row.key} role="option" aria-selected={checked} aria-disabled={locked}
          title={[row.id, row.name, row.detail].filter(Boolean).join(' · ')}
          onClick={event => {
            if (!locked && event.detail <= 1 && !(event.target instanceof HTMLInputElement)) onToggle(row.value);
          }}
          onDoubleClick={() => { if (!locked) onAccept(row.value); }}>
          <input type="checkbox" aria-label={[row.id, row.name, row.detail].filter(Boolean).join(' ')}
            checked={checked} disabled={locked} onChange={() => onToggle(row.value)}/>
          <span className="vh-variable-main"><strong>{highlight(row.name || row.id)}{row.unit && <> ({highlight(row.unit)})</>}</strong>
            <small>{highlight(row.id)}{row.detail && <> · {highlight(row.detail)}</>}</small></span>
        </div>;
      })}
      {count < filtered.length && <button type="button" className="vh-btn" onClick={() => setCount(count + 120)}>继续加载</button>}
      {!filtered.length && <div className="vh-empty"><strong>{rows.length ? '没有匹配参数' : empty}</strong></div>}
    </div>
  </>;
}
