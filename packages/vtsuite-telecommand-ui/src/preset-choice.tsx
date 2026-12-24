import { useSearchHighlight } from '../../vtsuite-library-ui/src/search-highlight.js';
import React, { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { TelecommandController, TcState } from './controller.js';
import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';
import { displayCommandCode } from './bin-identity.js';
import { protocolStructures } from './protocol-structures.js';

export function selectedStructure(state: TcState) {
  return state.protocolDraft && protocolStructures(state.protocolDraft.commands)
    .find(g => g.preset && g.members.some(c => c.command_id === state.commandId));
}

export function PresetChoice({ controller, state, name }: { controller: TelecommandController; state: TcState; name: string }) {
  const group = selectedStructure(state);
  if (!group || group.members.length < 2 || state.reedit) return <strong>{name}</strong>;
  return <div className="vtc-preset-choice">
    <strong title={group.name}>{group.name}</strong>
    <PresetSearch key={JSON.stringify([state.modelId, state.page, state.commandId, state.protocol?.resourceId])}
      members={group.members} selected={state.commandId} editing={state.page === 'edit'} disabled={!!state.busy}
      choose={id => {
        if (id === state.commandId) return;
        if (state.page === 'generate' && state.presetSession) controller.openPreset(id);
        else {
          controller.patch({ selectedCommandIds: [id] });
          void controller.selectCommand(id, true, state.page === 'generate' ? 'generate' : 'edit');
        }
      }}/>
  </div>;
}

interface SearchProps {
  members: readonly Record<string, any>[];
  selected: string;
  editing: boolean;
  disabled: boolean;
  choose(id: string): void;
}

export function presetOptions(members: SearchProps['members'], editing: boolean) {
  const showCodes = editing || new Set(members.map(c => c.name)).size !== members.length;
  return members.map(({ command_id: id, name }) => {
    const code = displayCommandCode(id, true);
    const label = name ? name + (showCodes ? ' · ' + code : '') : code;
    return { id: String(id), label, search: [name, id, code, displayCommandCode(id, true, false)] };
  });
}

export function filterPresets(options: ReturnType<typeof presetOptions>, query: string) {
  const matches = createSearchMatcher(query);
  return query.trim() ? options.filter(item => matches(item.search)) : options;
}

export function PresetSearch({ members, selected, editing, disabled, choose }: SearchProps) {
  const options = useMemo(() => presetOptions(members, editing), [members, editing]);
  const current = options.findIndex(item => item.id === selected);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const [query, setQuery] = useState('');
  const highlight = useSearchHighlight(query);
  const [index, setIndex] = useState(-1);
  const open = index >= 0 && !disabled;
  const matches = useMemo(() => filterPresets(options, query), [options, query]);
  const reset = () => { setQuery(''); setIndex(Math.max(0, current)); };
  const close = () => { setIndex(-1); setQuery(''); };
  const select = (value: string) => { close(); choose(value); };
  useLayoutEffect(() => {
    if (!open) return;
    const anchor = input.current!, panel = list.current!;
    const align = () => {
      const box = anchor.getBoundingClientRect();
      const below = window.innerHeight - box.bottom - 10, above = box.top - 10;
      const up = below < Math.min(280, panel.scrollHeight) && above > below;
      panel.style.minWidth = box.width + 'px';
      panel.style.maxHeight = Math.max(30, Math.min(280, up ? above : below)) + 'px';
      panel.style.left = Math.max(4, Math.min(box.left, window.innerWidth - panel.offsetWidth - 6)) + 'px';
      panel.style.top = (up ? box.top - panel.offsetHeight - 3 : box.bottom + 3) + 'px';
    };
    align();
    const outside = (e: Event) => {
      if (!panel.contains(e.target as Node) && !anchor.parentElement?.contains(e.target as Node)) close();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('scroll', outside, true);
    window.addEventListener('resize', align);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('scroll', outside, true);
      window.removeEventListener('resize', align);
    };
  }, [open, matches]);
  useLayoutEffect(() => {
    if (open) list.current?.children[index]?.scrollIntoView({ block: 'nearest' });
  }, [open, matches, index]);
  return <span className="vtc-preset-search">
    <input ref={input} role="combobox" aria-label="切换预设" aria-autocomplete="list" autoComplete="off" spellCheck={false}
      disabled={disabled} title={options[current]?.label} placeholder="搜索预设名称或编号"
      aria-expanded={open} aria-controls={open ? id : undefined}
      aria-activedescendant={open && matches[index] ? id + '-' + index : undefined}
      value={open ? query : options[current]?.label ?? ''}
      onClick={() => { if (!open) reset(); }} onFocus={reset} onBlur={close}
      onChange={e => { setQuery(e.target.value); setIndex(0); }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.stopPropagation(); e.preventDefault();
          if (!open) reset();
          else if (matches.length) setIndex((index + (e.key === 'ArrowUp' ? -1 : 1) + matches.length) % matches.length);
        } else if (e.key === 'Enter' || e.key === 'Escape' && open) {
          e.stopPropagation(); e.preventDefault();
          if (!open) reset();
          else if (e.key === 'Escape') { close(); input.current?.blur(); }
          else if (matches[index]) select(matches[index].id);
        }
      }}/>
    <button type="button" tabIndex={-1} disabled={disabled} aria-label={query ? '清空预设搜索' : open ? '收起预设' : '展开预设'}
      onMouseDown={e => e.preventDefault()} onClick={() => {
        input.current?.focus();
        if (open && !query) close();
        else reset();
      }}>
      {query ? '×' : <svg viewBox="0 0 12 7" width="12" height="7" aria-hidden="true"><path d="M1 1l5 5 5-5" fill="none" stroke="currentColor" strokeWidth="1.5"/></svg>}
    </button>
    {open && createPortal(<div id={id} ref={list} role="listbox" aria-label="可选预设" className="vtc-preset-list"
      onMouseDown={e => e.preventDefault()}>
      {matches.map((item, i) => <div role="option" key={item.id} id={id + '-' + i} title={item.id}
        aria-selected={item.id === selected} data-active={i === index}
        onClick={() => select(item.id)}>{highlight(item.label)}</div>)}
      {!matches.length && <div role="status">没有匹配的预设</div>}
    </div>, document.body)}
  </span>;
}
