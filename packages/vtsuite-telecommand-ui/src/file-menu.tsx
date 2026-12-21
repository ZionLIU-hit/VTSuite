import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { isProtocolDirectory } from '../../vtsuite-library/src/resource-kinds.js';
import type { TelecommandController, TcState } from './controller.js';
import { newProtocolModal } from './resource-menus.js';

type Submenu = '协议库管理' | '导入' | '导出';
const useMenuLayout = typeof window === 'undefined' ? useEffect : useLayoutEffect;

export function FileMenu({ controller, state, model, onOpenInterface, onProtocol, onCommands, onBin, onRegisteredBin, onHistory }: {
  controller: TelecommandController;
  state: TcState;
  model?: { name: string };
  onOpenInterface(): void;
  onProtocol(): void;
  onCommands(): void;
  onBin(): void;
  onRegisteredBin?(): void;
  onHistory(): void;
}) {
  const blocked = !model || !!state.busy;
  const [menuOpen, setMenuOpen] = useState(false), rootMenu = useRef<HTMLDetailsElement>(null);
  const [submenu, setSubmenu] = useState<Submenu | null>(null);
  const dropdown = useRef<HTMLDivElement>(null);
  useMenuLayout(() => {
    const menu = dropdown.current;
    if (!menuOpen || !menu) return;
    const position = () => {
      const box = menu.getBoundingClientRect();
      const flyout = menu.querySelector<HTMLElement>('.vtc-submenu:not([hidden])');
      const width = flyout?.offsetWidth ?? box.width;
      const right = box.right + width + 4 <= window.innerWidth || window.innerWidth - box.right > box.left;
      menu.dataset.side = right ? 'right' : 'left';
      const anchor = flyout?.previousElementSibling;
      if (!flyout || !anchor) return;
      const x = right ? box.right - 1 : box.left - width + 1;
      const y = anchor.getBoundingClientRect().top - 6;
      flyout.style.left = Math.max(4, Math.min(x, window.innerWidth - width - 4)) + 'px';
      flyout.style.top = Math.max(4, Math.min(y, window.innerHeight - flyout.offsetHeight - 4)) + 'px';
    };
    position();
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    return () => { window.removeEventListener('resize', position); window.removeEventListener('scroll', position, true); };
  }, [menuOpen, submenu]);
  useEffect(() => {
    if (!menuOpen) { setSubmenu(null); return; }
    const outside = (event: PointerEvent) => { if (!(event.target instanceof Node) || !rootMenu.current?.contains(event.target)) setMenuOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setMenuOpen(false); };
    window.addEventListener('pointerdown', outside); window.addEventListener('keydown', escape);
    return () => { window.removeEventListener('pointerdown', outside); window.removeEventListener('keydown', escape); };
  }, [menuOpen]);
  const flyout = (label: Submenu, children: React.ReactNode) => <div className="vtc-flyout">
    <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={submenu === label}
      onPointerEnter={() => setSubmenu(label)} onClick={() => setSubmenu(label)}
      onKeyDown={event => {
        if (!['ArrowRight', 'ArrowDown', 'Enter', ' '].includes(event.key)) return;
        event.preventDefault();
        const panel = event.currentTarget.nextElementSibling;
        setSubmenu(label);
        requestAnimationFrame(() => panel?.querySelector<HTMLButtonElement>('button:enabled')?.focus());
      }}>{label}</button>
    <div className="vtc-submenu" role="menu" aria-label={label} hidden={submenu !== label}
      onKeyDown={event => {
        if (event.key !== 'ArrowLeft' && event.key !== 'Escape') return;
        event.preventDefault(); event.stopPropagation();
        (event.currentTarget.previousElementSibling as HTMLButtonElement).focus();
        setSubmenu(null);
      }}>{children}</div>
  </div>;
  const run = (action: () => void) => { setMenuOpen(false); action(); };
  const openLibrary = () => controller.patch({ mode: 'protocol', modal: { kind: 'resource', resourceType: 'protocol', action: 'open', path: '', candidates: [], returnMode: 'protocol' } });
  const basename = String(state.protocol?.file?.name ?? '新协议库.json').replace(/\.[^.]+$/, '');
  const createNew = () => controller.patch({ modal: { kind: 'protocol-file', action: 'create' } });
  const importIntoCurrent = () => controller.patch({ modal: { kind: 'resource', resourceType: 'protocol', action: 'import', path: '', candidates: [], returnMode: 'protocol' } });
  const copyProtocol = () => controller.patch({ error: '', modal: { kind: 'copy-protocol',
    sourceResourceId: state.protocol?.resourceId, sourceName: state.protocol?.file?.name,
    filename: basename + ' 副本.json' } });
  const saveAs = () => { const directory = controller.library.getSnapshot().sources.find(source => source.modelId === state.modelId && isProtocolDirectory(source, 'tc_protocol')); controller.patch({ modal: { kind: 'save-as', directory: directory?.absolutePath ?? '', filename: basename + ' 副本.json' } }); };
  const protocolExport = (extension: 'json' | 'xml' | 'docx') => controller.patch({ modal: { kind: 'export', exportType: 'protocol', directory: '', filename: basename + '.' + extension } });
  return <div className="vtc-heading-file"><details ref={rootMenu} open={menuOpen} onToggle={event => setMenuOpen(event.currentTarget.open)} className="vtc-file-menu"><summary>文件</summary><div className="vtc-file-dropdown" role="menu" ref={dropdown}
    onPointerOver={event => { if (event.target instanceof Element && event.target.parentElement === event.currentTarget) setSubmenu(null); }}>
    <button role="menuitem" disabled={blocked} onClick={() => run(createNew)}>新建协议库…</button>
    <button role="menuitem" disabled={blocked} onClick={() => run(openLibrary)}>打开已登记协议库…</button>
    <button role="menuitem" disabled={blocked || !state.protocolDraft} title={!state.protocolDraft ? '请先打开或新建协议库' : undefined}
      onClick={() => run(() => controller.patch({ error: '', modal: newProtocolModal(state.protocolDraft!.commands) }))}>新增协议…</button>
    <button role="menuitem" disabled={!state.protocol || !state.dirty} onClick={() => run(() => void controller.saveProtocol())}>保存协议库 <kbd>Ctrl+S</kbd></button>
    {flyout('协议库管理', <>
      <button role="menuitem" disabled={!state.protocol} onClick={() => run(() => controller.patch({ modal: { kind: 'protocol-info' } }))}>协议库信息…</button>
      <button role="menuitem" disabled={!state.protocol} onClick={() => run(copyProtocol)}>复制协议库…</button>
      <button role="menuitem" disabled={!state.protocol} onClick={() => run(saveAs)}>另存为…</button>
      <button role="menuitem" disabled={!state.protocol} onClick={() => run(() => void controller.closeProtocol())}>取消加载协议库</button>
    </>)}
    <hr/>
    {flyout('导入', <>
      <button role="menuitem" disabled={blocked} title="选择 JSON 或 XML 协议文件，包括 command_catalog.json" onClick={() => run(onProtocol)}>导入遥控协议…</button>
      <button role="menuitem" disabled={blocked || !state.protocol} title={!state.protocol ? '请先打开或新建协议库' : undefined} onClick={() => run(() => controller.patch({ error: '', modal: { kind: 'xlsx-protocol' } }))}>导入遥控协议（XLSX）…</button>
      <button role="menuitem" disabled={blocked} onClick={() => run(() => controller.patch({ error: '', modal: { kind: 'scene-protocol' } }))}>场景协议（XLSX）…</button>
      <button role="menuitem" disabled={blocked} onClick={() => run(importIntoCurrent)}>合并导入协议…</button>
      <button role="menuitem" disabled={blocked} title="选择包含 bin-settings.json 的 commands 文件夹" onClick={() => run(onCommands)}>导入指令库…</button>
      <button role="menuitem" disabled={blocked} onClick={() => run(onBin)}>导入 BIN…</button>
      {onRegisteredBin && <button role="menuitem" disabled={blocked} onClick={() => run(onRegisteredBin)}>批量导入已登记 BIN…</button>}
      <button role="menuitem" disabled={blocked} onClick={() => run(onHistory)}>导入记录与 B 令…</button>
    </>)}
    {flyout('导出', <>
      <button role="menuitem" disabled={!state.protocol} onClick={() => run(() => protocolExport('json'))}>遥控协议库（JSON）…</button>
      <button role="menuitem" disabled={!state.protocol} onClick={() => run(() => protocolExport('xml'))}>遥控协议库（XML）…</button>
      <button role="menuitem" disabled={!state.protocol} onClick={() => run(() => protocolExport('docx'))}>遥控协议库（DOCX）…</button>
    </>)}
    <hr/>
    <button role="menuitem" disabled={blocked} onClick={() => run(() => controller.patch({ error: '', modal: { kind: 'injection-formats' } }))}>注入格式管理…</button>
    <button role="menuitem" disabled={!model || !!state.busy} onClick={() => run(() => controller.patch({ error: '', modal: { kind: 'parameter-table' } }))}>参数总表…</button>
    <button role="menuitem" disabled={!model} onClick={() => run(() => controller.patch({ modal: { kind: 'resource', resourceType: 'firmware', action: 'open', path: '', candidates: [] } }))}>固件库…</button>
    <button role="menuitem" disabled={!model} onClick={() => run(onOpenInterface)}>接口与封装…</button>
  </div></details></div>;
}
