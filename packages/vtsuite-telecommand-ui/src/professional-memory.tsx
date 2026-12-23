import { useSearchHighlight, ClearSearch } from '../../vtsuite-library-ui/src/search-highlight.js';
import { TableHead } from './catalog-head.js';
import React, { useEffect, useState } from 'react';
import { TelecommandController, type TcState } from './controller.js';
import { ResourceButton, useCurrentFirmware } from './shared-controls.js';
import type { TcResult } from './remote.js';
import { ZlqHeaderInput } from './zlq-header-input.js';
import { cellClipboardValue, nativePreviewSendability, packetRoleLabel } from './workspace-actions.js';
import { MemoryGrid, MemorySplitter } from './memory-grid.js';
import { manualBlockSize, memoryHeaders, memoryInputs, numericFormats, type MemoryHeaderEdits, type MemoryRow as Operation } from './memory-input.js';
import memoryStyles from './memory-workspace.css';

type SymbolRecord = Record<string, any>;
type MemoryDraft = {
  query: string;
  headerEdits?: MemoryHeaderEdits;
  searchedQuery?: string;
  symbols: SymbolRecord[];
  total: number;
  nextOffset?: number;
  selected: number[];
  selectedOperations: number[];
  operations: Operation[];
  splitRatio: number;
  firmwareResourceId?: string;
  firmwareVersion?: string;
  selectedCellKey?: string;
  selectedCellText?: string;
  firmwareParseRevision?: number;
  result?: TcResult;
  previewStale?: boolean;
  communicationRevision?: string;
  notice: string;
};
const drafts = new WeakMap<TelecommandController, Map<string, MemoryDraft>>();
function draftKey(modelId: string, commandId: string, mode: 'write' | 'dump') { return `${modelId}\u0000${commandId}\u0000${mode}`; }
function draftFor(controller: TelecommandController, modelId: string, commandId: string, mode: 'write' | 'dump'): MemoryDraft {
  const key = draftKey(modelId, commandId, mode);
  let byModel = drafts.get(controller);
  if (!byModel) { byModel = new Map(); drafts.set(controller, byModel); }
  let state = byModel.get(key);
  if (!state) { state = { query: '', symbols: [], total: 0, selected: [], selectedOperations: [], operations: [], splitRatio: 50, notice: '' }; byModel.set(key, state); }
  return state;
}
function symbolId(symbol: SymbolRecord): number { return Number(symbol.id ?? symbol.symbol_id); }
function symbolName(symbol: SymbolRecord): string { return String(symbol.qualified_name ?? symbol.name ?? '未命名符号'); }
function addressText(symbol: SymbolRecord): string { return String(symbol.address_hex ?? symbol.address ?? '—'); }
function symbolType(symbol: SymbolRecord): string { return String(symbol.type_name ?? symbol.data_type ?? symbol.type ?? '未知类型'); }

