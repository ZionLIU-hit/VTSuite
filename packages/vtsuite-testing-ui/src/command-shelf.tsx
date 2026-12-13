import React, { useEffect, useState } from 'react';
import { commandDragProps, type CommandDrag } from '../../vtsuite-library-ui/src/command-drag.js';
import { loadCommandFiles, loadCommands, type CommandRead } from './command-options.js';
import type { EditorResources, ResourceChoice } from './step-editor.js';
import { makeStep, type Payload, type Step } from './model.js';

type CommandChoice = ResourceChoice & { targetType?: string };
type Files = Awaited<ReturnType<typeof loadCommandFiles>>;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export function useCommandFiles(read: CommandRead, active: boolean, revision: number) {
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

export function useProtocolCommands(read: CommandRead | undefined, protocol: string, revision?: unknown) {
  const [state, setState] = useState<{ read: CommandRead; protocol: string; rows: CommandChoice[]; error?: string }>();
  useEffect(() => {
    if (!read || !protocol) return;
    const request = new AbortController();
    setState(undefined);
    loadCommands(read, protocol, request.signal).then(rows => {
      if (!request.signal.aborted) setState({ read, protocol, rows });
    }, error => {
      if (!request.signal.aborted) setState({ read, protocol, rows: [], error: message(error) });
    });
    return () => request.abort();
  }, [read, protocol, revision]);
  return state && state.read === read && state.protocol === protocol ? state : undefined;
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

export function CommandShelf({ resources, modelId, insert, busy }: {
  resources: EditorResources; modelId: string; insert(item: CommandDrag): void; busy: boolean;
}) {
  const [bin, showBins] = useState(false);
  const [protocol, setProtocol] = useState('');
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(80);
  const chosen = resources.protocols.find(item => item.id === protocol) ?? resources.protocols[0];
  const list = useProtocolCommands(resources.readCommand, !bin && chosen ? chosen.id : '', resources.fileRevision);
  const rows = bin ? resources.bins : list?.rows ?? [];
  const query = search.trim().toLocaleLowerCase();
  const filtered = query ? rows.filter(item => (item.label + (bin ? '' : ' ' + item.id)).toLocaleLowerCase().includes(query)) : rows;
  const file: CommandDrag | undefined = chosen && { modelId, kind: 'protocol', resourceId: chosen.id, name: chosen.label };
  return <section className="vt-test-shelf" aria-label="遥控资源">
    <div className="vt-test-actions">
      <button aria-pressed={!bin} onClick={() => { showBins(false); setSearch(''); }}>协议指令</button>
      <button aria-pressed={bin} onClick={() => { showBins(true); setSearch(''); }}>BIN 指令文件</button>
      {!bin && chosen && <select aria-label="选择遥控协议" value={chosen.id}
        onChange={e => { setProtocol(e.target.value); setSearch(''); setLimit(80); }}>
        {resources.protocols.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
      </select>}
      <input type="search" value={search} aria-label="搜索指令" placeholder={bin ? '搜索文件名' : '搜索指令名称或代号'}
        onChange={e => { setSearch(e.target.value); setLimit(80); }}/>
      <button onClick={resources.refreshFiles}>刷新</button>
      <small>拖到步骤列表插入，或点击加入当前步之后</small>
    </div>
    {resources.fileError && <p role="alert" className="vt-test-inline-alert">{resources.fileError}</p>}
    <div className="vt-test-shelf-items">
      {!bin && file && <button {...commandDragProps(file)} className="vt-test-protocol-chip" disabled={busy} onClick={() => insert(file)}
        title={'先加入协议，再选择指令 · ' + file.name}>协议 · {file.name}</button>}
      {filtered.slice(0, limit).map(row => {
        const item: CommandDrag = bin ? { modelId, kind: 'bin', resourceId: row.id, name: row.label }
          : { modelId, kind: 'command', resourceId: chosen!.id, name: row.label, commandId: row.id };
        return <button key={row.id} disabled={busy} {...commandDragProps(item)} onClick={() => insert(item)} title={row.label}>{row.label}</button>;
      })}
      {filtered.length > limit && <button onClick={() => setLimit(limit + 80)}>更多指令</button>}
      {!filtered.length && <small>{list?.error || (resources.loadingFiles || (!bin && chosen && !list) ? '正在读取…'
        : query ? '未找到匹配项' : bin ? '没有可用的 BIN 文件' : chosen ? '协议内没有可选指令' : '当前型号没有可用的遥控协议')}</small>}
    </div>
  </section>;
}
