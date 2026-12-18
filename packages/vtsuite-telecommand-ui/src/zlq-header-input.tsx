import React, { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { formatHeaderHex, headerNumber, headerOptions, parseHeaderHex, type HeaderChoice } from './zlq-header.js';

interface Props {
  field: Record<string, any>;
  value: unknown;
  commands?: readonly Record<string, any>[];
  onChange(value: number | ''): void;
  onBlur?(): void;
  label?: string;
  disabled?: boolean;
  rejectInvalid?: boolean;
}

export function ZlqHeaderInput({ field, value, commands, onChange, onBlur, disabled, label, rejectInvalid }: Props) {
  const role = field.packet_role;
  const address = role === 'destination_address';
  const bits = address ? 16 : 8;
  const caption = label ?? (address ? '目的地址' : role === 'service_type' ? '业务类型' : '业务子类型');
  const options = useMemo(() => headerOptions(field, commands), [field, commands]);
  const hex = formatHeaderHex(headerNumber(field, value), bits);
  const selected = options.findIndex(option => formatHeaderHex(option.value, bits) === hex);
  const display = (option: HeaderChoice) => {
    const code = formatHeaderHex(option.value, bits);
    return option.label.toUpperCase() === code ? code : option.label + '（' + code + '）';
  };
  const idle = selected >= 0 ? display(options[selected]) : hex || String(value ?? '');
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const [active, setActive] = useState(-1);
  const [typing, setTyping] = useState<{ text: string; value: number | '' }>();
  const open = !disabled && active >= 0 && options.length > 0;
  // Preserve leading zeroes and the cursor position while typing. An external
  // change (reset, import source switch) always takes precedence.
  const draft = typing && (typing.value === (value ?? '') || formatHeaderHex(typing.value, bits) === hex) ? typing : undefined;
  const invalid = !!draft?.text.trim() && draft.value === '';
  const choose = (option: HeaderChoice) => {
    setActive(-1);
    setTyping(undefined);
    onChange(option.value);
    input.current?.focus();
  };
  useLayoutEffect(() => {
    if (!open) return;
    const node = list.current!, control = input.current!;
    const align = () => {
      const box = control.getBoundingClientRect();
      const below = window.innerHeight - box.bottom - 8;
      const above = box.top - 8;
      const up = below < Math.min(node.scrollHeight, 224) && above > below;
      node.style.minWidth = box.width + 'px';
      node.style.maxHeight = Math.max(30, Math.min(224, up ? above : below)) + 'px';
      node.style.left = Math.max(4, Math.min(box.left, window.innerWidth - node.offsetWidth - 6)) + 'px';
      node.style.top = (up ? box.top - node.offsetHeight - 3 : box.bottom + 3) + 'px';
    };
    align();
    const hide = (event: Event) => {
      if (!node.contains(event.target as Node) && !control.parentElement?.contains(event.target as Node)) setActive(-1);
    };
    document.addEventListener('pointerdown', hide, true);
    document.addEventListener('scroll', hide, true);
    window.addEventListener('resize', align);
    return () => {
      document.removeEventListener('pointerdown', hide, true);
      document.removeEventListener('scroll', hide, true);
      window.removeEventListener('resize', align);
    };
  }, [open, options]);
  useLayoutEffect(() => {
    if (open) list.current?.children[active]?.scrollIntoView({ block: 'nearest' });
  }, [open, active]);
  return <span className="vtc-zlq-combo" data-role={role}>
    <input ref={input} aria-label={caption} autoComplete="off" spellCheck={false}
      role="combobox" aria-expanded={open} aria-controls={open ? id : undefined}
      aria-activedescendant={open ? id + '-' + active : undefined} aria-invalid={invalid}
      title={invalid ? '请输入有效的 ' + bits + ' 位 HEX' : caption + ' · ' + (hex ? 'HEX ' + hex : '输入 HEX 或选择')}
      placeholder={address ? '输入 HEX 或选择' : 'HEX'} disabled={disabled}
      value={draft?.text ?? idle}
      onFocus={e => e.currentTarget.select()}
      onBlur={() => { setActive(-1); if (!invalid || rejectInvalid) setTyping(undefined); onBlur?.(); }}
      onChange={e => {
        const text = e.currentTarget.value;
        const parsed = parseHeaderHex(text, bits) ?? options.find(o => display(o) === text.trim())?.value ?? '';
        setActive(-1);
        if (rejectInvalid && parsed === '' && text.trim()) {
          // Allow a partial prefix without clearing the stored protocol value.
          if (/^0x$/i.test(text.trim())) setTyping({ text, value: hex ? Number.parseInt(hex, 16) : '' });
          return;
        }
        setTyping({ text, value: parsed });
        onChange(parsed);
      }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Escape' && open) { e.preventDefault(); e.stopPropagation(); setActive(-1); }
        if (e.key === 'Enter' && open && options[active]) { e.preventDefault(); e.stopPropagation(); choose(options[active]); }
        if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && options.length) {
          e.preventDefault(); e.stopPropagation();
          const delta = e.key === 'ArrowDown' ? 1 : -1;
          setActive(open ? (active + delta + options.length) % options.length : Math.max(0, selected));
        }
      }}/>
    {!!options.length && <button type="button" tabIndex={-1} aria-label={'选择' + caption} disabled={disabled}
      onMouseDown={e => e.preventDefault()} onClick={e => {
        e.preventDefault(); input.current?.focus(); setActive(open ? -1 : Math.max(0, selected));
      }}><svg viewBox="0 0 12 7" width="12" height="7" aria-hidden="true"><path d="M1 1l5 5 5-5" fill="none" stroke="currentColor" strokeWidth="1.5"/></svg></button>}
    {open && createPortal(<div id={id} ref={list} role="listbox" aria-label={caption + '候选'} className="vtc-zlq-menu"
      onMouseDown={e => e.preventDefault()}>
      {options.map((option, index) => <div role="option" key={option.label} id={id + '-' + index}
        aria-selected={index === selected} data-active={active === index} onClick={e => {
          e.preventDefault(); e.stopPropagation(); choose(option);
        }}>{display(option)}</div>)}
    </div>, document.body)}
  </span>;
}