export function MemoryWorkspace({ controller, state, operation }: { controller: TelecommandController; state: TcState; operation: 'write' | 'dump' }) {
  const mode = operation === 'write' ? 'write' : 'dump';
  const memoryDefinition = state.protocolDraft?.commands.find(command => command.command_id === state.commandId) ?? state.definition;
  const memoryPacketFormat = String(memoryDefinition?.packet_format ?? memoryDefinition?.format?.packet_format ?? 'tw2').toLowerCase();
  const draftCommand = JSON.stringify([state.protocol?.resourceId, state.protocol?.version, state.commandId]);
  const activeDraftKey = draftKey(state.modelId, draftCommand, mode);
  const [draft, setDraft] = useState<MemoryDraft>(() => draftFor(controller, state.modelId, draftCommand, mode));
  const blockLayout = mode === 'write' && memoryPacketFormat === 'zlq' && memoryDefinition?.metadata?.zlq_memory_layout === true;
  const headerFields: Record<string, any>[] = memoryDefinition?.parameters ?? state.fields?.map(row => row.field) ?? [];
  const headers = memoryHeaders(memoryPacketFormat === 'zlq' ? headerFields : [], draft.headerEdits);
  const usesSymbols = draft.operations.some(row => !row.manual);
  const [details, setDetails] = useState(false);
  const [editorRatio, setEditorRatio] = useState(80);
  const nativeMemoryPreviewBlocked = (draft.result?.previews ?? []).some((preview: any) => nativePreviewSendability(memoryPacketFormat, preview).blocked);
  useEffect(() => { setDraft(draftFor(controller, state.modelId, draftCommand, mode)); }, [controller, activeDraftKey]);
  useEffect(() => {
    if (!state.communicationRevision) return;
    const previewRevision = draft.result?.previews?.find((preview: any) => preview.transport?.revision)?.transport?.revision;
    const obsolete = Boolean(draft.result?.previews?.length && ((draft.communicationRevision && draft.communicationRevision !== state.communicationRevision) || (previewRevision && previewRevision !== state.communicationRevision)));
    if (obsolete) {
      const result: any = draft.result ? { ...draft.result } : undefined;
      if (result) { delete result.previews; delete result.nextOffset; result.previewStale = true; }
      update({ result, previewStale: true, communicationRevision: state.communicationRevision, notice: '当前型号通信接口已变化；旧内存预览已失效，请重新校验。已生成 BIN 产物仍保留。' });
    } else if (draft.communicationRevision !== state.communicationRevision || previewRevision) update({ communicationRevision: state.communicationRevision, previewStale: false });
  }, [state.communicationRevision, draft.result]);
  const update = (patch: Partial<MemoryDraft>) => setDraft(previous => {
    const next = { ...previous, ...patch };
    drafts.get(controller)?.set(activeDraftKey, next);
    return next;
  });
  React.useLayoutEffect(() => {
    const firmwareVersion = state.firmwareInfo?.version;
    const firmwareParseRevision = state.firmwareParseRevision ?? 0;
    if (draft.firmwareResourceId === state.firmwareId && draft.firmwareVersion === firmwareVersion
      && draft.firmwareParseRevision === firmwareParseRevision) return;
    update({ firmwareResourceId: state.firmwareId, firmwareVersion, firmwareParseRevision,
      symbols: [], total: 0, nextOffset: undefined, searchedQuery: undefined, selected: [],
      selectedCellKey: undefined, selectedCellText: undefined,
      ...(usesSymbols ? { operations: draft.operations.filter(row => row.manual), selectedOperations: [], result: undefined,
        previewStale: false, notice: '固件已更换，请重新添加变量。' } : {}) });
  }, [state.firmwareId, state.firmwareInfo?.version, state.firmwareParseRevision]);
  const searchAbort = React.useRef<AbortController | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState('');
  const search = async (offset = 0) => {
    const query = draft.query.trim(), version = state.firmwareInfo?.version;
    if (!state.firmwareId || !version || !query) return;
    searchAbort.current?.abort();
    const abort = new AbortController();
    searchAbort.current = abort;
    const current = () => {
      const live = controller.getSnapshot();
      return !abort.signal.aborted && live.modelId === state.modelId && live.firmwareId === state.firmwareId
        && live.firmwareInfo?.version === version && live.firmwareParseRevision === state.firmwareParseRevision;
    };
    setSearching(true);
    setSearchError('');
    try {
      const result = await controller.api('tc.symbol.search', { firmwareResourceId: state.firmwareId,
        firmwareVersion: version, query, offset, limit: 100 }, state.modelId, abort.signal);
      if (!current()) return;
      if (result.firmwareVersion !== version || result.firmwareResourceId !== state.firmwareId)
        throw new Error('固件版本已变化，请重新解析。');
      update({ searchedQuery: draft.query, ...(offset ? {} : { selected: [] }),
        symbols: offset ? [...draft.symbols, ...(result.symbols ?? [])] : result.symbols ?? [],
        total: result.total ?? 0, nextOffset: result.nextOffset ?? undefined });
    } catch (error) {
      if (current()) setSearchError(error instanceof Error ? error.message : String(error));
    } finally {
      if (current()) setSearching(false);
    }
  };
  const [searchRevision, setSearchRevision] = useState(0);
  const [composing, setComposing] = useState(false);
  useEffect(() => {
    setSearching(false);
    setSearchError('');
    if (!state.firmwareId || !state.firmwareInfo?.version || !draft.query.trim() || composing) return;
    const timer = setTimeout(() => void search(), 180);
    return () => { clearTimeout(timer); searchAbort.current?.abort(); };
  }, [activeDraftKey, state.firmwareId, state.firmwareInfo?.version, state.firmwareParseRevision, draft.query, composing, searchRevision]);
  const toggle = (id: number, event?: React.MouseEvent) => {
    if (event?.shiftKey && draft.selected.length) {
      const order = draft.symbols.map(symbolId), first = order.indexOf(draft.selected.at(-1)!), last = order.indexOf(id);
      update({ selected: first < 0 || last < 0 ? [id] : order.slice(Math.min(first, last), Math.max(first, last) + 1) }); return;
    }
    if (event?.ctrlKey || event?.metaKey) { update({ selected: draft.selected.includes(id) ? draft.selected.filter(value => value !== id) : [...draft.selected, id] }); return; }
    update({ selected: draft.selected.includes(id) ? [] : [id] });
  };
  const append = (symbol: SymbolRecord) => {
    const id = symbolId(symbol);
    if (!Number.isFinite(id)) { update({ notice: '该符号缺少有效标识，不能加入操作。' }); return; }
    if (mode === 'write' && !symbol.writable) { update({ notice: `${symbolName(symbol)} 在当前固件中不可写。` }); return; }
    if (mode === 'dump' && !symbol.readable) { update({ notice: `${symbolName(symbol)} 在当前固件中不可读。` }); return; }
    const operationRow: Operation = { symbol, value: '', length: '' };
    if (draft.operations.some(row => symbolId(row.symbol) === id)) return;
    if (blockLayout && draft.operations.length >= 255) { update({ notice: '单包最多支持 255 个内存块。' }); return; }
    update({ operations: [...draft.operations, operationRow], selected: draft.selected.includes(id) ? draft.selected : [...draft.selected, id], selectedOperations: [...draft.selectedOperations, id], result: undefined, notice: `${symbolName(symbol)} 已加入${mode === 'write' ? '修改' : '下卸'}操作` });
  };
  const appendSelected = () => {
    const symbols = draft.symbols.filter(symbol => draft.selected.includes(symbolId(symbol)) && (mode === 'write' ? symbol.writable : symbol.readable));
    const seen = new Set(draft.operations.map(row => symbolId(row.symbol)));
    const additions = symbols.filter(symbol => !seen.has(symbolId(symbol))).map(symbol => ({ symbol, value: '', length: '' }));
    if (!additions.length) { update({ notice: '所选变量已加入或不支持本次操作。' }); return; }
    if (blockLayout && draft.operations.length + additions.length > 255) {
      update({ notice: `单包最多 255 个内存块，还可加入 ${255 - draft.operations.length} 个。` }); return;
    }
    const skipped = draft.selected.length - additions.length;
    update({ operations: [...draft.operations, ...additions], selectedOperations: additions.map(row => symbolId(row.symbol)),
      result: undefined, notice: `已加入 ${additions.length} 个变量` + (skipped ? `，跳过 ${skipped} 个已添加或不可用的变量` : '') });
  };
  const editSymbolOperation = (index: number, patch: Partial<Operation>) => update({ operations: draft.operations.map((row, i) => i === index ? { ...row, ...patch } : row), result: undefined, previewStale: false });
  const selectOperation = (id: number, event: React.MouseEvent) => {
    const order = draft.operations.map(row => symbolId(row.symbol)), current = draft.selectedOperations;
    if (event.shiftKey && current.length) { const a = order.indexOf(current.at(-1)!), b = order.indexOf(id); update({ selectedOperations: a < 0 || b < 0 ? [id] : order.slice(Math.min(a, b), Math.max(a, b) + 1) }); return; }
    if (event.ctrlKey || event.metaKey) { update({ selectedOperations: current.includes(id) ? current.filter(value => value !== id) : [...current, id] }); return; }
    update({ selectedOperations: current.length === 1 && current[0] === id ? [] : [id] });
  };
  const removeSelectedOperations = () => update({ operations: draft.operations.filter(row => !draft.selectedOperations.includes(symbolId(row.symbol))), selectedOperations: [], result: undefined, notice: '' });
  const addManual = () => {
    const id = Math.min(0, ...draft.operations.map(row => symbolId(row.symbol))) - 1;
    const row: Operation = { symbol: { id }, value: '', length: '', manual: { address: '', encoding: 'raw' } };
    update({ operations: [...draft.operations, row], selectedOperations: [id], result: undefined, notice: '' });
  };
  const operationTable = React.useRef<HTMLDivElement>(null);
  const lastCount = React.useRef(0);
  useEffect(() => {
    const count = draft.operations.length;
    if (count > lastCount.current && operationTable.current) {
      const pane = operationTable.current;
      pane.scrollTop = pane.scrollHeight;
      if (draft.operations.at(-1)?.manual) pane.querySelector<HTMLInputElement>('tbody tr:last-child input')?.focus();
    }
    lastCount.current = count;
  }, [draft.operations.length]);
  const previewSerial = React.useRef(0);
  const run = async (generate: boolean, offset = 0, signal?: AbortSignal) => {
    if (!state.protocol) { controller.patch({ error: '先打开包含内存操作指令的协议库。' }); return; }
    if (state.dirty || state.protocolDraft?.dirty) { controller.patch({ error: '协议库有未保存修改。请先保存，再预览或生成内存指令，避免使用旧定义。' }); return; }
    if (usesSymbols && !state.firmwareId) { controller.patch({ error: '请选择当前型号已登记的固件。' }); return; }
    if (headers.error) return;
    if (usesSymbols && (!draft.firmwareVersion || draft.firmwareResourceId !== state.firmwareId)) { controller.patch({ error: '符号尚未绑定到当前固件版本，请重新搜索后再操作。' }); return; }
    if (!draft.operations.length) { controller.patch({ error: '请先搜索并添加变量。' }); return; }
    if (mode === 'write' && draft.operations.some(row => !row.value.trim())) { controller.patch({ error: '请为每个修改变量填写数值；数组值可用逗号或换行分隔。' }); return; }
    const args = {
      protocolResourceId: state.protocol?.resourceId, commandId: state.commandId,
      ...(usesSymbols ? { firmwareResourceId: state.firmwareId, firmwareVersion: draft.firmwareVersion } : {}),
      ...(headers.rows.length ? { headerParameters: headers.parameters } : {}),
      operations: memoryInputs(mode, draft.operations), offset, limit: 20,
    };
    const serial = ++previewSerial.current;
    const accept = (result: TcResult) => {
      const previousPreviews = generate ? draft.result?.previews : undefined;
      const previousProtocolVersion = previousPreviews?.[0]?.protocolVersion;
      const generatedProtocolVersion = result.artifacts?.[0]?.source_protocol_version ?? result.artifacts?.[0]?.sourceProtocolVersion;
      const sameInputVersion = !!previousPreviews?.length
        && !!previousProtocolVersion
        && previousProtocolVersion === generatedProtocolVersion
        && previousProtocolVersion === state.protocol?.version
        && (!usesSymbols || (draft.firmwareResourceId === state.firmwareId && draft.firmwareVersion === state.firmwareInfo?.version));
      const resultWithPreview = {
        ...result,
        ...(offset && !generate ? { previews: [...(draft.result?.previews ?? []), ...(result.previews ?? [])] } : {}),
        ...(sameInputVersion ? { previews: previousPreviews, total: draft.result?.total, nextOffset: draft.result?.nextOffset } : {}),
        ...(!generate && draft.result?.artifacts ? { artifacts: draft.result.artifacts } : {}),
      };
      const nonSendable = (resultWithPreview.previews ?? []).find((preview: any) => nativePreviewSendability(memoryPacketFormat, preview).blocked);
      update({ result: resultWithPreview, previewStale: false, communicationRevision: state.communicationRevision,
        notice: nonSendable ? String(nonSendable.sendabilityMessage ?? 'Native Core 尚未确认此内存报文可发送；配置 CCSDS/PUS 校验规则后重新校验。') : generate ? `已保存 ${result.artifacts?.length ?? 0} 个 BIN；未发送。` : '' });
    };
    if (generate) { controller.requestBinSave(`tc.memory.${mode}.generate`, args, accept); return; }
    const current = () => {
      const live = controller.getSnapshot();
      return serial === previewSerial.current && !signal?.aborted && live.page === 'generate' && live.modelId === state.modelId && live.commandId === state.commandId
        && !live.dirty && !live.externalChange && !live.protocolDraft?.dirty
        && live.protocol?.resourceId === state.protocol?.resourceId && live.protocol?.version === state.protocol?.version
        && (!usesSymbols || (live.firmwareId === state.firmwareId && live.firmwareInfo?.version === draft.firmwareVersion))
        && drafts.get(controller)?.get(activeDraftKey)?.headerEdits === draft.headerEdits
        && live.firmwareParseRevision === state.firmwareParseRevision && live.communicationRevision === state.communicationRevision
        && drafts.get(controller)?.get(activeDraftKey)?.operations === draft.operations;
    };
    if (!current()) return;
    try {
      const result = await controller.api(`tc.memory.${mode}.preview`, args, state.modelId, signal);
      if (!current()) return;
      if (!result.previews?.length || result.previews.some((item: any) =>
        item.protocolVersion !== state.protocol?.version || item.protocolResourceId !== state.protocol?.resourceId
        || (state.communicationRevision && item.transport?.revision && item.transport.revision !== state.communicationRevision)))
        throw new Error('没有匹配当前协议的预览，请检查操作列表及协议版本。');
      accept(result);
    } catch (error) {
      if (current()) update({ notice: error instanceof Error ? error.message : String(error), previewStale: true });
    }
  };
  const [retry, setRetry] = useState(0);
  const previewDisabled = !state.protocol || state.dirty || state.externalChange || state.protocolDraft?.dirty
    || !!headers.error || !draft.operations.length
    || (usesSymbols && (!state.firmwareId || !draft.firmwareVersion || draft.firmwareResourceId !== state.firmwareId
    || draft.firmwareVersion !== state.firmwareInfo?.version))
    || draft.operations.some(row => row.manual && (!row.manual.address.trim() || !manualBlockSize(row)))
    || (mode === 'write' && draft.operations.some(row => !row.value.trim()));
  useEffect(() => {
    if (previewDisabled) return;
    const abort = new AbortController();
    const timer = setTimeout(() => void run(false, 0, abort.signal), 300);
    return () => { clearTimeout(timer); abort.abort(); previewSerial.current++; };
  }, [activeDraftKey, draft.operations, draft.headerEdits, previewDisabled, state.communicationRevision, state.firmwareParseRevision, retry]);
  const artifactIds: string[] = (draft.result?.artifacts ?? []).map((file: any) => String(file.resourceId ?? ''));
  const activeFirmware = useCurrentFirmware(controller, state);
  const firmware = state.firmwareInfo?.firmware ?? {};
  const firmwareArchitecture = firmware.architecture || '架构未知';
  const firmwareEndianness = firmware.endianness === 'big' ? '大端' : firmware.endianness === 'little' ? '小端' : '字节序未知';
  const firmwareParseState = String(state.firmwareInfo?.parseState ?? firmware.parse_status ?? 'UNKNOWN');
  const firmwareParseLabel: Record<string, string> = { PARSED: '已解析', NOT_LOADED: '未载入', STALE: '文件已变更', UNAVAILABLE: '不可访问', UNSELECTED: '未选择' };
  const firmwareSymbolCount = state.firmwareInfo?.symbolCount ?? firmware.symbol_count ?? 0;
  const firmwareSha256 = String(firmware.sha256 ?? state.firmwareInfo?.version ?? '');
  const resultPreviews = previewDisabled || draft.previewStale || draft.communicationRevision !== state.communicationRevision
    || (usesSymbols && state.firmwareParseRevision !== draft.firmwareParseRevision) ? [] : draft.result?.previews ?? [];
  const previewCount = resultPreviews.length ? (draft.result?.total ?? resultPreviews.length) : 0;
  const single = previewCount === 1 ? resultPreviews[0] : undefined;
  const canSave = !state.busy && !previewDisabled && !!resultPreviews.length && !nativeMemoryPreviewBlocked;
  const canQueue = canSave && artifactIds.length > 0 && artifactIds.every(Boolean);
  const count = draft.operations.length;
  const copyMenu = useState<{ x: number; y: number; value: string } | null>(null);
  useEffect(() => {
    if (!copyMenu[0]) return;
    const close = () => copyMenu[1](null);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [copyMenu[0]]);
  const openCopyMenu = (event: React.MouseEvent<HTMLTableRowElement>, id: number) => { const cell = (event.target as HTMLElement).closest('td'); if (!cell) return; event.preventDefault(); if (!draft.selectedOperations.includes(id)) update({ selectedOperations: [id] }); copyMenu[1]({ x: event.clientX, y: event.clientY, value: cell.innerText.trim() }); };
  const copyValue = (value: string) => { void navigator.clipboard?.writeText(value).then(() => update({ notice: '已复制到剪贴板。' })).catch(() => update({ notice: '无法访问剪贴板，请手动选择并复制。' })); };
  const selectCell = (key: string, value: unknown, cell?: HTMLElement) => { update({ selectedCellKey: key, selectedCellText: String(value ?? '') }); cell?.focus(); };
  const copySelectedCell = (event: React.ClipboardEvent<HTMLDivElement>) => {
    const target = event.target;
    const inputSelection = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement ? [target.selectionStart ?? 0, target.selectionEnd ?? 0] as [number, number] : undefined;
    const value = cellClipboardValue({ hasTextSelection: !!window.getSelection()?.toString(), inputSelection, selectedCell: draft.selectedCellKey ? draft.selectedCellText ?? '' : undefined });
    if (value === undefined) return;
    event.clipboardData.setData('text/plain', value);
    event.preventDefault();
    update({ notice: '已复制当前单元格。' });
  };

  const highlight = useSearchHighlight(draft.query);
  const replaceQuery = (query: string) => {
    searchAbort.current?.abort();
    update({ query, symbols: [], searchedQuery: undefined, selected: [], nextOffset: undefined, total: 0 });
  };
  const feedback = state.dirty || state.externalChange ? '请先保存或重新加载协议。'
    : headers.error ? headers.error
    : draft.operations.some(row => row.manual?.encoding === 'raw' && row.value && !manualBlockSize(row)) ? '原始 HEX 需要完整字节。'
    : count && previewDisabled ? '请完善操作参数。'
    : count && !resultPreviews.length && !draft.previewStale ? '正在更新预览…' : draft.notice;
  return <section className="vtc-memory-workspace vtc-memory-editor" aria-label={mode === 'write' ? '内存修改工作区' : '内存下卸工作区'}>
    <style>{memoryStyles}</style>
    <header className="vtc-mem-toolbar">
      <strong>{mode === 'write' ? '内存修改' : '内存下卸'}</strong>
      <input aria-label="内存变量搜索" type="search" placeholder="搜索变量名、成员名或类型" value={draft.query}
        onChange={e => replaceQuery(e.target.value)}
        onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
        onKeyDown={event => { if (event.key === 'Enter' && !composing) setSearchRevision(x => x + 1); }}/>
      <ClearSearch value={draft.query} onClear={() => replaceQuery('')} />
      <div className="vtc-mem-source">
        <ResourceButton controller={controller} resourceType="firmware" action="open">
          <span className={activeFirmware && 'vtc-active-firmware'} title={activeFirmware?.title}>{activeFirmware?.name ?? '选择固件…'}</span><span aria-hidden>▾</span>
        </ResourceButton>
        <button disabled={!state.firmwareId} onClick={() => setDetails(!details)} aria-expanded={details}>详情</button>
      </div>
      {!!headers.rows.length && <fieldset className="vtc-packet-inputs" disabled={!!state.busy}>
        {headers.rows.map(({ field, fixed, value }) => <label key={field.packet_role}>{packetRoleLabel(field)}
          <ZlqHeaderInput field={field} value={value} label={packetRoleLabel(field)} commands={state.protocolDraft?.commands}
            disabled={fixed || !!state.busy} onChange={next => update({
              headerEdits: { ...draft.headerEdits, [field.packet_role]: next }, result: undefined, previewStale: false, notice: '',
            })}/>
        </label>)}
      </fieldset>}
    </header>
    {details && <div className="vtc-mem-details">
      <strong className="vtc-active-firmware" title={activeFirmware?.title}>{activeFirmware?.name}</strong>
      <span>{firmwareArchitecture} · {firmwareEndianness} · {firmwareParseLabel[firmwareParseState] ?? firmwareParseState} · {firmwareSymbolCount} 个符号</span>
      <button disabled={!state.firmwareId || !!state.busy} onClick={() => void controller.selectFirmware(state.firmwareId, true, null, state.modelId)}>重新解析</button>
      <span>版本 {firmware.firmware_version || '—'} · {firmware.file_size ?? '—'} 字节 · Build ID {firmware.build_id || '—'}</span>
      {firmwareSha256 && <button className="vtc-memory-firmware-sha" title={firmwareSha256} onClick={() => void controller.copy(firmwareSha256)}>SHA-256 {firmwareSha256.slice(0, 12)}…</button>}
      <span>{firmware.original_file_path}</span>
    </div>}
    <div className="vtc-mem-body" style={{ gridTemplateRows: 'minmax(178px, ' + editorRatio + 'fr) 8px minmax(78px, ' + (100 - editorRatio) + 'fr)' }}>
    <div className="vtc-memory-content">
    <div className="vtc-memory-panes" style={{ gridTemplateRows: draft.splitRatio + 'fr 8px ' + (100 - draft.splitRatio) + 'fr' }}>
      <section className="vtc-memory-symbols">
        <div className="vtc-memory-symbol-scroll" tabIndex={0} onCopyCapture={copySelectedCell} aria-label="固件符号表">
          <MemoryGrid name="固件变量" columns={[['变量', 160], ['地址', 112], ['数据类型', 105], ['长度（字节）', 112], ['权限', 60], ['状态', 80]]}>{draft.symbols.map(symbol => {
          const id = symbolId(symbol), permission = symbol.writable ? (symbol.readable ? '读写' : '可写') : (symbol.readable ? '只读' : '不可访问');
          const cell = (key: string, value: string, title?: string) => <td key={key} tabIndex={0} title={title} className={(key.includes('-address') || key.includes('-length') ? 'vtc-mono ' : '') + (draft.selectedCellKey === key ? 'is-cell-selected' : '')} onClick={event => selectCell(key, value, event.currentTarget)}>{highlight(value)}</td>;
          return <tr key={id} aria-selected={draft.selected.includes(id)} onClick={event => toggle(id, event)} onDoubleClick={() => append(symbol)} onContextMenu={event => { const target = event.target as HTMLElement, currentCell = target.closest('td'); if (!currentCell) return; if (!draft.selected.includes(id)) update({ selected: [id] }); const field = ['name', 'address', 'type', 'length', 'permission', 'status'][Math.max(0, Array.from(currentCell.parentElement?.children ?? []).indexOf(currentCell))]; const value = currentCell.innerText.trim(); selectCell(`symbol-${id}-${field}`, value, currentCell); event.preventDefault(); copyMenu[1]({ x: event.clientX, y: event.clientY, value }); }}>
            {cell(`symbol-${id}-name`, symbolName(symbol), symbolName(symbol))}{cell(`symbol-${id}-address`, addressText(symbol))}{cell(`symbol-${id}-type`, symbolType(symbol))}{cell(`symbol-${id}-length`, String(symbol.size ?? symbol.length ?? '—'))}{cell(`symbol-${id}-permission`, permission)}{cell(`symbol-${id}-status`, String(symbol.status ?? '已解析'))}
          </tr>;
        })}</MemoryGrid>{!draft.symbols.length && <p className="vtc-empty-note">
          {searchError || (!state.firmwareId ? '请选择固件。' : !draft.query.trim() ? '输入关键词查找变量。'
            : searching || draft.searchedQuery !== draft.query ? '搜索中…' : '没有匹配的变量。')}
        </p>}</div>
      </section>
      <MemorySplitter label="调整符号表与操作表的高度" ratio={draft.splitRatio} onChange={splitRatio => update({ splitRatio })}/>
      <section className="vtc-memory-operations">
        <header>
          <h3>{blockLayout ? '内存块' : mode === 'write' ? '修改操作' : '下卸操作'}（{count}）</h3>
          <button disabled={!draft.selected.length} onClick={appendSelected}>加入所选</button>
          {blockLayout && <button disabled={count >= 255} onClick={addManual}>添加空白块</button>}
          <button disabled={!draft.selectedOperations.length} onClick={removeSelectedOperations}>移除所选</button>
          <button disabled={!count} onClick={() => update({ operations: [], selectedOperations: [], result: undefined, notice: '' })}>清空</button>
          <span className="vtc-mem-matches">{draft.total > 0 && (draft.nextOffset != null ? draft.symbols.length + ' / ' + draft.total : draft.total + ' 个匹配')}</span>
          {draft.nextOffset != null && draft.query === draft.searchedQuery &&
            <button disabled={searching} onClick={() => void search(draft.nextOffset)}>加载更多</button>}
        </header>
        <div className="vtc-memory-operation-scroll" ref={operationTable} tabIndex={0} onCopyCapture={copySelectedCell} aria-label="内存操作表">
          <MemoryGrid name={blockLayout ? '内存块' : mode === 'write' ? '修改操作' : '下卸操作'} columns={blockLayout
            ? [['来源', 135], ['起始地址', 114], ['修改值 / HEX', 162], ['编码方式', 158], ['字节数', 74]]
            : mode === 'dump' ? [['变量', 180], ['地址', 132], ['数据类型', 132], ['长度（字节）', 116], ['状态', 88]]
            : [['变量', 152], ['地址', 120], ['数据类型', 105], ['长度（字节）', 108], ['数据单元', 80], ['修改值', 146], ['状态', 76]]}>
            {draft.operations.map((row, index) => {
          const id = symbolId(row.symbol), summary = (draft.result?.operationSummaries ?? []).find((entry: any) => Number(entry.symbolId) === id && String(entry.qualifiedName) === symbolName(row.symbol)), values: [string, string][] = [
            [`symbol-${id}-name`, symbolName(row.symbol)], [`symbol-${id}-address`, addressText(row.symbol)], [`symbol-${id}-type`, symbolType(row.symbol)], [`symbol-${id}-length`, String(summary?.lengthBytes ?? row.symbol.size ?? row.symbol.length ?? '')],
          ];
          if (mode === 'write') { values.push([`symbol-${id}-unit`, summary ? String(summary.dataUnits) : '—']); values.push([`symbol-${id}-value`, row.value]); }
          values.push([`symbol-${id}-status`, summary?.status ?? '待校验']);
          const cell = (key: string, value: string) => <td key={key} tabIndex={0} title={value}
            className={draft.selectedCellKey === key ? 'is-cell-selected' : ''}
            onClick={event => selectCell(key, value, event.currentTarget)}>{value}</td>;
          const manual = row.manual;
          const editInput = (key: 'value' | 'length' | 'address', label: string, value: string, placeholder: string) =>
            <td key={key}><input aria-label={label + ' ' + (index + 1)} placeholder={placeholder} value={value} title={value || placeholder}
              onFocus={() => selectCell(id + key, value)}
              onClick={event => { event.stopPropagation(); update({ selectedOperations: [id] }); }}
              onChange={event => {
                const next = event.target.value;
                editSymbolOperation(index, key === 'address' ? { manual: { ...manual!, address: next } } : { [key]: next });
                selectCell(id + key, next);
              }}/></td>;
          const rowProps = { 'aria-selected': draft.selectedOperations.includes(id),
            onClick: (event: React.MouseEvent) => selectOperation(id, event),
            onContextMenu: (event: React.MouseEvent<HTMLTableRowElement>) => { if (!(event.target instanceof HTMLInputElement)) openCopyMenu(event, id); } };
          const writeValue = editInput('value', '修改值', row.value, manual?.encoding === 'raw' ? '原始 HEX' : '数值或逗号分隔数组');
          if (blockLayout) return <tr key={id} {...rowProps}>
            {manual ? cell('source' + id, '手工') : cell(...values[0])}
            {manual ? editInput('address', '起始地址', manual.address, '00001000') : cell(...values[1])}
            {writeValue}
            {manual ? <td><select aria-label={'编码方式 ' + (index + 1)} value={manual.encoding}
              onChange={e => editSymbolOperation(index, { manual: { ...manual, encoding: e.target.value } })}>
              <option value="raw">原始 HEX</option>
              {numericFormats.flatMap(type => ['big', 'little'].map(order =>
                <option key={type + order} value={type + '|' + order}>{type} · {order === 'big' ? '大端' : '小端'}</option>))}
            </select></td> : cell('encoding' + id, symbolType(row.symbol) + ' · ' + firmwareEndianness)}
            {manual ? cell('bytes' + id, String(manualBlockSize(row))) : cell(...values[3])}
          </tr>;
          return <tr key={id} {...rowProps}>
            {cell(...values[0])}{cell(...values[1])}{cell(...values[2])}
            {mode === 'write' ? <>{cell(...values[3])}{cell(...values[4])}{writeValue}{cell(...values[6])}</>
              : <>{editInput('length', '下卸长度', row.length, String(row.symbol.size ?? '默认'))}{cell(...values[4])}</>}
          </tr>;
        })}</MemoryGrid>{!count && <p className="vtc-empty-note">{blockLayout ? "双击变量或添加空白块。" : "双击变量加入操作表。"}</p>}</div>
      </section>
    </div>
    {copyMenu[0] && <div className="vtc-memory-cell-menu" role="menu" style={{ left: copyMenu[0].x, top: copyMenu[0].y }}><button role="menuitem" onClick={() => { copyValue(copyMenu[0]!.value); copyMenu[1](null); }}>复制单元格</button></div>}
    </div>
    <MemorySplitter ratio={editorRatio} onChange={setEditorRatio} reset={80} label="调整源包预览高度"/>
    <section className="vtc-memory-preview">
      <header><h3>源包 HEX</h3>
        {single && <span>{single.totalBytes ?? single.length} 字节</span>}
        {single && <button onClick={() => copyValue(single.hex ?? '')}>复制 HEX</button>}
        {previewCount > 1 && <span>共 {previewCount} 条</span>}
      </header>
      <div>{resultPreviews.map((preview: any, index: number) => {
      const parameters = preview.parameters ?? {};
      const raw = parameters.__vtc_memory_blocks ?? parameters.__vtc_memory_cells;
      const cells = Array.isArray(raw) ? raw : [];
      const fields = Object.entries(parameters).filter(([name]) => !name.startsWith('__vtc_'));
      return <article key={preview.physicalIndex ?? index}>
        {!single && <><strong>第 {Number(preview.physicalIndex ?? index) + 1} 条 · {preview.totalBytes ?? preview.length} 字节</strong>
          <button onClick={() => copyValue(preview.hex ?? '')}>复制 HEX</button></>}
        <pre>{preview.hex}</pre>
        {(fields.length > 0 || cells.length > 0) && <details className="vtc-memory-core-values">
          <summary>生成参数与数据单元</summary>
          {fields.length > 0 && <dl>{fields.map(([name, value]) =>
            <React.Fragment key={name}><dt>{name}</dt><dd>{typeof value === 'object' ? JSON.stringify(value) : String(value)}</dd></React.Fragment>)}</dl>}
          {cells.length > 0 && <div className="vtc-local-table-scroll"><table><TableHead name="memory-values" titles={['地址','数据']}/>
            <tbody>{cells.map((cell: any, index: number) => <tr key={index}><td>{cell.address}</td><td title={cell.data}>{cell.data}</td></tr>)}</tbody>
          </table></div>}
        </details>}
      </article>;
    })}</div>
      {resultPreviews.length > 0 && draft.result?.nextOffset != null && <button onClick={() => void run(false, draft.result?.nextOffset)}>继续读取预览</button>}
      {artifactIds.length > 0 && <div className="vtc-memory-artifacts">{draft.result?.artifacts.map((artifact: any, index: number) =>
        <div className="vtc-memory-artifact" key={artifactIds[index] || index}>
          <span><strong>{artifact.name ?? artifact.file?.name ?? `第 ${index + 1} 条 BIN`}</strong>
            <small>{artifact.path ?? artifact.file?.path ?? artifactIds[index]}</small></span>
          {artifactIds.length > 1 && <button disabled={!canSave || !artifactIds[index]} onClick={() => void controller.enqueueBins([artifactIds[index]], state.modelId)}>加入待发区</button>}
        </div>)}</div>}
    </section>
    </div>
    <footer className="vtc-memory-operation-bar">
      <span className={draft.previewStale || nativeMemoryPreviewBlocked ? 'vtc-native-sendability-error' : undefined} role="status">
        <span title={feedback}>{feedback}</span>
      </span>
      <button disabled={!!state.busy || previewDisabled} onClick={() => setRetry(value => value + 1)}>{draft.previewStale ? '重试预览' : '预览'}</button>
      <button className={artifactIds.length ? '' : 'vtc-primary'} disabled={!canSave} onClick={() => void run(true)}>保存 BIN</button>
      {artifactIds.length > 0 && <button className="vtc-primary" disabled={!canQueue} onClick={() => void controller.enqueueBins(artifactIds, state.modelId)}>
        {artifactIds.length > 1 ? `全部加入待发区（${artifactIds.length}）` : '加入待发区'}</button>}
    </footer>
  </section>;
}
