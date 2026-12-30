import { useSearchHighlight, ClearSearch } from '../../vtsuite-library-ui/src/search-highlight.js';
import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';
import React, { useEffect, useMemo, useState } from 'react';
import { commandDragProps, type CommandDrag } from '../../vtsuite-library-ui/src/command-drag.js';
import { displayBinName } from '../../vtsuite-telecommand-ui/src/bin-identity.js';
import { commandStepName, initialCommandRoute, loadBinFiles, loadProtocolFiles, loadCommands, type CommandOption, type CommandRead } from './command-options.js';
import { choices, commandFolder, commandKey, type PickerItem } from './command-choices.js';
import { CommandCombo } from './command-combo.js';
import { Dialog } from './components.js';
import { emptySpecial } from './special-commands.js';
import type { EditorResources, ResourceChoice } from './step-editor.js';
import { makeStep, type Payload, type Step } from './model.js';

type CommandChoice = CommandOption;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const emptyFiles: CommandOption[] = [];

// Ignore old pages immediately, including the render before effect cleanup.
// A protocol change must never re-read thousands of BIN rows or vice versa.
function useFileList(read: CommandRead, active: boolean, revision: string, load: typeof loadBinFiles) {
  const [result, setResult] = useState<{ read: CommandRead; revision: string; rows?: CommandOption[]; error?: string }>();
  useEffect(() => {
    if (!active) return;
    const request = new AbortController();
    load(read, request.signal).then(rows => {
      if (!request.signal.aborted) setResult({ read, revision, rows });
    }, error => {
      if (!request.signal.aborted) setResult({ read, revision, error: message(error) });
    });
    return () => request.abort();
  }, [active, revision, load, read]);
  return result?.read === read && result.revision === revision ? result : undefined;
}

export function useCommandFiles(read: CommandRead, active: boolean, directory: number, workset: string | number) {
  const [version, setVersion] = useState(0);
  const protocols = useFileList(read, active, directory + '/' + version, loadProtocolFiles);
  const bins = useFileList(read, active, workset + '/' + version, loadBinFiles);
  return { protocols: protocols?.rows ?? emptyFiles, bins: bins?.rows ?? emptyFiles,
    loadingProtocols: active && !protocols, loadingBins: active && !bins,
    protocolError: protocols?.error, binError: bins?.error, version,
    refreshFiles: () => setVersion(v => v + 1) };
}

export type CatalogCommand = CommandChoice & { protocolResourceId: string };
export type CommandCatalog = { rows: CatalogCommand[]; loading?: boolean; error?: string };
export { commandKey };

// One set of summaries is shared by the picker and every branch of the current editor.
// A command ID is only unique within its protocol. Never bind an ambiguous ID by name.
export function catalogRows(groups: { protocol: ResourceChoice; commands: CommandChoice[] }[]): CatalogCommand[] {
  const seen = new Set<string>(), duplicate = new Set<string>();
  for (const group of groups) for (const row of group.commands) {
    if (seen.has(row.id)) duplicate.add(row.id);
    seen.add(row.id);
  }
  return groups.flatMap(({ protocol, commands }) => commands.map(row => ({
    ...row, protocolResourceId: protocol.id,
    ...(duplicate.has(row.id) ? { originalLabel: row.label,
      label: row.label + ' · ' + protocol.label.replace(/\.json$/i, '') } : {}),
  })));
}

const catalogCache = new WeakMap<CommandRead, Map<string, CommandCatalog>>();

export function useCommandCatalog(resources: EditorResources, active: boolean): CommandCatalog {
  const { readCommand: read, protocolRevision: fileRevision } = resources;
  const protocols = resources.loadedProtocols ?? resources.protocols;
  const key = JSON.stringify([fileRevision, protocols.map(row => row.id)]);
  const cached = read ? catalogCache.get(read)?.get(key) : undefined;
  const [state, setState] = useState<{ read: CommandRead; key: string; catalog: CommandCatalog } | undefined>(() =>
    cached && read ? { read, key, catalog: cached } : undefined);
  useEffect(() => {
    if (!active || !read || !protocols.length) return;
    const hit = catalogCache.get(read)?.get(key);
    if (hit) {
      setState(prev => prev && prev.read === read && prev.key === key ? prev : { read, key, catalog: hit });
      return;
    }
    const request = new AbortController();
    setState(undefined);
    void Promise.allSettled(protocols.map(protocol => loadCommands(read, protocol.id, request.signal))).then(results => {
      if (request.signal.aborted) return;
      const groups = results.flatMap((result, index) => result.status === 'fulfilled'
        ? [{ protocol: protocols[index], commands: result.value }] : []);
      const failed = results.find(result => result.status === 'rejected');
      const catalog: CommandCatalog = { rows: catalogRows(groups), error: failed && message(failed.reason) };
      if (!failed) {
        let map = catalogCache.get(read);
        if (!map) { map = new Map(); catalogCache.set(read, map); }
        if (map.size >= 8) map.delete(map.keys().next().value!);
        map.set(key, catalog);
      }
      setState({ read, key, catalog });
    });
    return () => request.abort();
  }, [active, read, key, fileRevision]);
  if (cached) return cached;
  return state && state.read === read && state.key === key ? state.catalog
    : { rows: [], loading: !!(active && read && protocols.length) || (!protocols.length && resources.loadingFiles) };
}

