import React, { useLayoutEffect, useRef } from 'react';
import type { StepKind } from './model.js';

export type StepMenuTarget = { stepId: string; x: number; y: number; trigger: HTMLElement; blank?: true };
interface StepMenuProps {
  target: StepMenuTarget;
  index: number;
  count: number;
  close(): void;
  insertAt(index: number, kind?: StepKind): void;
  duplicate(): void;
  remove(): void;
  reorder(from: number, to: number): void;
  isInitialState?: boolean;
  toggleInitialState?(): void;
  markInitialStateThrough?(): void;
}

export function StepContextMenu({ target, index, count, close, insertAt, duplicate, remove, reorder, isInitialState, toggleInitialState, markInitialStateThrough }: StepMenuProps) {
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
  return <div ref={menu} className="vt-test-step-menu" role="menu" aria-label={target.blank ? '插入步骤' : `步骤 ${index + 1} 操作`}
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
    {target.blank ? <>
      <button type="button" role="menuitem" onClick={() => finish(() => insertAt(count))}>
        {count ? '在末尾插入步骤' : '插入步骤'}
      </button>
      {index >= 0 && index < count - 1 &&
        <button type="button" role="menuitem" onClick={() => finish(() => insertAt(index + 1))}>在选中步骤后插入</button>}
      <div role="separator"/>
      <button type="button" role="menuitem" onClick={() => finish(() => insertAt(count, 'COMMAND'))}>添加发令步骤</button>
      <button type="button" role="menuitem" onClick={() => finish(() => insertAt(count, 'VERDICT'))}>添加判读步骤</button>
      <button type="button" role="menuitem" onClick={() => finish(() => insertAt(count, 'CONDITIONAL_SINGLE'))}>添加条件分支</button>
      <button type="button" role="menuitem" onClick={() => finish(() => insertAt(count, 'CALL'))}>引用细则</button>
      <button type="button" role="menuitem" onClick={() => finish(() => insertAt(count, 'JUMP'))}>添加跳转步骤</button>
    </> : <>
      <button type="button" role="menuitem" onClick={() => finish(() => insertAt(index))}>在上方新增步骤</button>
      <button type="button" role="menuitem" onClick={() => finish(() => insertAt(index + 1))}>在下方新增步骤</button>
      <button type="button" role="menuitem" onClick={() => finish(duplicate)}>复制步骤</button>
      <div role="separator"/>
      <button type="button" role="menuitem" disabled={index === 0} onClick={() => finish(() => reorder(index, index - 1))}>上移步骤</button>
      <button type="button" role="menuitem" disabled={index + 1 === count} onClick={() => finish(() => reorder(index, index + 1))}>下移步骤</button>
      {toggleInitialState && <>
        <div role="separator"/>
        <button type="button" role="menuitem" onClick={() => finish(toggleInitialState)}>{isInitialState ? '取消初始状态' : '设为初始状态'}</button>
        {markInitialStateThrough && index > 0 &&
          <button type="button" role="menuitem" onClick={() => finish(markInitialStateThrough)}>将第 1～{index + 1} 步设为初始状态</button>}
      </>}
      <div role="separator"/>
      <button type="button" role="menuitem" className="vt-test-remove-step" onClick={() => finish(remove)}>删除步骤</button>
    </>}
  </div>;
}
