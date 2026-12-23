import { useSearchHighlight, ClearSearch } from '../../vtsuite-library-ui/src/search-highlight.js';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { SelectionBasket } from '../../vtsuite-telemetry-ui/src/selection-basket.js';
import { asJson, type Json } from './model.js';
import { telemetryCatalog } from './resource-focus.js';

const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const displayLabel = (label: unknown, id: string, fallback: string) =>
  String(label || (uuid.test(id) ? '' : id) || fallback);

// Resolve an archived binding exactly as in the live picker. Two packets can
// share a telemetry ID, and two sources can use the same packet name.
export function browserCatalog(definitions: Json[]) {
  const groups = new Map<string, { source: string; packet: string; count: number }>();
  const sources = new Set<string>();
  const rows = telemetryCatalog(definitions).map(entry => {
    const d = entry.definition, ref = asJson(d.identity);
    const sourceId = String(ref.sourceId || ''), packetId = String(ref.packetId || '');
    const group = JSON.stringify([sourceId || d.sourceName, packetId || d.packetName || d.subsystem]);
    if (!groups.has(group)) {
      sources.add(sourceId);
      const source = displayLabel(d.sourceName, sourceId, sourceId ? '来源 ' + sources.size : '');
      const packet = displayLabel(d.packetName, packetId, packetId ? '分包 ' + (groups.size + 1) : String(d.subsystem || '未分包'));
      groups.set(group, { source, packet, count: 0 });
    }
    const info = groups.get(group)!;
    info.count++;
    const variable = String(d.variableName || d.sourceSymbol || '');
    const unit = String(d.unit || '');
    // Terms cannot span whitespace. Index the static fields once per catalog.
    const fields = [entry.id, entry.name, variable, unit, info.source, info.packet, sourceId, packetId, d.subsystem, d.sourceSymbol];
    return { ...entry, group, packet: info.packet, source: info.source, unit, variable,
      fields, searchText: fields.join('\t').toLocaleLowerCase() };
  });
  return { groups, rows, byKey: new Map(rows.map(row => [row.key, row])) };
}

const pageSize = 120;
export function TelemetryBrowser({ definitions, onSelect, onClose, limit = 30, title, initialIds = [] }: {
  definitions: Json[]; onSelect(rows: Json[]): void; onClose(): void; limit?: number; title?: string; initialIds?: string[];
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState('');
  const highlight = useSearchHighlight(query);
  const [group, setGroup] = useState('');
  const [count, setCount] = useState(pageSize);
  const table = useRef<HTMLDivElement>(null);
  const resetPage = () => { setCount(pageSize); if (table.current) table.current.scrollTop = 0; };
  const search = (value: string) => { setQuery(value); resetPage(); };
  const [message, setMessage] = useState('');
  const catalog = useMemo(() => browserCatalog(definitions), [definitions]);
  const [keys, setKeys] = useState<string[]>(() => initialIds.flatMap(id => {
    const hits = catalog.rows.filter(row => row.id === id);
    return hits.length === 1 ? [hits[0].key] : [];
  }));
  const visible = useMemo(() => {
    const terms = query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
    if (!terms.length && !group) return catalog.rows;
    return catalog.rows.filter(row => (!group || row.group === group) && terms.every(term => row.searchText.includes(term)));
  }, [catalog, group, query]);
  const selected = new Set(keys.filter(key => catalog.byKey.has(key)));
  const basket = Array.from(selected, key => catalog.byKey.get(key)!);
  useEffect(() => {
    const view = dialog.current!;
    view.showModal();
    return () => view.close();
  }, []);
  function add(key: string, finish = false) {
    const next = new Set(selected).add(key);
    if (limit > 0 && next.size > limit) {
      setMessage('最多选择 ' + limit + ' 项，请先移除已有选择。');
      return;
    }
    setMessage('');
    if (finish) onSelect(Array.from(next, id => catalog.byKey.get(id)!.definition));
    else setKeys([...next]);
  }
  function remove(removeKeys: string[]) {
    const excluded = new Set(removeKeys);
    setKeys([...selected].filter(key => !excluded.has(key)));
    setMessage('');
  }
  const switchGroup = (key: string) => { setGroup(key); resetPage(); };
  return <dialog className="vt-telemetry-browser" aria-label="浏览选取遥测" ref={dialog}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); onClose(); }}>
    <nav aria-label="遥测分包">
      <strong>遥测分包</strong>
      <button type="button" aria-pressed={!group} onClick={() => switchGroup('')}>全部遥测<small>{catalog.rows.length}</small></button>
      {[...catalog.groups].map(([key, info]) =>
        <button type="button" key={key} aria-pressed={group === key} onClick={() => switchGroup(key)}>
          <span title={info.packet}>{info.packet}{info.source && <small title={info.source}>{info.source}</small>}</span>
          <small>{info.count}</small>
        </button>)}
    </nav>
    <div className="vt-browser-pane">
      <div className="vt-browser-tools">
        <strong>浏览选取遥测</strong>
        <input type="search" aria-label="搜索遥测参数" value={query} placeholder="搜索编号、名称、变量名、分包"
          onChange={event => search(event.currentTarget.value)}/>
        <ClearSearch value={query} onClear={() => search('')}/>
        <small>{visible.length} 项</small>
      </div>
      <div className="vt-browser-table" ref={table} onScroll={event => {
        const node = event.currentTarget;
        if (count < visible.length && node.scrollTop + node.clientHeight >= node.scrollHeight - 300) setCount(count + pageSize);
      }}>
        <table aria-label="遥测参数">
          <thead><tr><th>编号</th><th>遥测名称</th><th>单位</th><th>变量名</th><th>分包</th><th>来源</th></tr></thead>
          <tbody>{visible.slice(0, count).map(row =>
            <tr key={row.key} aria-selected={selected.has(row.key)} onClick={event => { if (event.detail <= 1) add(row.key); }}
              onDoubleClick={() => add(row.key, true)}>
              <td><button type="button" aria-pressed={selected.has(row.key)} title={row.id}>{highlight(row.id)}</button></td>
              <td title={row.name}>{highlight(row.name) || '—'}</td><td title={row.unit}>{highlight(row.unit) || '—'}</td>
              <td title={row.variable}>{highlight(row.variable) || '—'}</td><td title={row.packet}>{highlight(row.packet)}</td><td title={row.source}>{highlight(row.source) || '—'}</td>
            </tr>)}</tbody>
        </table>
        {count < visible.length && <button type="button" onClick={() => setCount(count + pageSize)}>继续加载</button>}
        {!visible.length && <p>{catalog.rows.length ? '没有匹配的遥测。' : '暂无可选遥测。'}</p>}
      </div>
    </div>
    <SelectionBasket title={title} items={basket} limit={limit} onRemove={remove} onClear={() => remove(keys)}
      message={message} onCancel={onClose} onComplete={() => { if (basket.length) onSelect(basket.map(row => row.definition)); }}/>
  </dialog>;
}
