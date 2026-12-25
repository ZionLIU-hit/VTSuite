import React, { useId, useMemo, useRef, useState } from 'react';
import { ClearSearch, useSearchHighlight } from '../../vtsuite-library-ui/src/search-highlight.js';
import { useTelemetrySearch } from '../../vtsuite-library-ui/src/telemetry-search.js';
import { includeTelemetryOption, telemetryOptionId } from '../../vtsuite-library-ui/src/telemetry-options.js';
import { useComboPopup } from './command-combo.js';
import { telemetryCatalog, type ShelfItem } from './resource-focus.js';
import type { Json, TelemetryIdentity } from './model.js';

export { TelemetrySearch } from '../../vtsuite-library-ui/src/telemetry-search.js';

const limit = 50;
export function telemetryResults(definitions: Json[], query: string) {
  const term = query.trim().toLocaleLowerCase();
  const words = term.split(/\s+/u);
  const exact: ShelfItem[] = [], prefix: ShelfItem[] = [], rest: ShelfItem[] = [];
  for (const item of telemetryCatalog(definitions)) {
    if (!words.every(word => item.search.includes(word))) continue;
    const visibleId = telemetryOptionId(item.original, item.id);
    if (!includeTelemetryOption(visibleId, item.name, term)) continue;
    const row = visibleId === item.id ? item : { ...item, id: visibleId };
    const id = row.id.toLocaleLowerCase(), name = row.name.toLocaleLowerCase();
    const bucket = id === term || name === term ? exact : id.startsWith(term) || name.startsWith(term) ? prefix : rest;
    if (bucket.length <= limit) bucket.push(row);
  }
  const hits = [...exact, ...prefix, ...rest];
  return { rows: hits.slice(0, limit), more: hits.length > limit, exact: exact.length === 1 ? exact[0] : undefined };
}

export function TelemetryCombo({ label, value, definitions, display, onSelect }: {
  label: string; value: string; definitions: Json[]; display?: { primary: string; secondary: string }; onSelect(ref: TelemetryIdentity, name?: string): void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const listId = useId();
  // Filtering must not mutate a previously saved binding or its enum / wrap configuration.
  const [draft, setDraft] = useState<string | null>(null);
  const [active, setActive] = useState(-1);
  const term = draft?.trim() ?? '';
  const open = !!term;
  const { rows: source, pending, error, search } = useTelemetrySearch(term, definitions);
  const { rows, more, exact } = useMemo(() => open && !pending ? telemetryResults(source, term)
    : { rows: [], more: false, exact: undefined }, [source, term, open, pending]);
  const highlight = useSearchHighlight(term);
  useComboPopup(input, popup, open, active, term);
  const edit = (text: string | null) => { setDraft(text); setActive(-1); };
  const choose = (item: ShelfItem) => {
    const ref = item.definition.identity as TelemetryIdentity;
    search?.remember?.(item.original);
    onSelect(ref, item.name);
    edit(null);
  };
  const commit = () => {
    if (exact) choose(exact);
    else {
      // Preserve offline authoring with an explicit ID when no protocol is loaded.
      if (draft !== null && (!term || (!search && !definitions.length)))
        onSelect({ telemetryId: term, sourceId: '', packetId: '' });
      edit(null);
    }
  };
  const selected = value && display?.secondary ? display : undefined;
  return <div className="vt-command-combo vt-telemetry-combo" data-caption={!!selected || undefined}>
    <input ref={input} role="combobox" aria-label={label} aria-expanded={open} aria-autocomplete="list"
      aria-controls={open ? listId : undefined} aria-activedescendant={rows[active] ? listId + '-' + active : undefined}
      autoComplete="off" spellCheck={false} placeholder="名称或 ID" title={selected ? selected.primary + ' · ' + selected.secondary : value || '搜索遥测名称、ID 或变量名'}
      value={draft ?? selected?.primary ?? value} onFocus={e => e.currentTarget.select()} onChange={e => edit(e.target.value)}
      onBlur={commit} onKeyDown={e => {
        if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) { e.stopPropagation(); return; }
        if (e.key === 'Escape' && draft !== null) {
          e.stopPropagation(); e.preventDefault(); edit(null); return;
        }
        if (!open || !['Enter', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
        e.stopPropagation(); e.preventDefault();
        if (e.key === 'Enter') {
          const item = rows[active] ?? exact ?? (rows.length === 1 ? rows[0] : undefined);
          if (item) choose(item);
          else if (!search && !definitions.length) commit();
          return;
        }
        if (rows.length) setActive(e.key === 'ArrowDown' ? (active + 1) % rows.length
          : active <= 0 ? rows.length - 1 : active - 1);
      }}/>
    {selected && draft === null && <small className="vt-criterion-id">{selected.secondary}</small>}
    <ClearSearch value={draft ?? ''} onClear={() => edit('')}/>
    {open && <div className="vt-command-options" ref={popup} onMouseDown={e => e.preventDefault()}>
      <div role="listbox" aria-label={label} id={listId} aria-busy={pending}>
        {rows.map((item, i) => <div role="option" key={item.key} aria-selected={i === active} id={listId + '-' + i}
          title={[item.id, item.name, item.detail].filter(Boolean).join(' · ')} onClick={() => choose(item)}>
          <span>{highlight(item.name || item.id)}</span>
          <small>{highlight([item.name && item.id, item.detail].filter(Boolean).join(' · '))}</small>
        </div>)}
      </div>
      {(more || !rows.length) && <div role="status">{error || (pending ? '正在搜索…' : more
        ? '仅显示前 ' + limit + ' 条，继续输入以缩小范围' : !search && !definitions.length
        ? '未加载遥测协议，可直接填写 ID' : '没有匹配的遥测，请检查名称或 ID')}</div>}
    </div>}
  </div>;
}
