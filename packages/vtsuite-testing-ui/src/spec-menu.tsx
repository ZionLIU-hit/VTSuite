import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Dialog } from './components.js';
import { listedDeletionBlock, type TestingController, type TestingState } from './controller.js';
import type { Publication, Specification } from './model.js';
import styles from './spec-menu.css';

type Target = Specification | 'released';
type Menu = { modelId: string; x: number; y: number; trigger: HTMLElement; target?: Target; publication?: Publication };

export function useSpecMenu(controller: TestingController, state: TestingState, create: (folder?: string) => void, exportDelivery: (pub: Publication) => void) {
  const [menu, setMenu] = useState<Menu>();
  const [confirm, setConfirm] = useState<Specification>();
  const [dupTarget, setDupTarget] = useState<Specification>();
  const [dupName, setDupName] = useState('');
  const [dupFolder, setDupFolder] = useState('');
  const [moveTarget, setMoveTarget] = useState<Specification>();
  const [moveFolder, setMoveFolder] = useState('');
  const [folderDialog, setFolderDialog] = useState(false);
  const [folderName, setFolderName] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { setMenu(undefined); setConfirm(undefined); setDupTarget(undefined); setMoveTarget(undefined); setFolderDialog(false); }, [state.modelId]);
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

  const open = (event: React.MouseEvent<HTMLElement>, target?: Target, published?: Publication) => {
    if ((event.target as HTMLElement).closest('input,textarea,dialog,[role=menu]')) return;
    event.preventDefault();
    event.stopPropagation();
    if (!state.modelId || state.busy || state.pendingNavigation) return;
    const trigger = event.currentTarget;
    const anchor = trigger.getBoundingClientRect();
    const publication = published ?? (target && target !== 'released' ? state.catalogPublications
      .filter(item => item.specification_id === target.specification_id)
      .sort((a, b) => b.publication_revision - a.publication_revision)[0] : undefined);
    setMenu({ modelId: state.modelId, publication, x: event.clientX || anchor.left, y: event.clientY || anchor.top, target, trigger });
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
      <button type="button" role="menuitem" disabled={disabled} onClick={() => { closeMenu(); create(target && target !== 'released' ? target.folder : undefined); }}>新建细则</button>
      <button type="button" role="menuitem" disabled={disabled} onClick={() => {
        closeMenu();
        setFolderName(target && target !== 'released' && target.folder ? target.folder + '/' : '');
        setFolderDialog(true);
      }}>新建分类…</button>
      {menu.publication && <button type="button" role="menuitem" disabled={disabled}
        onClick={() => { closeMenu(); exportDelivery(menu.publication!); }}>导出交付包（第 {menu.publication.publication_revision} 版）…</button>}
      {target && target !== 'released' && <>
        <button type="button" role="menuitem" disabled={disabled} onClick={() => {
          closeMenu();
          setDupTarget(target);
          setDupName((target.name || '未命名细则') + ' - 副本');
          setDupFolder(target.folder ?? '');
        }}>复制为新工况…</button>
        <button type="button" role="menuitem" disabled={disabled} onClick={() => {
          closeMenu();
          setMoveTarget(target);
          setMoveFolder(target.folder ?? '');
        }}>移动到分类…</button>
      </>}
      {target && <button type="button" role="menuitem" className="vt-test-remove-spec" disabled={disabled || !!reason}
        title={reason || '删除草稿'} onClick={() => {
          if (target === 'released' || reason) return;
          closeMenu(); controller.patch({ error: '' }); setConfirm(target);
        }}>删除草稿…</button>}
    </div>}
    {folderDialog && <Dialog title="新建分类" close={() => setFolderDialog(false)} actions={<>
      <button disabled={state.busy} onClick={() => setFolderDialog(false)}>取消</button><span className="vt-test-spacer"/>
      <button className="vt-test-primary" disabled={disabled || !folderName.trim()} onClick={() => {
        const name = folderName.trim();
        setFolderDialog(false);
        void controller.createFolder(name);
      }}>创建分类</button>
    </>}>
      <label className="vt-test-field"><span>分类名称（支持多级，如 单机开关/电源）</span>
        <input value={folderName} onChange={e => setFolderName(e.target.value)} autoFocus
          onKeyDown={e => {
            if (e.key === 'Enter' && folderName.trim()) {
              const name = folderName.trim();
              setFolderDialog(false);
              void controller.createFolder(name);
            }
          }}/>
      </label>
    </Dialog>}
    {dupTarget && dupTarget.model_id === state.modelId && <Dialog title="复制为新工况" close={() => setDupTarget(undefined)} actions={<>
      <button disabled={state.busy} onClick={() => setDupTarget(undefined)}>取消</button><span className="vt-test-spacer"/>
      <button className="vt-test-primary" disabled={disabled || !dupName.trim()} onClick={() => {
        const spec = dupTarget;
        setDupTarget(undefined);
        void controller.duplicateSpec(spec.specification_id, dupName, dupFolder);
      }}>确认复制</button>
    </>}>
      <label className="vt-test-field"><span>新工况名称</span>
        <input value={dupName} onChange={e => setDupName(e.target.value)} autoFocus/>
      </label>
      <label className="vt-test-field"><span>所属分类</span>
        <select value={dupFolder} onChange={e => setDupFolder(e.target.value)}>
          <option value="">未分类（根目录）</option>
          {state.folders.map(f => <option key={f} value={f}>{f}</option>)}
        </select>
      </label>
    </Dialog>}
    {moveTarget && moveTarget.model_id === state.modelId && <Dialog title="移动到分类" close={() => setMoveTarget(undefined)} actions={<>
      <button disabled={state.busy} onClick={() => setMoveTarget(undefined)}>取消</button><span className="vt-test-spacer"/>
      <button className="vt-test-primary" disabled={disabled} onClick={() => {
        const spec = moveTarget;
        setMoveTarget(undefined);
        void controller.moveSpec(spec.specification_id, moveFolder);
      }}>确认移动</button>
    </>}>
      <p>将「{moveTarget.name || '未命名细则'}」移动到：</p>
      <select value={moveFolder} onChange={e => setMoveFolder(e.target.value)} style={{ width: '100%' }}>
        <option value="">未分类（根目录）</option>
        {state.folders.map(f => <option key={f} value={f}>{f}</option>)}
      </select>
    </Dialog>}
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
