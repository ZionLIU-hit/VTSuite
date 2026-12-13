import React, { useEffect, useMemo, useState } from 'react';
import { commandDragProps, type CommandDrag } from '../../vtsuite-library-ui/src/command-drag.js';
import { loadCommandFiles, loadCommands, type CommandRead } from './command-options.js';
import { telemetryCatalog, telemetryDragType } from './resource-focus.js';
import type { EditorResources, ResourceChoice, TelemetryPicker } from './step-editor.js';
import { makeStep, type Json, type Payload, type Step } from './model.js';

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

export function CommandShelf({ resources, modelId, insert, busy, close, telemetry, chooseLibrary, definitions, ready, insertTelemetry, browse }: {
  telemetry: boolean; chooseLibrary(kind: 'command' | 'telemetry'): void; definitions: Json[]; ready: boolean;
  insertTelemetry(picks: Json[]): void; browse?: TelemetryPicker;
  resources: EditorResources; modelId: string; insert(item: CommandDrag): void; busy: boolean; close(): void;
}) {
  const [bin, showBins] = useState(false);
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(80);
  const [tmSearch, searchTm] = useState('');
  const [tmLimit, setTmLimit] = useState(80);
  const telemetryRows = useMemo(() => telemetry ? telemetryCatalog(definitions) : [], [definitions, telemetry]);
  const tmQuery = tmSearch.trim().toLocaleLowerCase();
  const found = useMemo(() => tmQuery ? telemetryRows.filter(row => row.search.includes(tmQuery)) : telemetryRows, [telemetryRows, tmQuery]);
  const catalog = resources.catalog;
  const rows: (ResourceChoice & { protocolResourceId?: string })[] = bin ? resources.bins : catalog?.rows ?? [];
  const query = search.trim().toLocaleLowerCase();
  const filtered = !telemetry && query ? rows.filter(row => row.label.toLocaleLowerCase().includes(query)) : rows;
  const error = resources.fileError || (!bin && catalog?.error);
  const commands = (binOnly: boolean) => {
    chooseLibrary('command');
    if (bin !== binOnly) { showBins(binOnly); setSearch(''); setLimit(80); }
  };
  return <aside className="vt-test-shelf" aria-label={telemetry ? '遥测库' : '指令库'}>
    <header>
      <div role="group" aria-label="资源类型">
        <button aria-pressed={!telemetry && !bin} onClick={() => commands(false)}>协议指令</button>
        <button aria-pressed={!telemetry && bin} onClick={() => commands(true)}>BIN</button>
        <button aria-pressed={telemetry} onClick={() => chooseLibrary('telemetry')}>遥测</button>
      </div>
      <button className="vt-test-icon" onClick={close} aria-label="收起资源库">×</button>
    </header>
    {telemetry ? <>
      <div className="vt-test-actions">
        <input type="search" aria-label="搜索遥测" value={tmSearch} placeholder="名称、标识或分包"
          onChange={event => { searchTm(event.target.value); setTmLimit(80); }}/>
        {browse && <button disabled={busy || !ready} onClick={() => browse(insertTelemetry)}>多选</button>}
      </div>
      <div className="vt-test-shelf-items vt-test-tm-items">
        {!telemetryRows.length ? <small>请先在遥测中加载协议</small>
          : !found.length ? <small>未找到匹配的遥测</small>
          : !ready && <small>选择判据区，或将遥测拖入条件列表</small>}
        {found.slice(0, tmLimit).map(({ id, key, name, detail, definition }) =>
          <button key={key} disabled={busy} aria-disabled={!ready || busy} draggable={!busy}
            title={[id, name, detail].filter(Boolean).join(' · ')}
            onDragStart={event => {
              event.dataTransfer.setData(telemetryDragType, JSON.stringify({ modelId, key }));
              event.dataTransfer.effectAllowed = 'copy';
            }}
            onClick={() => { if (ready) insertTelemetry([definition]); }}>
            <span>{id}</span>{name && <span>{name}</span>}{detail && <small>{detail}</small>}
          </button>)}
        {found.length > tmLimit && <button onClick={() => setTmLimit(tmLimit + 80)}>加载更多</button>}
      </div>
    </> : <>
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
    </>}
  </aside>;
}
