import React, { useEffect, useState } from 'react';
import { TelecommandController, type TcState } from './controller.js';
import { ResourceButton } from './shared-controls.js';
import type { TcResult } from './remote.js';
import { artifactIdForSend, cellClipboardValue, generationValuesWithExplicitPacketInitials, nativePreviewSendability, toMemoryOperations, type MemoryOperationDraft } from './workspace-actions.js';

type SymbolRecord = Record<string, any>;
type Operation = MemoryOperationDraft;
type MemoryDraft = {
  query: string;
  symbols: SymbolRecord[];
  total: number;
  nextOffset?: number;
  selected: number[];
  selectedOperations: number[];
  operations: Operation[];
  splitRatio: number;
  firmwareResourceId?: string;
  firmwareVersion?: string;
  selectedArtifactId?: string;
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
  const headerRoles = new Set(['service_type', 'service_subtype', 'destination_address']);
  const zlqHeaderFields: Record<string, any>[] = memoryPacketFormat === 'zlq' ? (memoryDefinition?.parameters ?? []).filter((field: Record<string, any>) => headerRoles.has(String(field.packet_role ?? '')) && String(field.input_mode ?? field.inputMode ?? 'parameter') !== 'fixed') : [];
  const memoryHeaderValues = generationValuesWithExplicitPacketInitials(zlqHeaderFields, state.values);
  const headerLabel = (role: string) => role === 'service_type' ? '业务类型' : role === 'service_subtype' ? '业务子类型' : role === 'destination_address' ? '目的地址' : role;
  const activeDraftKey = draftKey(state.modelId, state.commandId, mode);
  const [draft, setDraft] = useState<MemoryDraft>(() => draftFor(controller, state.modelId, state.commandId, mode));
  const nativeMemoryPreviewBlocked = (draft.result?.previews ?? []).some((preview: any) => nativePreviewSendability(memoryPacketFormat, preview).blocked);
  useEffect(() => { setDraft(draftFor(controller, state.modelId, state.commandId, mode)); }, [controller, activeDraftKey]);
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
  useEffect(() => {
    const firmwareVersion = state.firmwareInfo?.version;
    if (!state.firmwareId || !firmwareVersion) return;
    const firmwareParseRevision = state.firmwareParseRevision ?? 0;
    if (draft.firmwareResourceId !== state.firmwareId || draft.firmwareVersion !== firmwareVersion || draft.firmwareParseRevision !== firmwareParseRevision) {
      update({ firmwareResourceId: state.firmwareId, firmwareVersion, firmwareParseRevision, symbols: [], total: 0, nextOffset: undefined, selected: [], selectedOperations: [], operations: [], result: undefined, previewStale: false, selectedArtifactId: undefined, notice: '固件已更换或重新解析；旧符号操作和预览已清除，请重新搜索并加入变量。' });
    }
  }, [state.firmwareId, state.firmwareInfo?.version, state.firmwareParseRevision]);
  const search = async (offset = 0) => {
    if (!state.firmwareId) { controller.patch({ error: '请选择当前型号已登记的固件，再搜索变量。' }); return; }
    let result: TcResult | undefined;
    await controller.work('检索固件符号', async id => { result = await controller.api('tc.symbol.search', { firmwareResourceId: state.firmwareId, query: draft.query, offset, limit: 100 }, id); });
    if (!result) return;
    if (offset && draft.firmwareVersion && result.firmwareVersion !== draft.firmwareVersion) {
      update({ firmwareResourceId: result.firmwareResourceId ?? state.firmwareId, firmwareVersion: result.firmwareVersion, symbols: result.symbols ?? [], total: result.total ?? 0, nextOffset: result.nextOffset ?? undefined, selected: [], operations: [], result: undefined, notice: '搜索期间固件版本变化；已清除旧符号，请重新检查操作列表。' }); return;
    }
    update({ symbols: offset ? [...draft.symbols, ...(result.symbols ?? [])] : result.symbols ?? [], total: result.total ?? 0, nextOffset: result.nextOffset ?? undefined, firmwareResourceId: result.firmwareResourceId ?? state.firmwareId, firmwareVersion: result.firmwareVersion, notice: `${result.total ?? 0} 个匹配符号` });
  };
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
    update({ operations: [...draft.operations, operationRow], selected: draft.selected.includes(id) ? draft.selected : [...draft.selected, id], selectedOperations: [...draft.selectedOperations, id], result: undefined, notice: `${symbolName(symbol)} 已加入${mode === 'write' ? '修改' : '下卸'}操作` });
  };
  const appendSelected = () => {
    const symbols = draft.symbols.filter(symbol => draft.selected.includes(symbolId(symbol)) && (mode === 'write' ? symbol.writable : symbol.readable));
    const seen = new Set(draft.operations.map(row => symbolId(row.symbol)));
    const additions = symbols.filter(symbol => !seen.has(symbolId(symbol))).map(symbol => ({ symbol, value: '', length: '' }));
    update({ operations: [...draft.operations, ...additions], selectedOperations: additions.map(row => symbolId(row.symbol)), result: undefined, notice: `${additions.length} 个变量已加入操作列表` });
  };
  const editSymbolOperation = (index: number, patch: Partial<Operation>) => update({ operations: draft.operations.map((row, i) => i === index ? { ...row, ...patch } : row), result: undefined });
  const selectOperation = (id: number, event: React.MouseEvent) => {
    const order = draft.operations.map(row => symbolId(row.symbol)), current = draft.selectedOperations;
    if (event.shiftKey && current.length) { const a = order.indexOf(current.at(-1)!), b = order.indexOf(id); update({ selectedOperations: a < 0 || b < 0 ? [id] : order.slice(Math.min(a, b), Math.max(a, b) + 1) }); return; }
    if (event.ctrlKey || event.metaKey) { update({ selectedOperations: current.includes(id) ? current.filter(value => value !== id) : [...current, id] }); return; }
    update({ selectedOperations: current.length === 1 && current[0] === id ? [] : [id] });
  };
  const removeSelectedOperations = () => update({ operations: draft.operations.filter(row => !draft.selectedOperations.includes(symbolId(row.symbol))), selectedOperations: [], result: undefined });
  const resizeActive = React.useRef(false);
  const startSplit = (event: React.PointerEvent<HTMLDivElement>) => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); resizeActive.current = true; };
  const moveSplit = (event: React.PointerEvent<HTMLDivElement>) => { if (!resizeActive.current) return; const root = event.currentTarget.parentElement; if (!root) return; const bounds = root.getBoundingClientRect(); update({ splitRatio: Math.round(Math.max(25, Math.min(75, (event.clientY - bounds.top) / bounds.height * 100))) }); };
  const stopSplit = () => { resizeActive.current = false; };
  const run = async (generate: boolean, offset = 0) => {
    if (!state.protocol) { controller.patch({ error: '先打开包含内存操作指令的协议库。' }); return; }
    if (state.dirty || state.protocolDraft?.dirty) { controller.patch({ error: '协议库有未保存修改。请先保存，再预览或生成内存指令，避免使用旧定义。' }); return; }
    if (!state.firmwareId) { controller.patch({ error: '请选择当前型号已登记的固件。' }); return; }
    if (!draft.firmwareVersion || draft.firmwareResourceId !== state.firmwareId) { controller.patch({ error: '符号尚未绑定到当前固件版本，请重新搜索后再操作。' }); return; }
    if (!draft.operations.length) { controller.patch({ error: '请先搜索并添加变量。' }); return; }
    if (mode === 'write' && draft.operations.some(row => !row.value.trim())) { controller.patch({ error: '请为每个修改变量填写数值；数组值可用逗号或换行分隔。' }); return; }
    let result: TcResult | undefined;
    const headerParameters = Object.fromEntries(zlqHeaderFields.flatMap((field: Record<string, any>) => {
      const name = String(field.name ?? '');
      return name && Object.prototype.hasOwnProperty.call(state.values, name) ? [[name, state.values[name]]] : [];
    }));
    await controller.work(generate ? '生成内存指令' : '预览内存指令', async id => {
      await controller.flushValues(id);
      result = await controller.api(`tc.memory.${mode}.${generate ? 'generate' : 'preview'}`, {
        protocolResourceId: state.protocol?.resourceId,
        commandId: state.commandId,
        firmwareResourceId: state.firmwareId,
        firmwareVersion: draft.firmwareVersion,
        operations: toMemoryOperations(mode, draft.operations),
        ...(Object.keys(headerParameters).length ? { headerParameters } : {}),
        offset,
        limit: 20,
      }, id);
    });
    if (!result) return;
    const previousPreviews = generate ? draft.result?.previews : undefined;
    const previousProtocolVersion = previousPreviews?.[0]?.protocolVersion;
    const generatedProtocolVersion = result.artifacts?.[0]?.source_protocol_version ?? result.artifacts?.[0]?.sourceProtocolVersion;
    const sameInputVersion = !!previousPreviews?.length
      && !!previousProtocolVersion
      && previousProtocolVersion === generatedProtocolVersion
      && previousProtocolVersion === state.protocol?.version
      && draft.firmwareResourceId === state.firmwareId && draft.firmwareVersion === state.firmwareInfo?.version;
    const resultWithPreview = {
      ...result,
      ...(sameInputVersion ? { previews: previousPreviews, total: draft.result?.total, nextOffset: draft.result?.nextOffset } : {}),
      ...(!generate && draft.result?.artifacts ? { artifacts: draft.result.artifacts } : {}),
    };
    const nonSendable = (resultWithPreview.previews ?? []).find((preview: any) => nativePreviewSendability(memoryPacketFormat, preview).blocked);
    update({ result: resultWithPreview, previewStale: false, communicationRevision: state.communicationRevision, selectedArtifactId: generate ? undefined : draft.selectedArtifactId,
      notice: nonSendable ? String(nonSendable.sendabilityMessage ?? 'Native Core 尚未确认此内存报文可发送；配置 CCSDS/PUS 校验规则后重新校验。') : generate ? `已生成 ${result.artifacts?.length ?? 0} 个 BIN；未发送。` : `${result.total ?? result.previews?.length ?? 0} 条有序物理指令预览` });
    if (generate) { await controller.library.refresh(); await controller.refreshBins(); }
  };
  const prepareArtifactSend = async (artifactId: string) => {
    if (!artifactId) return controller.patch({ error: '生成的工程产物缺少资源标识，无法准备发送审核。' });
    await controller.work('准备工程产物发送审核', async id => {
      const prepared = await controller.api('tc.send.prepare', { artifactId, requestId: crypto.randomUUID() }, id);
      controller.patch({ modal: { kind: 'send', request: prepared.request, checked: false }, eventsCollapsed: false }, id);
    });
  };
  const firmwareName = state.firmwareInfo?.firmware?.file_name ?? state.firmwareInfo?.firmware?.firmware_name ?? state.firmwareInfo?.firmware?.name;
  const firmware = state.firmwareInfo?.firmware ?? {};
  const firmwareArchitecture = firmware.architecture || '架构未知';
  const firmwareEndianness = firmware.endianness === 'big' ? '大端' : firmware.endianness === 'little' ? '小端' : '字节序未知';
  const firmwareParseState = String(state.firmwareInfo?.parseState ?? firmware.parse_status ?? 'UNKNOWN');
  const firmwareParseLabel: Record<string, string> = { PARSED: '已解析', NOT_LOADED: '未载入', STALE: '文件已变更', UNAVAILABLE: '不可访问', UNSELECTED: '未选择' };
  const firmwareSymbolCount = state.firmwareInfo?.symbolCount ?? firmware.symbol_count ?? 0;
  const firmwareSha256 = String(firmware.sha256 ?? state.firmwareInfo?.version ?? '');
  const resultPreviews = draft.result?.previews ?? [];
  const count = draft.operations.length;
  const copyMenu = useState<{ x: number; y: number; value: string } | null>(null);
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

  return <section className="vtc-memory-workspace" aria-label={mode === 'write' ? '内存修改工作区' : '内存下卸工作区'}><div className="vtc-memory-content">
    <header className="vtc-memory-heading"><div><h2>{mode === 'write' ? '内存修改' : '内存下卸'}</h2></div></header>
    <div className="vtc-memory-firmware"><div className="vtc-memory-firmware-info"><span>当前固件：<strong>{firmwareName ?? '尚未选择'}</strong></span>{state.firmwareId && <><span className="vtc-memory-firmware-meta">{firmwareArchitecture} · {firmwareEndianness} · {firmwareParseLabel[firmwareParseState] ?? firmwareParseState} · {firmwareSymbolCount} 符号</span>{firmwareSha256 && <button className="vtc-memory-firmware-sha" title={`复制完整 SHA-256：${firmwareSha256}`} disabled={!!state.busy} onClick={() => void controller.copy(firmwareSha256)}>SHA-256 {firmwareSha256.slice(0, 12)}…</button>}</>}</div><div className="vtc-memory-firmware-actions"><button disabled={!state.firmwareId || !!state.busy} onClick={() => void controller.selectFirmware(state.firmwareId, true, null, state.modelId)}>重新解析</button><ResourceButton controller={controller} resourceType="firmware" action="open">选择固件…</ResourceButton></div></div>
    {zlqHeaderFields.length > 0 && <section className="vtc-memory-zlq-fields" aria-label="zlq CCSDS/PUS 指令参数"><header><strong>zlq 包参数</strong></header><div>{zlqHeaderFields.map((field: Record<string, any>) => { const name = String(field.name ?? ''), options = Array.isArray(field.input_options) ? field.input_options : [], current = memoryHeaderValues[name] ?? ''; return <label key={field.packet_role}><span>{headerLabel(String(field.packet_role))}</span>{options.length ? <select aria-label={headerLabel(String(field.packet_role))} value={current === '' ? '' : JSON.stringify(current)} disabled={!!state.busy} onBlur={() => void controller.flushValues()} onChange={event => { if (!event.target.value) controller.setValue(name, ''); else { try { controller.setValue(name, JSON.parse(event.target.value)); } catch { controller.setValue(name, event.target.value); } } }}><option value="">请选择…</option>{options.map((option: Record<string, any>, index: number) => <option key={index} value={JSON.stringify(option.value)}>{String(option.label ?? option.value)}</option>)}</select> : <input aria-label={headerLabel(String(field.packet_role))} value={typeof current === 'string' ? current : current === '' ? '' : String(current)} inputMode="numeric" placeholder={`0 – ${Math.pow(2, Number(field.packet_bit_width ?? 8)) - 1}`} disabled={!!state.busy} onBlur={() => void controller.flushValues()} onChange={event => controller.setValue(name, event.target.value)}/>}</label>; })}</div></section>}
    <div className="vtc-memory-panes" style={{ '--tc-memory-split': `${draft.splitRatio}%` } as React.CSSProperties}>
      <section className="vtc-memory-symbols"><header><h3>变量／符号</h3><div className="vtc-memory-search"><input aria-label="内存变量搜索" placeholder="变量名或限定名称" value={draft.query} onChange={event => update({ query: event.target.value })} onKeyDown={event => { if (event.key === 'Enter') void search(); }}/><button disabled={!state.firmwareId || !!state.busy} onClick={() => void search()}>搜索</button></div></header>
        <div className="vtc-memory-symbol-scroll" tabIndex={0} onCopyCapture={copySelectedCell} aria-label="固件符号表；单击单元格后按 Ctrl+C 复制该单元格"><table><thead><tr><th>变量</th><th>地址</th><th>数据类型</th><th>长度（字节）</th><th>权限</th><th>状态</th></tr></thead><tbody>{draft.symbols.map(symbol => {
          const id = symbolId(symbol), permission = symbol.writable ? (symbol.readable ? '读写' : '可写') : (symbol.readable ? '只读' : '不可访问');
          const cell = (key: string, value: string, title?: string) => <td key={key} tabIndex={0} title={title} className={(key.includes('-address') || key.includes('-length') ? 'vtc-mono ' : '') + (draft.selectedCellKey === key ? 'is-cell-selected' : '')} onClick={event => selectCell(key, value, event.currentTarget)}>{value}</td>;
          return <tr key={id} aria-selected={draft.selected.includes(id)} onClick={event => toggle(id, event)} onDoubleClick={() => append(symbol)} onContextMenu={event => { const target = event.target as HTMLElement, currentCell = target.closest('td'); if (!currentCell) return; if (!draft.selected.includes(id)) update({ selected: [id] }); const field = ['name', 'address', 'type', 'length', 'permission', 'status'][Math.max(0, Array.from(currentCell.parentElement?.children ?? []).indexOf(currentCell))]; const value = currentCell.innerText.trim(); selectCell(`symbol-${id}-${field}`, value, currentCell); event.preventDefault(); copyMenu[1]({ x: event.clientX, y: event.clientY, value }); }}>
            {cell(`symbol-${id}-name`, symbolName(symbol), symbolName(symbol))}{cell(`symbol-${id}-address`, addressText(symbol))}{cell(`symbol-${id}-type`, symbolType(symbol))}{cell(`symbol-${id}-length`, String(symbol.size ?? symbol.length ?? '—'))}{cell(`symbol-${id}-permission`, permission)}{cell(`symbol-${id}-status`, String(symbol.status ?? '已解析'))}
          </tr>;
        })}</tbody></table>{!draft.symbols.length && <p className="vtc-empty-note">{state.firmwareId ? '没有匹配的固件符号。' : '请选择已登记固件。'}</p>}</div>
        <footer><span>{draft.total} 个匹配{draft.nextOffset !== undefined ? ` · 已载入 ${draft.symbols.length}` : ''}</span><div><button disabled={!draft.selected.length} onClick={appendSelected}>加入所选</button>{draft.nextOffset !== undefined && <button onClick={() => void search(draft.nextOffset)}>下一页</button>}</div></footer>
      </section>
      <div className="vtc-memory-splitter" role="separator" aria-orientation="horizontal" aria-label="调整符号表与操作表的高度" aria-valuenow={draft.splitRatio} tabIndex={0} onPointerDown={startSplit} onPointerMove={moveSplit} onPointerUp={stopSplit} onPointerCancel={stopSplit} onKeyDown={event => { if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return; event.preventDefault(); update({ splitRatio: Math.max(25, Math.min(75, draft.splitRatio + (event.key === 'ArrowDown' ? 5 : -5))) }); }}><span/></div>
      <section className="vtc-memory-operations"><header><div><h3>{mode === 'write' ? '修改操作' : '下卸操作'}（{count}）</h3></div><div><button disabled={!draft.selectedOperations.length} onClick={removeSelectedOperations}>移除所选</button><button disabled={!count} onClick={() => update({ operations: [], selectedOperations: [], result: undefined })}>清空</button></div></header>
        <div className="vtc-memory-operation-scroll" tabIndex={0} onCopyCapture={copySelectedCell} aria-label="内存操作表；单击单元格后按 Ctrl+C 复制该单元格"><table><thead><tr><th>变量</th><th>地址</th><th>数据类型</th><th>长度（字节）</th>{mode === 'write' && <><th>数据单元</th><th>修改值</th></>}<th>状态</th></tr></thead><tbody>{draft.operations.map((row, index) => {
          const id = symbolId(row.symbol), summary = (draft.result?.operationSummaries ?? []).find((entry: any) => Number(entry.symbolId) === id && String(entry.qualifiedName) === symbolName(row.symbol)), values: [string, string][] = [
            [`symbol-${id}-name`, symbolName(row.symbol)], [`symbol-${id}-address`, addressText(row.symbol)], [`symbol-${id}-type`, symbolType(row.symbol)], [`symbol-${id}-length`, String(summary?.lengthBytes ?? row.symbol.size ?? row.symbol.length ?? '')],
          ];
          if (mode === 'write') { values.push([`symbol-${id}-unit`, summary ? String(summary.dataUnits) : '—']); values.push([`symbol-${id}-value`, row.value]); }
          values.push([`symbol-${id}-status`, summary?.status ?? '待校验']);
          const cell = (key: string, value: string) => <td key={key} tabIndex={0} className={draft.selectedCellKey === key ? 'is-cell-selected' : ''} onClick={event => selectCell(key, value, event.currentTarget)} onContextMenu={event => { event.preventDefault(); if (!draft.selectedOperations.includes(id)) update({ selectedOperations: [id] }); copyMenu[1]({ x: event.clientX, y: event.clientY, value }); }}>{value}</td>;
          return <tr key={id} aria-selected={draft.selectedOperations.includes(id)} onClick={event => selectOperation(id, event)} onContextMenu={event => openCopyMenu(event, id)}>
            {cell(...values[0])}{cell(...values[1])}{cell(...values[2])}{cell(...values[3])}{mode === 'write' && <>{cell(...values[4])}<td><input aria-label={`修改值 ${index + 1}`} placeholder="数值；数组用逗号或换行分隔" value={row.value} onFocus={event => selectCell(values[5][0], row.value, event.currentTarget.parentElement ?? undefined)} onChange={event => { editSymbolOperation(index, { value: event.target.value }); selectCell(values[5][0], event.target.value); }}/></td>{cell(...values[6])}</>}{mode === 'dump' && cell(...values[4])}
          </tr>;
        })}</tbody></table>{!count && <p className="vtc-empty-note">暂无变量。</p>}</div>
      </section>
    </div>
    {copyMenu[0] && <div className="vtc-memory-cell-menu" role="menu" style={{ left: copyMenu[0].x, top: copyMenu[0].y }}><button role="menuitem" onClick={() => { copyValue(copyMenu[0]!.value); copyMenu[1](null); }}>复制单元格</button></div>}
    {draft.result && <section className="vtc-memory-preview"><header><h3>{draft.result.artifacts ? `已生成 ${draft.result.artifacts.length} 个 BIN` : `核心生成 ${draft.result.total ?? resultPreviews.length} 条物理指令`}</h3></header><div>{resultPreviews.map((preview: any) => {
      const parameters = preview.parameters ?? {};
      const cells = Array.isArray(parameters.__vtc_memory_cells) ? parameters.__vtc_memory_cells : [];
      const fields = Object.entries(parameters).filter(([name]) => name !== '__vtc_memory_cells');
      return <article key={preview.physicalIndex}><strong>第 {Number(preview.physicalIndex) + 1} 条 · {preview.totalBytes} 字节</strong><button onClick={() => copyValue(preview.hex ?? '')}>复制 HEX</button><pre>{preview.hex}</pre>
        {(fields.length > 0 || cells.length > 0) && <details className="vtc-memory-core-values"><summary>生成参数与数据单元</summary>{fields.length > 0 && <dl>{fields.map(([name, value]) => <React.Fragment key={name}><dt>{name}</dt><dd>{typeof value === 'object' ? JSON.stringify(value) : String(value)}</dd></React.Fragment>)}</dl>}{cells.length > 0 && <table><thead><tr><th>单元地址</th><th>数据</th></tr></thead><tbody>{cells.map((cell: any, index: number) => <tr key={index}><td>{cell.address}</td><td>{cell.data}</td></tr>)}</tbody></table>}</details>}
      </article>;
    })}</div>{draft.result.nextOffset != null && <button onClick={() => void run(false, draft.result?.nextOffset)}>继续读取预览</button>}{draft.result.artifacts?.length > 0 && <div className="vtc-memory-artifacts">{draft.result.artifacts.map((artifact: any, index: number) => { const artifactId = artifactIdForSend(artifact); return <div className="vtc-memory-artifact" key={artifactId || index}><label htmlFor={`memory-artifact-${state.modelId}-${state.commandId}-${index}`}><input id={`memory-artifact-${state.modelId}-${state.commandId}-${index}`} type="radio" name={`memory-artifact-${state.modelId}-${state.commandId}`} checked={draft.selectedArtifactId === artifactId} onChange={() => update({ selectedArtifactId: artifactId })}/><span><strong>{artifact.name ?? artifact.file?.name ?? `第 ${index + 1} 条 BIN`}</strong><small>{artifact.path ?? artifact.file?.path ?? artifactId}</small></span></label><button disabled={!!state.busy || !artifactId || draft.selectedArtifactId !== artifactId} onClick={() => void prepareArtifactSend(artifactId)}>准备审核发送</button></div>; })}</div>}</section>}
    </div>
    <footer className="vtc-memory-operation-bar"><span className={draft.previewStale || nativeMemoryPreviewBlocked ? 'vtc-native-sendability-error' : undefined} role={draft.previewStale || nativeMemoryPreviewBlocked ? 'alert' : 'status'}>{draft.notice || (state.firmwareId ? '' : '请选择已登记固件。')}</span><button disabled={!!state.busy || !count} onClick={() => void run(false)}>校验预览</button><button className="vtc-primary" disabled={!!state.busy || !count || nativeMemoryPreviewBlocked} onClick={() => void run(true)}>生成 BIN</button></footer>
  </section>;
}
