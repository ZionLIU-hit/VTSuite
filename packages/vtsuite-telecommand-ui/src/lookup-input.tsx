import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';
import { formatHeaderHex, parseHeaderHex } from './zlq-header.js';

const useBrowserLayout = typeof window === 'undefined' ? useEffect : useLayoutEffect;
type Choice = { label?: string; value: any };

export function valueText(value: unknown): string {
  return value == null ? '' : typeof value === 'string' ? value : JSON.stringify(value);
}

function code(option: Choice, bits?: number) {
  return bits ? formatHeaderHex(option.value, bits) : valueText(option.value);
}

export function matchingLookupOptions<T extends Choice>(options: T[], query: string, bits?: number) {
  if (!query.trim()) return options;
  const matches = createSearchMatcher(query);
  return options.filter(option => matches([option.label, code(option, bits)]));
}

function display(option: Choice, bits?: number) {
  const label = String(option.label ?? ''), detail = code(option, bits);
  if (!label || label.toUpperCase() === detail) return detail;
  return bits ? label + '（' + detail + '）' : label;
}

// A filter is not a parameter edit. Only an explicit choice, clear, or a
// valid manual HEX entry can write to the command or the protocol definition.
export function lookupCommit(matches: Choice[], query: string | null, active: number, bits?: number, blur = false) {
  if (!blur && matches[active]) return matches[active];
  if (query === null || !query.trim()) return;
  if (bits) {
    // A partial address such as "04" can be a filter for 0404 and 0418.
    // Only Enter, an explicit 0x prefix or a full code disambiguates it.
    if (blur && matches.length && !/^0x/i.test(query.trim()) && query.replace(/\s/g, '').length < bits / 4) return;
    const value = parseHeaderHex(query, bits);
    if (value !== undefined) return { value };
  }
  if (blur) return;
  if (matches.length === 1) return matches[0];
  const exact = matches.filter(option => display(option, bits) === query.trim());
  if (exact.length === 1) return exact[0];
}

interface Props {
  label: string;
  options: Choice[];
  selected?: Choice;
  fallback: string;
  role?: string;
  bits?: number;
  disabled?: boolean;
  onChange(value: any): void;
  onBlur?(): void;
  onLookupValidity?(valid: boolean): void;
}

