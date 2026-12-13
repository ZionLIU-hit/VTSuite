import React, { useEffect, useState } from 'react';
import { commandDragProps, type CommandDrag } from '../../vtsuite-library-ui/src/command-drag.js';
import { loadCommandFiles, loadCommands, type CommandRead } from './command-options.js';
import type { EditorResources, ResourceChoice } from './step-editor.js';
import { makeStep, type Payload, type Step } from './model.js';

type CommandChoice = ResourceChoice & { targetType?: string };
type Files = Awaited<ReturnType<typeof loadCommandFiles>>;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export function useCommandFiles(read: CommandRead, active: boolean, revision: string | number) {
  const [version, setVersion] = useState(0);
  const [result, setResult] = useState<{ read: CommandRead; files?: Files; error?: string }>();
  useEffect(() => {
    if (!active) return;
    const request = new AbortController();
    setResult({ read });
    loadCommandFiles(read, request.signal).then(files => {
      if (!request.signal.aborted) setResult({ read, files });
    }, error => {
      if (!request.signal.aborted) setResult({ read, error: message(error) });
    });
    return () => request.abort();
  }, [active, revision, read, version]);
  return { files: result?.read === read ? result.files : undefined,
    fileError: result?.read === read ? result.error : undefined, refreshFiles: () => setVersion(v => v + 1) };
}

export type CatalogCommand = CommandChoice & { protocolResourceId: string };
export type CommandCatalog = { rows: CatalogCommand[]; loading?: boolean; error?: string };
export function commandKey(protocol: string, command: string) {
  return JSON.stringify([protocol, command]);
}

// One set of summaries is shared by the shelf and every branch of the current editor.
// A command ID is only unique within its protocol. Never bind an ambiguous ID by name.
export function catalogRows(groups: { protocol: ResourceChoice; commands: CommandChoice[] }[]): CatalogCommand[] {
  const seen = new Set<string>(), duplicate = new Set<string>();
  for (const group of groups) for (const row of group.commands) {
    if (seen.has(row.id)) duplicate.add(row.id);
    seen.add(row.id);
  }
  return groups.flatMap(({ protocol, commands }) => commands.map(row => ({
    ...row, protocolResourceId: protocol.id,
    label: duplicate.has(row.id) ? row.label + ' · ' + protocol.label.replace(/\.json$/i, '') : row.label,
  })));
}

export function useCommandCatalog(resources: EditorResources, active: boolean): CommandCatalog {
  const { readCommand: read, fileRevision } = resources;
  const protocols = resources.loadedProtocols ?? resources.protocols;
  const key = JSON.stringify(protocols.map(row => [row.id, row.label]));
  const [state, setState] = useState<{ read: CommandRead; key: string; catalog: CommandCatalog }>();
  useEffect(() => {
    if (!active || !read || !protocols.length) return;
    const request = new AbortController();
    setState(undefined);
    void Promise.allSettled(protocols.map(protocol => loadCommands(read, protocol.id, request.signal))).then(results => {
      if (request.signal.aborted) return;
      const groups = results.flatMap((result, index) => result.status === 'fulfilled'
        ? [{ protocol: protocols[index], commands: result.value }] : []);
      const failed = results.find(result => result.status === 'rejected');
      setState({ read, key, catalog: { rows: catalogRows(groups), error: failed && message(failed.reason) } });
    });
    return () => request.abort();
  }, [active, read, key, fileRevision]);
  return state && state.read === read && state.key === key ? state.catalog
    : { rows: [], loading: resources.loadingFiles || !!(active && read && protocols.length) };
}

// Only take the reference from the drag. Resolve names and targets from this model.
export function commandStep(item: CommandDrag, files: Pick<EditorResources, 'protocols' | 'bins'>,
    commands: CommandChoice[]): Step {
  const file = (item.kind === 'bin' ? files.bins : files.protocols).find(option => option.id === item.resourceId);
  if (!file) throw new Error('当前型号中找不到该文件，请刷新遥控资源。');
  const command = item.kind === 'command' ? commands.find(row => row.id === item.commandId) : undefined;
  if (item.kind === 'command' && !command) throw new Error('该协议中找不到所拖入的指令，请重新选择。');
  const payload: Payload = { dispatch_mode: 'FIXED', target_type: command?.targetType || 'standard' };
  if (item.kind === 'bin') {
    payload.command_source = 'bin';
    payload.bin_resource_id = file.id;
  } else {
    payload.command_source = 'protocol_command';
    payload.protocol_resource_id = file.id;
    payload.parameters = {};
    if (command) payload.command_id = command.id;
  }
  return { ...makeStep('COMMAND'), step_name: command?.label || file.label, payload };
}

export function CommandShelf({ resources, modelId, insert, busy, close }: {
  resources: EditorResources; modelId: string; insert(item: CommandDrag): void; busy: boolean; close(): void;
}) {
  const [bin, showBins] = useState(false);
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(80);
  const catalog = resources.catalog;
  const rows: (ResourceChoice & { protocolResourceId?: string })[] = bin ? resources.bins : catalog?.rows ?? [];
  const query = search.trim().toLocaleLowerCase();
  const filtered = query ? rows.filter(row => row.label.toLocaleLowerCase().includes(query)) : rows;
  const error = resources.fileError || (!bin && catalog?.error);
  return <aside className="vt-test-shelf" aria-label="遥控资源">
    <header>
      <div role="group" aria-label="指令类型">
        <button aria-pressed={!bin} onClick={() => { showBins(false); setSearch(''); setLimit(80); }}>协议指令</button>
        <button aria-pressed={bin} onClick={() => { showBins(true); setSearch(''); setLimit(80); }}>BIN 指令</button>
      </div>
      <button className="vt-test-icon" onClick={close} aria-label="收起指令面板">×</button>
    </header>
    <div className="vt-test-actions">
      <input type="search" value={search} aria-label="搜索指令" placeholder={bin ? '搜索文件名' : '搜索名称或代号'}
        onChange={e => { setSearch(e.target.value); setLimit(80); }}/>
      <button className="vt-test-icon" aria-label="刷新指令列表" title="刷新指令列表" onClick={resources.refreshFiles}>↻</button>
    </div>
    {error && <p role="alert" className="vt-test-inline-alert">{error}</p>}
    <div className="vt-test-shelf-items">
      {filtered.slice(0, limit).map(row => {
        const item: CommandDrag = bin ? { modelId, kind: 'bin', resourceId: row.id, name: row.label }
          : { modelId, kind: 'command', resourceId: row.protocolResourceId!, name: row.label, commandId: row.id };
        return <button key={commandKey(item.resourceId, row.id)} disabled={busy} {...commandDragProps(item)} onClick={() => insert(item)}
          title={row.label + '，点击插入当前步之后，或拖至步骤列表'}>{row.label}</button>;
      })}
      {filtered.length > limit && <button onClick={() => setLimit(limit + 80)}>加载更多</button>}
      {!error && !filtered.length && <small>{resources.loadingFiles || (!bin && catalog?.loading) ? '正在读取…'
        : query ? '未找到匹配项' : bin ? '没有可用的 BIN 文件' : '请在遥控中加载指令协议'}</small>}
    </div>
  </aside>;
}
