import React, { useEffect, useRef, useState } from 'react';

const shapes = {
  more: <path d="m5 8 5 5 5-5" strokeWidth="2"/>,
  zoom: <><path d="M3 3h4m3 0h3m0 3v4M3 6v6h5"/><circle cx="13" cy="13" r="3.2"/><path d="m15.4 15.4 3.6 3.6"/></>,
  fit: <path d="M3 8V3h5m4 0h5v5m0 4v5h-5m-4 0H3v-5"/>,
  linkedZoom: <><rect x="2" y="2" width="16" height="6" rx="1"/><rect x="2" y="12" width="16" height="6" rx="1"/><path d="M7 5v10m6-10v10"/></>,
  settings: <><path d="m8.3 2-.6 2-2 .9-1.9-.6-1.5 2.6 1.4 1.5v2.5l-1.4 1.6 1.5 2.6 2-.5 1.9 1.1.6 1.8h3.1l.6-1.9 2-1.1 1.9.6 1.5-2.6-1.4-1.6V8.4l1.4-1.5-1.5-2.6-2 .6-2-.9-.5-2z"/><circle cx="9.9" cy="9.8" r="2.5"/></>,
  template: <><path d="M5 2h8l3 3v13H5zM8 7h5M8 10h5M8 13h4"/></>,
  link: <><path d="m8.5 11.5 3-3M8 14.5l-1 1a3 3 0 0 1-4.2-4.2l4-4a3 3 0 0 1 4.2 0m1-1.8 1-1a3 3 0 0 1 4.2 4.2l-4 4a3 3 0 0 1-4.2 0"/></>,
  replay: <path d="m5 2 12 8-12 8z" fill="currentColor"/>,
  change: <><path d="M2 15h5V6h11M7 3v2"/><circle cx="7" cy="6" r="1.2"/></>,
  table: <><rect x="2.4" y="3" width="15.2" height="14" rx="1"/><path d="M3 8h14M3 12h14M8 4v12"/></>,
  export: <path d="M10 2v11m-4-7 4-4 4 4M3 12v5h14v-5"/>,
  report: <><path d="M4 2h8l3 3v6M4 2v16h6M7 7h5M7 10h4"/><circle cx="14.5" cy="14.5" r="3.5"/><path d="M14.5 12.8v3.4m-1.7-1.7h3.4"/></>,
  copy: <><rect x="2" y="3" width="12" height="10" rx="1"/><rect x="7" y="7" width="11" height="10" rx="1"/><path d="m9 14 2.5-2.5 2.2 2 1.3-1.5"/></>,
};
type IconName = keyof typeof shapes;
function Glyph({name}:{name:IconName}){
  return <svg aria-hidden="true" viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">{shapes[name]}</svg>;
}

/** Close a `<details>` dropdown reliably on outside pointerdown, Escape, or window blur. */
export function useDismissibleDetails(ref: React.RefObject<HTMLDetailsElement | null>) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const el = ref.current;
      if (el && !(event.target instanceof Node && el.contains(event.target))) el.open = false;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const el = ref.current;
      if (event.key === 'Escape' && el?.open) {
        event.preventDefault();
        el.open = false;
        el.querySelector('summary')?.focus();
      }
    };
    const onBlur = () => {
      if (ref.current) ref.current.open = false;
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [open, ref]);
  return {
    onToggle: (event: React.SyntheticEvent<HTMLDetailsElement>) => setOpen(event.currentTarget.open),
    onBlur: (event: React.FocusEvent<HTMLDetailsElement>) => {
      // Native scrollbar clicks have no focus target. Outside clicks are handled by onPointerDown.
      if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) event.currentTarget.open = false;
    },
    onKeyDown: (event: React.KeyboardEvent<HTMLDetailsElement>) => {
      if (event.key === 'Escape' && event.currentTarget.open) {
        event.preventDefault();
        event.currentTarget.open = false;
        event.currentTarget.querySelector('summary')?.focus();
      }
    },
  };
}

type ToolAction = { icon: IconName; label: string; onClick(): void; pressed?: boolean; disabled?: boolean };
export function FigureTool({icon,label,onClick,pressed,disabled}: ToolAction){
  return <button className={`vh-figure-tool ${icon === 'settings' || icon === 'copy' ? 'vtm-emphasis-action' : 'vtm-toggle-action'}`} type="button" aria-label={label} title={icon === 'copy' ? '复制整个图窗（Ctrl+C）' : label}
    aria-keyshortcuts={icon === 'copy' ? 'Control+C Meta+C' : undefined} aria-pressed={pressed} disabled={disabled} onClick={onClick}><Glyph name={icon}/></button>;
}
export function FigureSplitTool({ secondary, ...primary }: ToolAction & { secondary: ToolAction }) {
  const checked = secondary.pressed;
  const label = primary.label + '选项';
  return <div className="vh-figure-split" role="group" aria-label={primary.label + '工具'}>
    <FigureTool {...primary}/>
    {secondary.disabled ? <FigureTool icon="more" label={label} disabled onClick={secondary.onClick}/> :
      <FigureMenu icon="more" label={label}>
        <button type="button" role={checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
          aria-checked={checked} onClick={secondary.onClick}>
          <Glyph name={secondary.icon}/>{secondary.label}
          {checked && <span aria-hidden="true">✓</span>}
        </button>
      </FigureMenu>}
  </div>;
}
export function FigureMenu({icon,label,children}:{icon:IconName;label:string;children:React.ReactNode}){
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const dismissProps = useDismissibleDetails(detailsRef);
  return <details ref={detailsRef} className="vh-figure-menu" {...dismissProps}>
    <summary className="vh-figure-tool" title={label} aria-label={label} aria-haspopup="menu"
      onKeyDown={event => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        event.preventDefault();
        const menu = detailsRef.current!;
        menu.open = true;
        const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
        items.at(event.key === 'ArrowDown' ? 0 : -1)?.focus();
      }}><Glyph name={icon}/></summary>
    <div role="menu" aria-label={label} onClick={event=>{
      const target = (event.target as HTMLElement).closest('button');
      if (target && !target.disabled && detailsRef.current) {
        const menu = detailsRef.current;
        const restoreFocus = menu.contains(menu.ownerDocument.activeElement);
        menu.open = false;
        if (restoreFocus) menu.querySelector('summary')?.focus();
      }
    }}>{children}</div>
  </details>;
}
