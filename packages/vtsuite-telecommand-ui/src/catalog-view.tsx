import { ClearSearch } from '../../vtsuite-library-ui/src/search-highlight.js';
import React from 'react';
import { CatalogHead } from './catalog-head.js';
import type { CatalogBranch } from './catalog-folders.js';

export const FolderIcon = <svg aria-hidden="true" viewBox="0 0 16 16" width="13" height="13" fill="currentColor"><path d="M1.75 2.5A1.25 1.25 0 0 0 .5 3.75v8.5c0 .69.56 1.25 1.25 1.25h12.5c.69 0 1.25-.56 1.25-1.25V5.5c0-.69-.56-1.25-1.25-1.25H7.62L6.37 2.86A1.25 1.25 0 0 0 5.45 2.5H1.75Z"/></svg>;

export function CatalogFolders({ folders, selected, isCollapsed, onToggle, onSelect, onMenu }: {
  onMenu?(event: React.MouseEvent, node: CatalogBranch): void;
  folders: Map<string, CatalogBranch>; selected?: string; isCollapsed(path: string): boolean;
  onToggle(path: string, collapsed: boolean): void; onSelect(path: string): void;
}) {
  const renderFolder = (node: CatalogBranch): React.ReactNode => {
    const collapsed = isCollapsed(node.path);
    return <div key={node.path} className="vtc-filter-branch">
      <div className="vtc-filter-row" data-active={selected === node.path} onContextMenu={event => onMenu?.(event, node)}>
        {node.children.size > 0 ? <button className="vtc-filter-toggle" aria-expanded={!collapsed}
          aria-label={(collapsed ? '展开' : '收起') + node.name} onClick={() => onToggle(node.path, !collapsed)}>{collapsed ? '▸' : '▾'}</button> : <i/>}
        <button title={node.path} aria-pressed={selected === node.path} onClick={() => onSelect(node.path)}>
          {FolderIcon}<span>{node.name}</span><small>{node.count}</small>
        </button>
      </div>
      {!collapsed && [...node.children.values()].map(renderFolder)}
    </div>;
  };
  return <>{[...folders.values()].map(renderFolder)}</>;
}

// Only the owner renders row actions. A picker never receives a send controller.
export function CatalogTable({ mode, folder, query, onQuery, toolbar, list, pending, onResizeStart,
  selection, children, notices, status, previous, next, actions }: {
  mode: 'send' | 'picker'; folder?: string; query: string; onQuery(value: string): void;
  toolbar?: React.ReactNode; list: React.Ref<HTMLDivElement>; pending?: boolean; onResizeStart?(): void;
  selection: React.ReactNode; children: React.ReactNode; notices?: React.ReactNode; status: React.ReactNode;
  previous?: () => void; next?: () => void; actions?: React.ReactNode;
}) {
  const picker = mode === 'picker';
  return <section className="vtc-catalog" aria-label={picker ? '指令选择' : '指令工作集'}>
    <header>
      <strong title={picker ? folder : [folder, '双击发送本行'].filter(Boolean).join(' · ')}>{folder?.split('/').at(-1) || '指令列表'}</strong>
      <input type="search" value={query} placeholder={picker ? '搜索编号、名称、文件、分类或目录' : '搜索编号、名称或标签'}
        aria-label={picker ? '搜索指令' : '搜索成品指令'} title={picker ? '多个关键词用空格分隔' : '搜索编号、名称、标签或源指令，多个关键词用空格分隔'}
        onChange={event => onQuery(event.target.value)}/>
      <ClearSearch value={query} label="清空指令搜索" onClear={() => onQuery('')}/>
      {toolbar}
    </header>
    <div className="vtc-catalog-list" ref={list} aria-busy={pending}>
      <table className="vtc-sized-table" aria-label="指令列表">
        <CatalogHead kind={picker ? 'picker' : 'bin'} onResizeStart={onResizeStart} selection={selection}/>
        <tbody>{children}</tbody>
      </table>
      {notices}
    </div>
    <footer>
      <span role="status">{status}</span>
      <button disabled={!previous} onClick={previous}>上一页</button>
      <button disabled={!next} onClick={next}>下一页</button>
      <span className="vtc-catalog-gap"/>
      {actions}
    </footer>
  </section>;
}
