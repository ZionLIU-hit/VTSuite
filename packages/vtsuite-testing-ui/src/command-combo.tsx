import { createSearchHighlight, ClearSearch } from '../../vtsuite-library-ui/src/search-highlight.js';
import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { filterChoices, type PickerItem } from './command-choices.js';

const limit = 50;
const useBrowserLayout = typeof window === 'undefined' ? useEffect : useLayoutEffect;

export function comboResults(items: PickerItem[], query: string) {
  const matches = query ? filterChoices(items, query) : items;
  return { rows: matches.slice(0, limit), more: matches.length > limit };
}

export const nameHighlighter = createSearchHighlight;

interface ComboProps {
  label: string;
  selected: string;
  title: string;
  items: PickerItem[];
  onSelect(item: PickerItem): void;
  loading?: boolean;
}

export function CommandCombo({ label, selected, title, items, onSelect, loading }: ComboProps) {
  const input = useRef<HTMLInputElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const listId = useId();
  // Editing the filter must never mutate the step or erase a saved selection.
  const [draft, setDraft] = useState<string | null>(null);
  const [settled, setSettled] = useState('');
  const [active, setActive] = useState(-1);
  const open = draft !== null;
  const term = draft?.trim() ?? '';
  const pending = !!term && term !== settled;
  useEffect(() => {
    if (!pending) return;
    const timer = window.setTimeout(() => setSettled(term), 150);
    return () => window.clearTimeout(timer);
  }, [pending, term]);
  const { rows, more } = useMemo(() => open && !pending && !loading
    ? comboResults(items, term) : { rows: [], more: false }, [items, open, pending, loading, term]);
  const highlight = useMemo(() => nameHighlighter(pending ? '' : term), [pending, term]);

  useComboPopup(input, popup, open, active, term);

  const edit = (value: string | null) => {
    setDraft(value);
    setActive(-1);
    if (!value) setSettled('');
  };
  const choose = (item: PickerItem) => {
    if (loading || !input.current?.matches(':enabled')) return;
    edit(null);
    onSelect(item);
  };
  const start = () => { if (!open) edit(''); };
  return <div className="vt-command-combo">
    <input ref={input} role="combobox" aria-label={label} aria-expanded={open} aria-autocomplete="list"
      aria-controls={open ? listId : undefined} aria-activedescendant={rows[active] ? listId + '-' + active : undefined}
      title={title} autoComplete="off" spellCheck={false} placeholder="搜索编号、名称或目录"
      value={draft ?? selected} onFocus={start} onClick={start} onChange={e => edit(e.target.value)}
      onBlur={() => edit(null)} onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        if (event.key === 'Escape' && open) {
          event.stopPropagation(); event.preventDefault(); edit(null); return;
        }
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && !(open && event.key === 'Enter')) return;
        event.preventDefault(); event.stopPropagation();
        start();
        if (loading) return;
        // A quick Enter must act on the new query, never on the previous results.
        if (pending) setSettled(term);
        const options = pending || !open ? comboResults(items, term).rows : rows;
        if (!options.length) return;
        if (event.key === 'Enter') choose(options[active] ?? options[0]);
        else if (event.key === 'ArrowDown') setActive((active + 1) % options.length);
        else setActive(active <= 0 ? options.length - 1 : active - 1);
      }}/>
    <ClearSearch value={draft ?? ''} onClear={() => edit('')}/>
    {open && <div className="vt-command-options" ref={popup} onMouseDown={event => event.preventDefault()}>
      <div role="listbox" aria-label={label} id={listId} aria-busy={pending || !!loading}>
        {rows.map((item, index) => {
          const directory = item.folder.split('/').pop();
          const group = item.kind === 'bin' ? directory || item.category : item.category || directory;
          return <div role="option" aria-selected={active === index} id={listId + '-' + index} key={item.key}
            title={[item.name, item.code, group, item.path].filter(Boolean).join(' · ')} onClick={() => choose(item)}>
            <span>{highlight(item.name)}</span>
            <small>{highlight([item.code, group].filter(Boolean).join(' · '))}</small>
          </div>;
        })}
      </div>
      {(more || !rows.length) && <div role="status">{loading ? '正在读取指令…' : pending ? '正在搜索…'
        : more ? '仅显示前 ' + limit + ' 条，继续输入以缩小范围' : '没有匹配的指令'}</div>}
    </div>}
  </div>;
}

export function useComboPopup(input: React.RefObject<HTMLInputElement | null>, popup: React.RefObject<HTMLDivElement | null>,
  open: boolean, active: number, term: string) {
  useBrowserLayout(() => {
    const anchor = input.current!;
    if (!open) {
      if (document.activeElement === anchor) anchor.select();
      return;
    }
    const root = popup.current!;
    // Top-layer popovers escape the scrollable inspector, including nested branch cards.
    root.setAttribute('popover', 'manual');
    root.showPopover?.();
    const place = () => {
      const box = anchor.getBoundingClientRect();
      const width = Math.min(Math.max(480, box.width), window.innerWidth - 16);
      const below = window.innerHeight - box.bottom;
      const above = below < 280 && box.top > below;
      root.style.width = width + 'px';
      root.style.left = Math.max(8, Math.min(box.left, window.innerWidth - width - 8)) + 'px';
      root.style.maxHeight = Math.min(340, (above ? box.top : below) - 12) + 'px';
      root.style.top = above ? 'auto' : box.bottom + 4 + 'px';
      root.style.bottom = above ? window.innerHeight - box.top + 4 + 'px' : 'auto';
    };
    place();
    const visibility = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) anchor.blur();
    });
    visibility.observe(anchor);
    const scroll = (event: Event) => {
      if (event.target instanceof Node && !root.contains(event.target)) place();
    };
    window.addEventListener('resize', place);
    window.addEventListener('scroll', scroll, true);
    return () => {
      visibility.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', scroll, true);
      if (root.hidePopover && root.matches(':popover-open')) root.hidePopover();
    };
  }, [open]);
  useBrowserLayout(() => {
    if (active < 0) {
      const list = popup.current?.querySelector('[role=listbox]');
      if (list) list.scrollTop = 0;
    } else popup.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' });
  }, [active, term]);
}
