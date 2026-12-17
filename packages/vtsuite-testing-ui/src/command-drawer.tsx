import React, { useMemo, useState } from 'react';
import { commandDragProps, type CommandDrag } from '../../vtsuite-library-ui/src/command-drag.js';
import { commandGroups, commandKey } from './command-shelf.js';
import type { EditorResources, ResourceChoice } from './step-editor.js';

// A detached testing panel has no local telecommand controller. Keep file discovery
// separate from the selected protocol, so opening a shelf never parses every file.
export function drawerProtocols(resources: Pick<EditorResources, 'protocols' | 'loadedProtocols'>) {
  const rows = new Map(resources.protocols.map(row => [row.id, row]));
  for (const row of resources.loadedProtocols ?? []) if (!rows.has(row.id)) rows.set(row.id, row);
  return [...rows.values()];
}

export function drawerProtocol(files: ResourceChoice[], current: ResourceChoice[] | undefined,
    choice: string, visible: boolean) {
  return files.find(file => file.id === choice) ?? current?.[0] ?? (visible ? files[0] : undefined);
}

const batch = 80;

export function CommandDrawer({ modelId, resources, protocol, selectProtocol, busy, close, insert }: {
  modelId: string; resources: EditorResources; protocol?: ResourceChoice;
  selectProtocol(id: string): void; busy: boolean; close(): void; insert(item: CommandDrag): void;
}) {
  const [bins, setBins] = useState(!resources.protocols.length && !!resources.bins.length);
  const [groupBy, setGroupBy] = useState<'folder' | 'category'>('category');
  const [group, setGroup] = useState('');
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(batch);
  const choose = (value = '') => { setGroup(value); setLimit(batch); };
  const switchTo = (bin: boolean) => {
    setBins(bin); setSearch(''); choose(); setGroupBy(bin ? 'folder' : 'category');
  };
  const rows = bins ? resources.bins : resources.catalog?.rows;
  const { found, groups } = useMemo(() => commandGroups(rows ?? [], groupBy, search, group),
    [rows, groupBy, search, group]);
  const loading = resources.loadingFiles || (!bins && resources.catalog?.loading);
  const error = resources.fileError || (!bins && resources.catalog?.error);
  return <aside className="vt-command-drawer" aria-label="协议与指令待选区"
    onKeyDown={event => {
      if (event.key !== 'Escape' || (event.target instanceof HTMLInputElement && event.target.value)) return;
      event.stopPropagation(); close();
    }}>
    <header>
      <button aria-pressed={!bins} onClick={() => switchTo(false)}>协议指令</button>
      <button aria-pressed={bins} onClick={() => switchTo(true)}>BIN 指令</button>
      <span>{found.length} 条</span>
      <button aria-label="收起指令库" title="收起指令库" onClick={close}>×</button>
    </header>
    <div className="vt-command-filters">
      {!bins && <select className="vt-command-file" aria-label="遥控协议文件" disabled={busy || !resources.protocols.length}
        title={protocol?.label} value={protocol?.id ?? ''} onChange={event => {
          choose(); setSearch(''); selectProtocol(event.target.value);
        }}>
        {!resources.protocols.length && <option value="">{resources.loadingFiles ? '正在读取…' : '暂无遥控协议'}</option>}
        {resources.protocols.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
      </select>}
      <div>
        {bins && <select aria-label="分组方式" value={groupBy} onChange={event => {
          setGroupBy(event.target.value === 'folder' ? 'folder' : 'category'); choose();
        }}><option value="folder">按目录</option><option value="category">按分类</option></select>}
        <select aria-label={groupBy === 'folder' ? '指令目录' : '指令分类'} value={group} title={group}
          onChange={event => choose(event.target.value)}>
          <option value="">{groupBy === 'folder' ? '全部目录' : '全部分类'}</option>
          {groups.map(([name, count]) => <option key={name} value={name}>{name} ({count})</option>)}
        </select>
      </div>
      <div>
        <input type="search" aria-label="搜索指令" placeholder="搜索编号、名称或分类" value={search}
          onChange={event => { setSearch(event.target.value); choose(); }}/>
        {resources.refreshFiles && <button disabled={busy || loading} onClick={() => { choose(); resources.refreshFiles?.(); }}>刷新</button>}
      </div>
    </div>
    {error && <p role="alert" className="vt-test-inline-alert">{error}</p>}
    <div className="vt-command-drawer-list" key={JSON.stringify([bins, protocol?.id, groupBy, group, search])}>
      {found.slice(0, limit).map(({ row, group }) => {
        const item: CommandDrag = bins ? { kind: 'bin', modelId, resourceId: row.id, name: row.label }
          : { kind: 'command', modelId, resourceId: row.protocolResourceId!, name: row.label, commandId: row.id };
        return <button key={bins ? row.id : commandKey(item.resourceId, row.id)}
          disabled={busy || loading} {...commandDragProps(busy || loading ? undefined : item)}
          title={[row.label, row.path || group].join('\n')} onClick={() => insert(item)}>
          <span>{row.label}</span><b>插入</b>
        </button>;
      })}
      {found.length > limit && <button onClick={() => setLimit(limit + batch)}>加载更多</button>}
      {!found.length && !error && <p>{loading ? '正在读取…' : search || group ? '未找到匹配项'
        : bins ? '没有已登记的 BIN 文件' : protocol ? '该协议没有可用指令' : '当前型号未登记遥控协议'}</p>}
    </div>
  </aside>;
}
