import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Dialog } from './components.js';
import { listedDeletionBlock, type TestingController, type TestingState } from './controller.js';
import type { Specification } from './model.js';
import styles from './spec-menu.css';

type Target = Specification | 'released';
type Menu = { modelId: string; x: number; y: number; trigger: HTMLElement; target?: Target };

export function useSpecMenu(controller: TestingController, state: TestingState, create: () => void) {
  const [menu, setMenu] = useState<Menu>();
  const [confirm, setConfirm] = useState<Specification>();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { setMenu(undefined); setConfirm(undefined); }, [state.modelId]);
  useLayoutEffect(() => {
    const root = ref.current;
    if (!menu || !root) return;
    root.setAttribute('popover', 'manual');
    root.showPopover?.();
    const { width, height } = root.getBoundingClientRect();
    root.style.left = Math.max(4, Math.min(menu.x, window.innerWidth - width - 4)) + 'px';
    root.style.top = Math.max(4, Math.min(menu.y, window.innerHeight - height - 4)) + 'px';
    root.querySelector('button')?.focus({ preventScroll: true });
    const dismiss = (event: Event) => {
      if (!event.composedPath().includes(root)) setMenu(undefined);
    };
    const abort = new AbortController();
    const options = { signal: abort.signal, capture: true };
    for (const event of ['pointerdown', 'scroll', 'resize']) window.addEventListener(event, dismiss, options);
    window.addEventListener('blur', dismiss, { signal: abort.signal });
    return () => {
      abort.abort();
      if (root.hidePopover && root.matches(':popover-open')) root.hidePopover();
    };
  }, [menu]);

  const open = (event: React.MouseEvent<HTMLElement>, target?: Target) => {
    if ((event.target as HTMLElement).closest('input,textarea,dialog,[role=menu]')) return;
    event.preventDefault();
    event.stopPropagation();
    if (!state.modelId || state.busy || state.pendingNavigation) return;
    const trigger = event.currentTarget;
    const anchor = trigger.getBoundingClientRect();
    setMenu({ modelId: state.modelId, x: event.clientX || anchor.left, y: event.clientY || anchor.top, target, trigger });
  };
  const closeMenu = () => {
    setMenu(undefined);
    menu?.trigger.focus({ preventScroll: true });
  };
  const target = menu?.target;
  const reason = target === 'released' ? '已发布的细则不能删除。' : target && listedDeletionBlock(state, target);
  const disabled = !state.modelId || state.busy || !!state.pendingNavigation;
  const close = () => { if (!controller.getSnapshot().busy) setConfirm(undefined); };
  const blocked = confirm && listedDeletionBlock(state, confirm);
  const popup = <>
    <style>{styles}</style>
    {menu && menu.modelId === state.modelId && <div ref={ref} className="vt-test-step-menu vt-test-spec-menu"
      role="menu" aria-label="细则操作" onContextMenu={event => event.preventDefault()}
      onKeyDown={event => {
        if (event.key === 'Escape' || event.key === 'Tab') {
          event.preventDefault(); event.stopPropagation(); closeMenu(); return;
        }
        if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
          event.preventDefault(); event.stopPropagation();
          const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'));
          const current = items.indexOf(document.activeElement as HTMLButtonElement);
          const index = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
            : (current + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
          items[index]?.focus();
        }
      }}>
      <button type="button" role="menuitem" disabled={disabled} onClick={() => { closeMenu(); create(); }}>新建细则</button>
      {target && <button type="button" role="menuitem" className="vt-test-remove-spec" disabled={disabled || !!reason}
        title={reason || '删除草稿'} onClick={() => {
          if (target === 'released' || reason) return;
          closeMenu(); controller.patch({ error: '' }); setConfirm(target);
        }}>删除草稿…</button>}
    </div>}
    {confirm && confirm.model_id === state.modelId && <Dialog title="删除草稿" close={close} actions={<>
      <button disabled={state.busy} onClick={close}>取消</button><span className="vt-test-spacer"/>
      <button className="vt-test-danger" disabled={disabled || !!blocked}
        onClick={() => void controller.removeDraft(() => setConfirm(undefined), confirm)}>确认删除草稿</button>
    </>}>
      <p>删除「{confirm.name || '未命名细则'}」草稿？</p>
      {state.catalogPublications.some(item => item.specification_id === confirm.specification_id) &&
        <p>该细则的已发布版本仍可从资源管理器查看。</p>}
      {(blocked || state.error) && <p role="alert" className="vt-test-inline-alert">{blocked || state.error}</p>}
    </Dialog>}
  </>;
  return { open, popup };
}
