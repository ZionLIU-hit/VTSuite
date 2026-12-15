import React, { useEffect, useRef, useState } from 'react';

type Position = { left: number; top: number };
export interface BasketItem { key: string; name: string; id: string; detail?: string }
export interface SelectionBasketProps {
  items: BasketItem[]; limit: number; onRemove(keys: string[]): void; onClear(): void;
  onCancel(): void; onComplete(): void; title?: string; message?: string; allowEmpty?: boolean;
  initialPosition?: Position;
  className?: string; cancelLabel?: string; completeLabel?: string; children?: React.ReactNode;
}

export function SelectionBasket({ items, limit, onRemove, onClear, onCancel, onComplete, message, title, allowEmpty,
  initialPosition, className, cancelLabel = '取消', completeLabel = '完成并返回', children }: SelectionBasketProps) {
  const root = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const previousCount = useRef(items.length);
  useEffect(() => {
    if (items.length > previousCount.current && list.current) list.current.scrollTop = list.current.scrollHeight;
    previousCount.current = items.length;
  }, [items.length]);
  const drag = useRef<Position>();
  const [marked, setMarked] = useState<string[]>([]);
  const anchor = useRef<string>();
  const [position, move] = useState<Position | undefined>(initialPosition);
  const place = ({ left, top }: Position) => {
    const node = root.current;
    if (!node) return;
    const clamp = (v: number, available: number) => Math.max(6, Math.min(available - 6, v));
    move({ left: clamp(left, window.innerWidth - node.offsetWidth), top: clamp(top, window.innerHeight - node.offsetHeight) });
  };
  useEffect(() => {
    const node = root.current!;
    const fit = () => place(node.getBoundingClientRect());
    const observer = new ResizeObserver(fit);
    observer.observe(node);
    window.addEventListener('resize', fit);
    return () => { observer.disconnect(); window.removeEventListener('resize', fit); };
  }, []);
  const keys = new Set(items.map(item => item.key));
  const active = new Set(marked.filter(key => keys.has(key)));
  const remove = (keys: string[]) => {
    setMarked([...active].filter(key => !keys.includes(key)));
    if (anchor.current && keys.includes(anchor.current)) anchor.current = undefined;
    onRemove(keys);
  };
  const mark = (event: React.MouseEvent, key: string, index: number) => {
    const start = items.findIndex(item => item.key === anchor.current);
    if (event.shiftKey && start >= 0) {
      setMarked(items.slice(Math.min(start, index), Math.max(start, index) + 1).map(item => item.key));
    } else {
      anchor.current = key;
      setMarked(event.ctrlKey || event.metaKey
        ? active.has(key) ? [...active].filter(item => item !== key) : [...active, key]
        : [key]);
    }
  };
  const label = title || '正在选择遥测';
  const focusChip = (index: number) => list.current?.querySelectorAll<HTMLButtonElement>('.vtm-basket-chip button:first-child')[index]?.focus();
  return <aside className={'vtm-selection-basket' + (className ? ' ' + className : '')} role="dialog" aria-label={label} ref={root}
    style={position && { ...position, right: 'auto' }}
    onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onCancel(); return; }
      if ((event.target as Element).closest('input,select,textarea')) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
        event.preventDefault(); event.stopPropagation(); setMarked([...keys]);
      }
      const chipIndex = (event.target as Element).closest<HTMLElement>('[data-chip-index]')?.dataset.chipIndex;
      if ((event.key === 'Delete' || event.key === 'Backspace') && (active.size || chipIndex !== undefined)) {
        event.preventDefault(); event.stopPropagation();
        const indices = items.flatMap((item, i) => active.has(item.key) ? [i] : []);
        if (!indices.length) indices.push(Number(chipIndex));
        const next = Math.min(indices[0], items.length - indices.length - 1);
        remove(indices.map(i => items[i].key));
        if (next >= 0) requestAnimationFrame(() => focusChip(next));
      }
      if (chipIndex !== undefined && ['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(event.key)) {
        event.preventDefault(); event.stopPropagation();
        const index = Number(chipIndex) + (event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1);
        if (items[index]) { anchor.current = items[index].key; setMarked([items[index].key]); focusChip(index); }
      }
    }}>
    <div className="vtm-basket-title"
      onPointerDown={e => {
        if (e.button || (e.target as Element).closest('button')) return;
        const box = root.current!.getBoundingClientRect();
        drag.current = { left: e.clientX - box.left, top: e.clientY - box.top };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={e => {
        const origin = drag.current;
        if (origin && e.currentTarget.hasPointerCapture(e.pointerId)) place({ left: e.clientX - origin.left, top: e.clientY - origin.top });
      }}
      onLostPointerCapture={() => { drag.current = undefined; }}>
      <strong>{label} · {items.length} 项</strong>
      <button type="button" aria-label="取消选取" onClick={onCancel}>×</button>
    </div>
    <div className="vtm-basket-list" ref={list}>
      {!items.length && <div className="vtm-basket-empty">尚未添加遥测</div>}
      {items.map((item, index) => <div className="vtm-basket-chip" key={item.key} data-chip-index={index} data-active={active.has(item.key)}
        title={[item.name, item.id, item.detail].filter(Boolean).join(' · ')}>
        <button type="button" aria-pressed={active.has(item.key)} onClick={e => mark(e, item.key, index)}>
          {item.name && item.name !== item.id && <span>{item.name}</span>}<code>{item.id}</code>
        </button>
        <button type="button" aria-label={'移除 ' + item.id} onClick={() => remove([item.key])}>×</button>
      </div>)}
    </div>
    {children}
    {message && <div role="status" className="vtm-basket-status">{message}</div>}
    <div className="vtm-basket-controls">
      <button type="button" disabled={!active.size} onClick={() => remove([...active])}>移除</button>
      <button type="button" disabled={!items.length} onClick={() => { setMarked([]); anchor.current = undefined; onClear(); }}>清空</button>
      <button type="button" onClick={onCancel}>{cancelLabel}</button>
      <button type="button" disabled={(!items.length && !allowEmpty) || (limit > 0 && items.length > limit)}
        onClick={onComplete}>{completeLabel}</button>
    </div>
  </aside>;
}