// Only take the reference from the drag. Resolve names and targets from this model.
export function commandStep(item: CommandDrag, files: Pick<EditorResources, 'protocols' | 'bins' | 'interfaces' | 'routeRules'>,
    commands: CommandChoice[]): Step {
  const file = (item.kind === 'bin' ? files.bins : files.protocols).find(option => option.id === item.resourceId);
  if (!file) throw new Error('当前型号中找不到该文件，请刷新遥控资源。');
  const command = item.kind === 'command' ? commands.find(row => row.id === item.commandId) : undefined;
  if (item.kind === 'command' && !command) throw new Error('该协议中找不到所拖入的指令，请重新选择。');
  return stepForResource(file, command, item.kind === 'bin', files.interfaces, files.routeRules);
}

function stepForResource(file: CommandOption, command: CommandOption | undefined, bin: boolean,
    interfaces?: EditorResources['interfaces'], rules?: EditorResources['routeRules']): Step {
  const payload: Payload = { dispatch_mode: 'FIXED', ...initialCommandRoute(command ?? file, interfaces, rules, bin ? 'bin' : 'protocol') };
  if (bin) {
    payload.command_source = 'bin';
    payload.bin_resource_id = file.id;
  } else {
    payload.command_source = command?.memoryWrite ? 'memory_write' : 'protocol_command';
    payload.protocol_resource_id = file.id;
    if (command?.memoryWrite) payload.memory_writes=[];
    else payload.parameters = {};
    if (command) payload.command_id = command.id;
    if (command?.specialKind) payload.special_command = emptySpecial(command.specialKind);
  }
  return { ...makeStep('COMMAND'), step_name: command || bin ? commandStepName(command ?? file, bin) : file.label, payload };
}

// Resolve the complete selection before updating the draft. List summaries already
// carry default routes, so a batch needs no per-file reads or parameter requests.
export function stepsFromChoices(items: PickerItem[], protocols: ResourceChoice[],
    interfaces?: EditorResources['interfaces'], rules?: EditorResources['routeRules']) {
  const files = new Map(protocols.map(file => [file.id, file]));
  return items.map(item => {
    if (item.kind === 'bin') return stepForResource(item.row, undefined, true, interfaces, rules);
    const file = files.get(item.protocolResourceId ?? '');
    if (!file) throw new Error('协议已变化，请刷新后重新选择。');
    return stepForResource(file, item.row, false, interfaces, rules);
  });
}

type BrowserRow = CommandOption & { protocolResourceId?: string };
type GroupBy = 'category' | 'folder';

export function commandGroups(rows: BrowserRow[], by: GroupBy, search: string, selected: string) {
  const matches = createSearchMatcher(search);
  const groups = new Map<string, number>();
  const found = [];
  let total = 0;
  for (const row of rows) {
    const path = row.path?.replaceAll('\\', '/') || '';
    const folder = commandFolder(row, path);
    const category = row.category?.trim() || '未分类';
    if (!matches([row.id, row.label, folder, path, category])) continue;
    const group = by === 'category' ? category : folder || '未分目录';
    groups.set(group, (groups.get(group) || 0) + 1);
    total++;
    if (!selected || group === selected) found.push({ row, group });
  }
  return { found, total, groups: [...groups].sort(([a], [b]) => a.localeCompare(b, 'zh-CN', { numeric: true })) };
}