export function LookupInput({ label, options, selected, fallback, role, bits, disabled, onChange, onBlur, onLookupValidity }: Props) {
  const idle = selected ? display(selected, bits) : fallback;
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const id = useId();
  const [expanded, expand] = useState(false);
  const [draft, edit] = useState<string | null>(null);
  const [active, activate] = useState(-1);
  const open = expanded && !disabled && options.length > 0;
  const matches = useMemo(() => matchingLookupOptions(options, draft ?? '', bits), [options, draft, bits]);
  const current = matches[active] ? active : draft === null && selected ? matches.indexOf(selected) : -1;
  const manual = bits && draft ? parseHeaderHex(draft, bits) : undefined;
  const pending = draft !== null;
  const editable = () => !disabled && input.current?.matches(':enabled') && !input.current.readOnly;
  const reset = () => {
    expand(false); activate(-1); edit(null);
    if (pending) onLookupValidity?.(true);
  };
  const choose = (option: Choice) => {
    if (!editable()) return;
    reset();
    onChange(option.value);
  };
  const show = () => {
    if (!editable()) return;
    expand(true);
    if (!pending) input.current?.select();
  };
  useBrowserLayout(() => {
    // Never apply an unfinished filter to a reset form or another field.
    if (pending || disabled) reset();
  }, [idle, label, disabled]);
  useBrowserLayout(() => {
    if (!open) return;
    const node = list.current!, control = input.current!;
    const align = () => {
      const box = control.getBoundingClientRect();
      const below = window.innerHeight - box.bottom - 8;
      const above = box.top - 8;
      const up = below < Math.min(node.scrollHeight, 224) && above > below;
      node.style.minWidth = Math.min(window.innerWidth - 12, Math.max(126, box.width)) + 'px';
      node.style.maxHeight = Math.max(30, Math.min(224, up ? above : below)) + 'px';
      node.style.left = Math.max(4, Math.min(box.left, window.innerWidth - node.offsetWidth - 6)) + 'px';
      node.style.top = (up ? box.top - node.offsetHeight - 3 : box.bottom + 3) + 'px';
    };
    align();
    const outside = (event: Event) => {
      if (!node.contains(event.target as Node) && !control.parentElement?.contains(event.target as Node)) control.blur();
    };
    const scroll = (event: Event) => {
      if (!node.contains(event.target as Node)) align();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('scroll', scroll, true);
    window.addEventListener('resize', align);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('scroll', scroll, true);
      window.removeEventListener('resize', align);
    };
  }, [open, matches]);
  useBrowserLayout(() => {
    if (!open || !list.current) return;
    const menu = list.current;
    const option = menu.children[current] as HTMLElement | undefined;
    if (!option) menu.scrollTop = 0;
    else if (option.offsetTop < menu.scrollTop) menu.scrollTop = option.offsetTop;
    else if (option.offsetTop + option.offsetHeight > menu.scrollTop + menu.clientHeight)
      menu.scrollTop = option.offsetTop + option.offsetHeight - menu.clientHeight;
  }, [open, current, matches]);

  const invalid = !!draft?.trim() && !matches.length && manual === undefined;
  return <span className="vtc-zlq-combo" data-role={role}>
    <input ref={input} aria-label={label} autoComplete="off" spellCheck={false}
      role="combobox" aria-expanded={open} aria-controls={open ? id : undefined} aria-autocomplete="list"
      aria-activedescendant={open && current >= 0 ? id + '-' + current : undefined} aria-invalid={invalid}
      title={bits ? label + ' · 输入 HEX 或选择' : '多个关键词用空格分隔'}
      placeholder={bits ? bits === 16 ? '输入 HEX 或选择' : 'HEX' : '搜索或选择含义'} disabled={disabled}
      value={draft ?? idle} onFocus={show} onClick={show}
      onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
      onBlur={() => {
        const option = !composing.current && lookupCommit(matches, draft, active, bits, true);
        composing.current = false;
        if (option && editable()) choose(option); else reset();
        onBlur?.();
      }}
      onChange={event => {
        if (!editable()) return;
        edit(event.currentTarget.value); expand(true); activate(-1);
        if (!pending) onLookupValidity?.(false);
      }}
      onKeyDown={event => {
        if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229 || !editable()) return;
        if (event.key === 'Escape' && (open || pending)) {
          event.preventDefault(); event.stopPropagation(); reset(); input.current?.select();
        } else if (event.key === 'Enter' && (open || pending)) {
          event.preventDefault(); event.stopPropagation();
          const option = lookupCommit(matches, draft, active, bits);
          if (option) choose(option);
          else if (!pending) reset();
        } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && matches.length) {
          event.preventDefault(); event.stopPropagation();
          expand(true);
          activate(event.key === 'ArrowDown' ? (current + 1) % matches.length : current <= 0 ? matches.length - 1 : current - 1);
        }
      }}/>
    {!disabled && (idle || draft) && <button className="vtc-lookup-clear" type="button" tabIndex={-1}
      aria-label={'清空' + label} title="清空" onMouseDown={event => event.preventDefault()} onClick={event => {
        event.preventDefault(); event.stopPropagation();
        if (!editable()) return;
        input.current?.focus();
        reset(); expand(true); onChange('');
      }}>×</button>}
    {!!options.length && !disabled && <button className="vtc-lookup-expand" type="button" tabIndex={-1} aria-label={'选择' + label}
      onMouseDown={event => event.preventDefault()} onClick={event => {
        event.preventDefault(); event.stopPropagation();
        if (!editable()) return;
        if (open) reset();
        else { input.current?.focus(); show(); }
      }}><svg viewBox="0 0 12 7" width="11" height="7" aria-hidden="true"><path d="M1 1l5 5 5-5" fill="none" stroke="currentColor" strokeWidth="1.5"/></svg></button>}
    {open && createPortal(<div id={id} ref={list} role="listbox" aria-label={label + '候选'} className="vtc-zlq-menu"
      onMouseDown={event => event.preventDefault()}>
      {matches.map((option, index) => <div role="option" key={index} id={id + '-' + index}
        aria-selected={option === selected} data-active={current === index} onClick={event => {
          event.preventDefault(); event.stopPropagation(); choose(option);
        }}>
        <span>{display(option, bits)}</span>
        {!bits && !!option.label && option.label !== code(option) && <small>{code(option)}</small>}
      </div>)}
      {!matches.length && <div role="status">{manual === undefined ? '没有匹配的选项' : '回车确认 HEX ' + formatHeaderHex(manual, bits!)}</div>}
    </div>, input.current?.closest('dialog') ?? document.body)}
  </span>;
}
