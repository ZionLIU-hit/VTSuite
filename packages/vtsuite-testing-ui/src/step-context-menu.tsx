import React, { useLayoutEffect, useRef } from 'react';
import type { StepKind } from './model.js';

export type StepMenuTarget = { stepId: string; x: number; y: number; trigger: HTMLElement; blank?: true };
interface StepMenuProps {
  target: StepMenuTarget;
  rules?: { reference(): void; disabled: boolean };
  index: number;
  count: number;
  selectedCount?: number;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  close(): void;
  insertAt(index: number, kind?: StepKind): void;
  groupRows?(): void;
  duplicate(): void;
  remove(): void;
  reorder(direction: -1 | 1): void;
}

export function StepContextMenu({ target, index, count, close, rules, insertAt, groupRows, duplicate, remove, reorder,
  selectedCount = 1, canMoveUp = index > 0, canMoveDown = index + 1 < count }: StepMenuProps) {
  const noun = rules ? '规则' : '步骤';
  const subject = selectedCount > 1 ? ' ' + selectedCount + (rules ? ' 条规则' : ' 个步骤') : noun;
  const insertion = index >= 0 ? index + 1 : count;
  const where = insertion === count ? '在末尾插入' + noun : '在选中' + noun + '后插入';
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = menu.current!;
    // Use the top layer to escape the editor's scrolling and containment boundaries.
    root.setAttribute('popover', 'manual');
    root.showPopover?.();
    const bounds = root.getBoundingClientRect();
    root.style.left = Math.max(4, Math.min(target.x, window.innerWidth - bounds.width - 4)) + 'px';
    root.style.top = Math.max(4, Math.min(target.y, window.innerHeight - bounds.height - 4)) + 'px';
    root.querySelector('button')?.focus({ preventScroll: true });
    const dismissOutside = (event: Event) => {
      if (!(event.target instanceof Node) || !root.contains(event.target)) close();
    };
    window.addEventListener('pointerdown', dismissOutside, true);
    window.addEventListener('scroll', dismissOutside, true);
    window.addEventListener('blur', close);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('pointerdown', dismissOutside, true);
      window.removeEventListener('scroll', dismissOutside, true);
      window.removeEventListener('blur', close);
      window.removeEventListener('resize', close);
      if (root.hidePopover && root.matches(':popover-open')) root.hidePopover();
    };
  }, [target, close]);

  const finish = (action?: () => void) => {
    close();
    target.trigger.focus({ preventScroll: true });
    action?.();
  };
  return <div ref={menu} className="vt-test-step-menu" role="menu" aria-label={target.blank ? where : selectedCount > 1 ? '已选' + subject + '操作' : `${noun} ${index + 1} 操作`}
    onContextMenu={event => event.preventDefault()}
    onKeyDown={event => {
      if (event.key === 'Escape' || event.key === 'Tab') {
        event.preventDefault(); event.stopPropagation(); finish(); return;
      }
      const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')];
      const at = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : event.key === 'ArrowDown' ? (at + 1) % items.length
        : event.key === 'ArrowUp' ? (at + items.length - 1) % items.length : -1;
      if (next >= 0) { event.preventDefault(); event.stopPropagation(); items[next].focus(); }
    }}>
    {target.blank && rules ? <>
      <button type="button" role="menuitem" disabled={rules.disabled} onClick={() => finish(() => insertAt(insertion))}>新建规则</button>
      <button type="button" role="menuitem" disabled={rules.disabled} onClick={() => finish(rules.reference)}>引用规则…</button>
    </> : target.blank ? <>
      <button type="button" role="menuitem" onClick={() => finish(() => insertAt(insertion, 'COMMAND'))}>添加发令步骤</button>
      <button type="button" role="menuitem" onClick={() => finish(() => insertAt(insertion, 'VERDICT'))}>添加顺序判读</button>
      <button type="button" role="menuitem" onClick={() => finish(() => insertAt(insertion, 'CONDITIONAL_SINGLE'))}>添加条件分支</button>
      <button type="button" role="menuitem" onClick={() => finish(() => insertAt(insertion, 'CALL'))}>引用细则</button>
      <button type="button" role="menuitem" onClick={() => finish(() => insertAt(insertion, 'JUMP'))}>添加跳转步骤</button>
    </> : <>
      <button type="button" role="menuitem" onClick={() => finish(() => insertAt(index))}>在上方新增{noun}</button>
      <button type="button" role="menuitem" onClick={() => finish(() => insertAt(index + 1))}>在下方新增{noun}</button>
      <button type="button" role="menuitem" onClick={() => finish(duplicate)}>复制{subject}</button>
      {groupRows && <button type="button" role="menuitem" onClick={() => finish(groupRows)}>分组…</button>}
      <div role="separator"/>
      <button type="button" role="menuitem" disabled={!canMoveUp} onClick={() => finish(() => reorder(-1))}>上移{subject}</button>
      <button type="button" role="menuitem" disabled={!canMoveDown} onClick={() => finish(() => reorder(1))}>下移{subject}</button>
      <div role="separator"/>
      <button type="button" role="menuitem" className="vt-test-remove-step" onClick={() => finish(remove)}>删除{subject}</button>
    </>}
  </div>;
}