// Insertion is non-modal so rows can also be dragged onto the step list.
// A field picker can only change the current command.
export function CommandBrowser({ resources, modelId = '', insert, busy, close, mode, rows, value }: {
  resources: EditorResources; modelId?: string; insert(item: CommandDrag): void; busy?: boolean; close(): void;
  mode?: 'bin' | 'command'; rows?: CatalogCommand[]; value?: string;
}) {
  const [bin, showBins] = useState(mode === 'bin');
  const [by, groupBy] = useState<GroupBy>(bin ? 'folder' : 'category');
  const [group, selectGroup] = useState('');
  const [search, setSearch] = useState('');
  const highlight = useSearchHighlight(search);
  const [limit, setLimit] = useState(80);
  const choose = (group: string) => { selectGroup(group); setLimit(80); };
  const switchTo = (bin: boolean) => { showBins(bin); groupBy(bin ? 'folder' : 'category'); choose(''); setSearch(''); };
  const catalog = resources.catalog;
  const items = bin ? resources.bins : rows ?? catalog?.rows;
  const { groups, found, total } = useMemo(() => commandGroups(items || [], by, search, group), [items, by, search, group]);
  const error = bin ? resources.binError : resources.fileError || catalog?.error;
  const loading = bin ? resources.loadingBins : catalog?.loading;
  return <Dialog className="vt-command-browser" title={mode ? (bin ? '选择 BIN 指令' : '选择指令协议') : '插入指令'}
    nonModal={!mode} close={close} actions={<><span>{found.length} 条</span><button onClick={close}>取消</button></>}>
    <div className="vt-test-actions">
      {!mode && <>
        <button aria-pressed={!bin} onClick={() => switchTo(false)}>指令协议</button>
        <button aria-pressed={bin} onClick={() => switchTo(true)}>BIN 文件</button>
      </>}
      {bin && <select value={by} aria-label="分组方式" onChange={event => { groupBy(event.target.value as GroupBy); choose(''); }}>
        <option value="folder">按目录</option><option value="category">按分类</option>
      </select>}
      <input type="search" value={search} aria-label="搜索指令" placeholder="搜索编号、名称或分类"
        onChange={e => { setSearch(e.target.value); choose(''); }}/>
      <ClearSearch value={search} onClear={() => { setSearch(''); choose(''); }}/>
      {resources.refreshFiles && <button disabled={loading} onClick={() => { choose(''); resources.refreshFiles?.(bin); }}>刷新</button>}
    </div>
    {error && <p role="alert" className="vt-test-inline-alert">{error}</p>}
    <div className="vt-command-groups">
      <nav aria-label={by === 'folder' ? '指令目录' : '指令分类'}>
        <button aria-pressed={!group} onClick={() => choose('')}>全部<small>{total}</small></button>
        {groups.map(([name, count]) => <button key={name} title={name} aria-pressed={group === name} onClick={() => choose(name)}>
          <span>{highlight(name)}</span><small>{count}</small>
        </button>)}
      </nav>
      <div key={JSON.stringify([bin, by, search, group])} className="vt-command-results">
        {found.slice(0, limit).map(({ row, group }) => {
          const item: CommandDrag = bin ? { modelId, kind: 'bin', resourceId: row.id, name: row.label }
            : { modelId, kind: 'command', resourceId: row.protocolResourceId!, name: row.label, commandId: row.id };
          const key = bin ? row.id : commandKey(item.resourceId, row.id);
          const detail = by === 'folder' && row.category && !row.displayFolder ? row.category : group;
          return <button key={key} disabled={busy} aria-current={value === key || undefined}
            {...commandDragProps(!mode && !busy ? item : undefined)} onClick={() => insert(item)} title={row.label}>
            <span>{highlight(row.label)}</span><small>{highlight(detail)}</small><b>{mode ? '选择' : '插入'}</b>
          </button>;
        })}
        {found.length > limit && <button onClick={() => setLimit(limit + 80)}>加载更多</button>}
        {!error && !found.length && <p>{loading ? '正在读取…' : search || group || catalog?.rows.length && !bin
          ? '未找到匹配项' : bin ? '没有已登记的 BIN 文件' : '请在遥控中加载协议'}</p>}
      </div>
    </div>
  </Dialog>;
}

export function CommandPicker({ label, compactLabel, protocolLabel, resources, rows, bin, value, fallback, reference, onChange, onBrowse }: {
  label: string; compactLabel?:string; protocolLabel?:string; resources: EditorResources; rows?: CatalogCommand[]; bin?: boolean; value: string;
  fallback?: string; reference?: string; onChange(item: PickerItem): void; onBrowse(): void;
}) {
  const items = choices(bin ? resources.bins : rows ?? []);
  const current = useMemo(() => value ? items.find(item => (bin ? item.row.id : item.key) === value) : undefined,
    [items, value, bin]);
  const full = current?.row.label || fallback || (value ? '已引用的文件' : '请选择');
  const short = bin ? displayBinName(full) : current?.row.originalLabel || current?.row.label || compactLabel || full;
  const selected = short.replace(/\bSW_([0-9a-f]{16,64})\b/gi, (_, hash: string) => 'SW_' + hash.slice(0, 4) + '…' + hash.slice(-4));
  const title = [full, reference && !full.includes(reference) && reference,
    protocolLabel && !full.includes(protocolLabel) && protocolLabel].filter(Boolean).join(' · ');
  return <div className="vt-test-field vt-command-picker">
    <span>{label}</span>
    <CommandCombo label={label} selected={value ? selected : ''} title={title} items={items}
      loading={bin ? resources.loadingBins : resources.catalog?.loading} onSelect={onChange}/>
    <button type="button" aria-haspopup="dialog" aria-label={'浏览' + label + '，' + (bin ? selected : full)}
      onClick={onBrowse}>浏览…</button>
  </div>;
}
