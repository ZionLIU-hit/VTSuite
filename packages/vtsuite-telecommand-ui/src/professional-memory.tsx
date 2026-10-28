import React, { useEffect, useState } from 'react';
import { TelecommandController, type TcState } from './controller.js';
import { ResourceButton } from './shared-controls.js';
import type { TcResult } from './remote.js';
import { artifactIdForSend, toAddressOperations, toMemoryOperations, type AddressOperationDraft, type MemoryOperationDraft } from './workspace-actions.js';

type SymbolRecord = Record<string, any>;
type Operation = MemoryOperationDraft;
type AddressOperation = AddressOperationDraft;
type MemoryDraft = {
  inputMode: 'symbols' | 'addresses';
  query: string;
  symbols: SymbolRecord[];
  total: number;
  nextOffset?: number;
  selected: number[];
  operations: Operation[];
  addresses: AddressOperation[];
  firmwareResourceId?: string;
  firmwareVersion?: string;
  address: string;
  dataType: string;
  byteOrder: 'little' | 'big';
  value: string;
  length: string;
  selectedArtifactId?: string;
  selectedCellKey?: string;
  selectedCellText?: string;
  result?: TcResult;
  notice: string;
};
const drafts = new WeakMap<TelecommandController, Map<string, MemoryDraft>>();
const DATA_TYPES = ['uint08', 'uint16', 'uint24', 'uint32', 'uint48', 'uint64', 'sint08', 'sint16', 'sint24', 'sint32', 'sint48', 'sint64', 'float32', 'float64'];
function draftKey(modelId: string, commandId: string, mode: 'write' | 'dump') { return `${modelId}\u0000${commandId}\u0000${mode}`; }
function draftFor(controller: TelecommandController, modelId: string, commandId: string, mode: 'write' | 'dump'): MemoryDraft {
  const key = draftKey(modelId, commandId, mode);
  let byModel = drafts.get(controller);
  if (!byModel) { byModel = new Map(); drafts.set(controller, byModel); }
  let state = byModel.get(key);
  if (!state) { state = { inputMode: 'symbols', query: '', symbols: [], total: 0, selected: [], operations: [], addresses: [], address: '', dataType: 'uint32', byteOrder: 'little', value: '', length: '', notice: '' }; byModel.set(key, state); }
  return state;
}
function symbolId(symbol: SymbolRecord): number { return Number(symbol.id ?? symbol.symbol_id); }
function symbolName(symbol: SymbolRecord): string { return String(symbol.qualified_name ?? symbol.name ?? '未命名符号'); }
function addressText(symbol: SymbolRecord): string { return String(symbol.address_hex ?? symbol.address ?? '—'); }
function symbolType(symbol: SymbolRecord): string { return String(symbol.type_name ?? symbol.data_type ?? symbol.type ?? '未知类型'); }
function symbolStatus(symbol: SymbolRecord): string { return symbol.writable ? '可写' : symbol.readable ? '只读' : '不可读'; }

function coreDataUnitText(previews: Record<string, any>[], address: string, hasPreview: boolean): string {
  if (!hasPreview) return '待计算';
  let start: bigint;
  try { start = BigInt(address); } catch { return '未返回'; }
  const cells = previews.flatMap(preview => Array.isArray(preview.parameters?.__vtc_memory_cells) ? preview.parameters.__vtc_memory_cells : []);
  if (!cells.length) return '未返回';
  const addresses = new Set<string>();
  for (const cell of cells) { try { addresses.add(BigInt(String(cell.address)).toString()); } catch {} }
  let count = 0;
  while (addresses.has((start + BigInt(count * 4)).toString())) count++;
  return count ? `${count} × 4字节` : '未返回';
}

export function MemoryWorkspace({ controller, state, operation }: { controller: TelecommandController; state: TcState; operation: 'write' | 'dump' }) {
  const mode = operation === 'write' ? 'write' : 'dump';
  const activeDraftKey = draftKey(state.modelId, state.commandId, mode);
  const [draft, setDraft] = useState<MemoryDraft>(() => draftFor(controller, state.modelId, state.commandId, mode));
  useEffect(() => { setDraft(draftFor(controller, state.modelId, state.commandId, mode)); }, [controller, activeDraftKey]);
  const update = (patch: Partial<MemoryDraft>) => setDraft(previous => {
    const next = { ...previous, ...patch };
    drafts.get(controller)?.set(activeDraftKey, next);
    return next;
  });
  useEffect(() => {
    const firmwareVersion = state.firmwareInfo?.version;
    if (!state.firmwareId || !firmwareVersion || !draft.firmwareResourceId) return;
    if (draft.firmwareResourceId !== state.firmwareId || draft.firmwareVersion !== firmwareVersion) {
      update({ firmwareResourceId: state.firmwareId, firmwareVersion, symbols: [], total: 0, nextOffset: undefined, selected: [], operations: [], result: undefined, notice: '固件已更换或重新解析；旧符号操作和预览已清除，请重新搜索并加入变量。' });
    }
  }, [state.firmwareId, state.firmwareInfo?.version]);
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
  const toggle = (id: number) => update({ selected: draft.selected.includes(id) ? draft.selected.filter(value => value !== id) : [...draft.selected, id] });
  const append = (symbol: SymbolRecord) => {
    const id = symbolId(symbol);
    if (!Number.isFinite(id)) { update({ notice: '该符号缺少有效标识，不能加入操作。' }); return; }
    if (mode === 'write' && !symbol.writable) { update({ notice: `${symbolName(symbol)} 在当前固件中不可写。` }); return; }
    if (mode === 'dump' && !symbol.readable) { update({ notice: `${symbolName(symbol)} 在当前固件中不可读。` }); return; }
    const operationRow: Operation = { symbol, value: '', length: '' };
    update({ operations: draft.operations.some(row => symbolId(row.symbol) === id) ? draft.operations : [...draft.operations, operationRow], selected: draft.selected.includes(id) ? draft.selected : [...draft.selected, id], result: undefined, notice: `${symbolName(symbol)} 已加入${mode === 'write' ? '修改' : '下卸'}操作` });
  };
  const appendSelected = () => {
    const symbols = draft.symbols.filter(symbol => draft.selected.includes(symbolId(symbol)) && (mode === 'write' ? symbol.writable : symbol.readable));
    const seen = new Set(draft.operations.map(row => symbolId(row.symbol)));
    const additions = symbols.filter(symbol => !seen.has(symbolId(symbol))).map(symbol => ({ symbol, value: '', length: '' }));
    update({ operations: [...draft.operations, ...additions], result: undefined, notice: `${additions.length} 个变量已加入操作列表` });
  };
  const addAddress = () => {
    if (!draft.address.trim()) { update({ notice: '请输入明确的内存地址。' }); return; }
    if (mode === 'write' && !draft.value.trim()) { update({ notice: '请输入该地址的修改值。' }); return; }
    if (mode === 'dump' && !draft.length.trim()) { update({ notice: '请输入该地址范围的下卸长度。' }); return; }
    update({ addresses: [...draft.addresses, { address: draft.address.trim(), dataType: draft.dataType, byteOrder: draft.byteOrder, value: draft.value, length: draft.length }], address: '', value: '', length: '', result: undefined, notice: '地址操作已加入列表' });
  };
  const editSymbolOperation = (index: number, patch: Partial<Operation>) => update({ operations: draft.operations.map((row, i) => i === index ? { ...row, ...patch } : row), result: undefined });
  const editAddressOperation = (index: number, patch: Partial<AddressOperation>) => update({ addresses: draft.addresses.map((row, i) => i === index ? { ...row, ...patch } : row), result: undefined });
  const run = async (generate: boolean, offset = 0) => {
    if (!state.protocol) { controller.patch({ error: '先打开包含内存操作指令的协议库。' }); return; }
    if (state.dirty || state.protocolDraft?.dirty) { controller.patch({ error: '协议库有未保存修改。请先保存，再预览或生成内存指令，避免使用旧定义。' }); return; }
    const symbolic = draft.inputMode === 'symbols';
    if (symbolic && !state.firmwareId) { controller.patch({ error: '请选择当前型号已登记的固件。' }); return; }
    if (symbolic && (!draft.firmwareVersion || draft.firmwareResourceId !== state.firmwareId)) { controller.patch({ error: '符号尚未绑定到当前固件版本，请重新搜索后再操作。' }); return; }
    if (symbolic && !draft.operations.length || !symbolic && !draft.addresses.length) { controller.patch({ error: symbolic ? '请先搜索并添加变量。' : '请先添加明确的地址范围。' }); return; }
    if (symbolic && mode === 'write' && draft.operations.some(row => !row.value.trim())) { controller.patch({ error: '请为每个修改变量填写数值；数组值可用逗号或换行分隔。' }); return; }
    if (!symbolic && mode === 'write' && draft.addresses.some(row => !row.value?.trim())) { controller.patch({ error: '请为每个修改地址填写数值。' }); return; }
    let result: TcResult | undefined;
    await controller.work(generate ? '生成内存指令' : '预览内存指令', async id => {
      result = await controller.api(`tc.memory.${mode}.${generate ? 'generate' : 'preview'}`, {
        protocolResourceId: state.protocol?.resourceId,
        commandId: state.commandId,
        ...(symbolic ? { firmwareResourceId: state.firmwareId, firmwareVersion: draft.firmwareVersion, operations: toMemoryOperations(mode, draft.operations) } : { addresses: toAddressOperations(mode, draft.addresses), byteOrder: draft.byteOrder }),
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
      && (draft.inputMode !== 'symbols' || draft.firmwareResourceId === state.firmwareId && draft.firmwareVersion === state.firmwareInfo?.version);
    const resultWithPreview = {
      ...result,
      ...(sameInputVersion ? { previews: previousPreviews, total: draft.result?.total, nextOffset: draft.result?.nextOffset } : {}),
      ...(!generate && draft.result?.artifacts ? { artifacts: draft.result.artifacts } : {}),
    };
    update({ result: resultWithPreview, selectedArtifactId: generate ? undefined : draft.selectedArtifactId, notice: generate ? `已生成 ${result.artifacts?.length ?? 0} 个 BIN；未发送。` : `${result.total ?? result.previews?.length ?? 0} 条有序物理指令预览` });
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
  const resultPreviews = draft.result?.previews ?? [];
  const count = draft.inputMode === 'symbols' ? draft.operations.length : draft.addresses.length;
  const copyValue = (value: string) => { void navigator.clipboard?.writeText(value).then(() => update({ notice: '已复制到剪贴板。' })).catch(() => update({ notice: '无法访问剪贴板，请手动选择并复制。' })); };
  const selectCell = (key: string, value: unknown, cell?: HTMLTableCellElement) => { update({ selectedCellKey: key, selectedCellText: String(value ?? '') }); cell?.focus(); };
  const copySelectedCell = (event: React.ClipboardEvent<HTMLDivElement>) => {
    if (window.getSelection()?.toString()) return;
    const target = event.target;
    if (target instanceof HTMLInputElement && target.type !== 'number' && target.selectionStart !== target.selectionEnd) return;
    if (target instanceof HTMLTextAreaElement && target.selectionStart !== target.selectionEnd) return;
    if (!draft.selectedCellKey) return;
    event.clipboardData.setData('text/plain', draft.selectedCellText ?? '');
    event.preventDefault();
    update({ notice: '已复制当前单元格。' });
  };

  return <section className="vtc-memory-workspace" aria-label={mode === 'write' ? '内存修改工作区' : '内存下卸工作区'}><div className="vtc-memory-content">
    <header className="vtc-memory-heading"><div><h2>{mode === 'write' ? '内存修改' : '内存下卸'}</h2><p>{state.definition?.name} · {state.commandId} · {state.protocol?.file?.name}</p></div><label>指令<select aria-label="内存指令" value={state.commandId} onChange={event => { void controller.selectCommand(event.target.value); }}><option value={state.commandId}>{state.definition?.name} · {state.commandId}</option>{state.commands.filter(command => String(command.generator_type ?? '').toLowerCase().includes(mode === 'write' ? 'memory_write' : 'memory_dump') && command.command_id !== state.commandId).map(command => <option key={command.command_id} value={command.command_id}>{command.name} · {command.command_id}</option>)}</select></label></header>
    <nav className="vtc-memory-input-modes" aria-label="内存操作来源"><button aria-pressed={draft.inputMode === 'symbols'} onClick={() => update({ inputMode: 'symbols', result: undefined, notice: '' })}>固件变量</button><button aria-pressed={draft.inputMode === 'addresses'} onClick={() => update({ inputMode: 'addresses', result: undefined, notice: '' })}>地址范围</button></nav>
    {draft.inputMode === 'symbols' ? <>
      <div className="vtc-memory-firmware"><span>当前固件：<strong>{firmwareName ?? '尚未解析'}</strong>{state.firmwareInfo?.version && <small>{state.firmwareInfo.version.slice(0, 12)}</small>}</span><ResourceButton controller={controller} resourceType="firmware" action="open">选择固件…</ResourceButton></div>
      <section className="vtc-memory-symbols"><header><div><h3>变量与符号</h3><span>支持分页检索；双击变量可加入操作列表</span></div><div className="vtc-memory-search"><input aria-label="内存变量搜索" placeholder="变量名或限定名称" value={draft.query} onChange={event => update({ query: event.target.value })} onKeyDown={event => { if (event.key === 'Enter') void search(); }}/><button disabled={!state.firmwareId || !!state.busy} onClick={() => void search()}>搜索</button></div></header>
        <div className="vtc-memory-symbol-scroll"><table><thead><tr><th></th><th>变量／限定名称</th><th>地址</th><th>数据类型</th><th>长度</th><th>权限与状态</th></tr></thead><tbody>{draft.symbols.map(symbol => <tr key={symbolId(symbol)} onDoubleClick={() => append(symbol)}><td><input type="checkbox" aria-label={`选择变量 ${symbolName(symbol)}`} disabled={mode === 'write' ? !symbol.writable : !symbol.readable} checked={draft.selected.includes(symbolId(symbol))} onChange={() => toggle(symbolId(symbol))}/></td><td title={symbolName(symbol)}>{symbolName(symbol)}</td><td className="vtc-mono">{addressText(symbol)}</td><td>{symbolType(symbol)}</td><td>{symbol.size ?? symbol.length ?? '—'}</td><td>{symbolStatus(symbol)} · {symbol.status ?? '已解析'}</td></tr>)}</tbody></table>{!draft.symbols.length && <p className="vtc-empty-note">{state.firmwareId ? '搜索型号固件中的变量。' : '请选择已登记的 ELF／OUT 固件。'}</p>}</div>
        <footer><span>{draft.total} 个匹配{draft.nextOffset !== undefined ? ` · 已载入 ${draft.symbols.length}` : ''}</span><div><button disabled={!draft.selected.length} onClick={appendSelected}>加入所选变量</button>{draft.nextOffset !== undefined && <button onClick={() => void search(draft.nextOffset)}>继续加载</button>}</div></footer>
      </section>
    </> : <section className="vtc-memory-addresses"><header><div><h3>地址范围</h3><span>直接输入地址和长度／数值；地址校验与编码由 TC Core 完成</span></div></header><div className="vtc-address-form"><label>起始地址<input aria-label="内存起始地址" placeholder="0x20000000" value={draft.address} onChange={event => update({ address: event.target.value })}/></label>{mode === 'write' ? <><label>数据类型<select aria-label="地址写入数据类型" value={draft.dataType} onChange={event => update({ dataType: event.target.value })}>{DATA_TYPES.map(type => <option key={type}>{type}</option>)}</select></label><label>字节序<select value={draft.byteOrder} onChange={event => update({ byteOrder: event.target.value as 'big' | 'little' })}><option value="little">小端</option><option value="big">大端</option></select></label><label>写入值<input aria-label="地址写入值" value={draft.value} onChange={event => update({ value: event.target.value })}/></label></> : <label>下卸长度（字节）<input aria-label="地址下卸长度" type="number" min="1" value={draft.length} onChange={event => update({ length: event.target.value })}/></label>}<button onClick={addAddress}>添加地址操作</button></div></section>}
    <section className="vtc-memory-operations"><header><div><h3>{mode === 'write' ? '修改操作' : '下卸操作'}（{count}）</h3><span>地址分组、数据单元与拆包以本页校验返回的指令为准</span></div><button disabled={!count} onClick={() => update(draft.inputMode === 'symbols' ? { operations: [], result: undefined } : { addresses: [], result: undefined })}>清空本组操作</button></header>
      <div className="vtc-memory-operation-scroll" tabIndex={0} onCopyCapture={copySelectedCell} aria-label="内存操作表；单击单元格后按 Ctrl+C 复制该单元格"><table><thead><tr><th>{draft.inputMode === 'symbols' ? '变量' : '操作'}</th><th>地址</th><th>数据类型</th><th>长度</th>{mode === 'write' && <><th>数据单元</th><th>修改值</th></>}<th>状态</th><th></th></tr></thead><tbody>
        {draft.inputMode === 'symbols' ? draft.operations.map((row, index) => <tr key={symbolId(row.symbol)}><td tabIndex={0} className={draft.selectedCellKey === `symbol-${symbolId(row.symbol)}-name` ? 'is-cell-selected' : ''} onClick={event => selectCell(`symbol-${symbolId(row.symbol)}-name`, symbolName(row.symbol), event.currentTarget)}>{symbolName(row.symbol)}</td><td tabIndex={0} className={'vtc-mono ' + (draft.selectedCellKey === `symbol-${symbolId(row.symbol)}-address` ? 'is-cell-selected' : '')} onClick={event => selectCell(`symbol-${symbolId(row.symbol)}-address`, addressText(row.symbol), event.currentTarget)}>{addressText(row.symbol)}</td><td tabIndex={0} className={draft.selectedCellKey === `symbol-${symbolId(row.symbol)}-type` ? 'is-cell-selected' : ''} onClick={event => selectCell(`symbol-${symbolId(row.symbol)}-type`, symbolType(row.symbol), event.currentTarget)}>{symbolType(row.symbol)}</td><td tabIndex={0} className={draft.selectedCellKey === `symbol-${symbolId(row.symbol)}-length` ? 'is-cell-selected' : ''} onClick={event => { if (event.target === event.currentTarget) selectCell(`symbol-${symbolId(row.symbol)}-length`, row.length || row.symbol.size || row.symbol.length || '', event.currentTarget); }}>{mode === 'dump' ? <input aria-label={`下卸长度 ${index + 1}`} placeholder={`${row.symbol.size ?? row.symbol.length ?? '输入长度'} 字节`} value={row.length} onFocus={() => selectCell(`symbol-${symbolId(row.symbol)}-length`, row.length || row.symbol.size || row.symbol.length || '')} onChange={event => { editSymbolOperation(index, { length: event.target.value }); selectCell(`symbol-${symbolId(row.symbol)}-length`, event.target.value); }}/> : row.symbol.size ?? row.symbol.length ?? '—'}</td>{mode === 'write' && <><td tabIndex={0} className={draft.selectedCellKey === `symbol-${symbolId(row.symbol)}-unit` ? 'is-cell-selected' : ''} onClick={event => selectCell(`symbol-${symbolId(row.symbol)}-unit`, coreDataUnitText(draft.result?.previews ?? [], addressText(row.symbol), !!draft.result), event.currentTarget)}>{coreDataUnitText(draft.result?.previews ?? [], addressText(row.symbol), !!draft.result)}</td><td><input aria-label={`修改值 ${index + 1}`} placeholder="数值；数组用逗号或换行分隔" value={row.value} onFocus={() => selectCell(`symbol-${symbolId(row.symbol)}-value`, row.value)} onChange={event => { editSymbolOperation(index, { value: event.target.value }); selectCell(`symbol-${symbolId(row.symbol)}-value`, event.target.value); }}/></td></>}<td tabIndex={0} className={draft.selectedCellKey === `symbol-${symbolId(row.symbol)}-status` ? 'is-cell-selected' : ''} onClick={event => selectCell(`symbol-${symbolId(row.symbol)}-status`, draft.result ? '已预览，修改后需重新预览' : '待校验', event.currentTarget)}>{draft.result ? '已预览，修改后需重新预览' : '待校验'}</td><td><button aria-label={`移除 ${symbolName(row.symbol)}`} onClick={() => update({ operations: draft.operations.filter((_, i) => i !== index), result: undefined })}>移除</button></td></tr>) : draft.addresses.map((row, index) => <tr key={`${row.address}:${index}`}><td tabIndex={0} className={draft.selectedCellKey === `address-${index}-kind` ? 'is-cell-selected' : ''} onClick={event => selectCell(`address-${index}-kind`, '手动地址', event.currentTarget)}>手动地址</td><td tabIndex={0} className={'vtc-mono ' + (draft.selectedCellKey === `address-${index}-address` ? 'is-cell-selected' : '')} onClick={event => selectCell(`address-${index}-address`, row.address, event.currentTarget)}>{row.address}</td><td tabIndex={0} className={draft.selectedCellKey === `address-${index}-type` ? 'is-cell-selected' : ''} onClick={event => selectCell(`address-${index}-type`, mode === 'write' ? row.dataType ?? '' : '地址范围', event.currentTarget)}>{mode === 'write' ? row.dataType : '地址范围'}</td><td tabIndex={0} className={draft.selectedCellKey === `address-${index}-length` ? 'is-cell-selected' : ''} onClick={event => selectCell(`address-${index}-length`, row.length ?? '待校验', event.currentTarget)}>{mode === 'dump' ? row.length : '待校验'}</td>{mode === 'write' && <><td tabIndex={0} className={draft.selectedCellKey === `address-${index}-byteorder` ? 'is-cell-selected' : ''} onClick={event => selectCell(`address-${index}-byteorder`, coreDataUnitText(draft.result?.previews ?? [], row.address, !!draft.result), event.currentTarget)}>{coreDataUnitText(draft.result?.previews ?? [], row.address, !!draft.result)}</td><td><input aria-label={`地址修改值 ${index + 1}`} value={row.value ?? ''} onFocus={() => selectCell(`address-${index}-value`, row.value ?? '')} onChange={event => { editAddressOperation(index, { value: event.target.value }); selectCell(`address-${index}-value`, event.target.value); }}/></td></>}<td tabIndex={0} className={draft.selectedCellKey === `address-${index}-status` ? 'is-cell-selected' : ''} onClick={event => selectCell(`address-${index}-status`, draft.result ? '已预览，修改后需重新预览' : '待校验', event.currentTarget)}>{draft.result ? '已预览，修改后需重新预览' : '待校验'}</td><td><button aria-label={`移除地址操作 ${index + 1}`} onClick={() => update({ addresses: draft.addresses.filter((_, i) => i !== index), result: undefined })}>移除</button></td></tr>)}
      </tbody></table>{!count && <p className="vtc-empty-note">{draft.inputMode === 'symbols' ? '从上方搜索并加入变量；也可双击变量行快速加入。' : '输入准确地址和长度或数值，再加入地址操作。'}</p>}</div>
    </section>
    {draft.result && <section className="vtc-memory-preview"><header><h3>{draft.result.artifacts ? `已生成 ${draft.result.artifacts.length} 个 BIN` : `核心生成 ${draft.result.total ?? resultPreviews.length} 条物理指令`}</h3><span>顺序与拆包由 TC Core 返回</span></header><div>{resultPreviews.map((preview: any) => {
      const parameters = preview.parameters ?? {};
      const cells = Array.isArray(parameters.__vtc_memory_cells) ? parameters.__vtc_memory_cells : [];
      const fields = Object.entries(parameters).filter(([name]) => name !== '__vtc_memory_cells');
      return <article key={preview.physicalIndex}><strong>第 {Number(preview.physicalIndex) + 1} 条 · {preview.totalBytes} 字节</strong><button onClick={() => copyValue(preview.hex ?? '')}>复制 HEX</button><pre>{preview.hex}</pre>
        {(fields.length > 0 || cells.length > 0) && <details className="vtc-memory-core-values"><summary>生成参数与数据单元</summary>{fields.length > 0 && <dl>{fields.map(([name, value]) => <React.Fragment key={name}><dt>{name}</dt><dd>{typeof value === 'object' ? JSON.stringify(value) : String(value)}</dd></React.Fragment>)}</dl>}{cells.length > 0 && <table><thead><tr><th>单元地址</th><th>数据</th></tr></thead><tbody>{cells.map((cell: any, index: number) => <tr key={index}><td>{cell.address}</td><td>{cell.data}</td></tr>)}</tbody></table>}</details>}
      </article>;
    })}</div>{draft.result.nextOffset != null && <button onClick={() => void run(false, draft.result?.nextOffset)}>继续读取预览</button>}{draft.result.artifacts?.length > 0 && <><p>BIN 已登记在当前型号的综合库。选择一条生成产物，逐条准备发送审核；本页不会自动发送。</p><div className="vtc-memory-artifacts">{draft.result.artifacts.map((artifact: any, index: number) => { const artifactId = artifactIdForSend(artifact); return <div className="vtc-memory-artifact" key={artifactId || index}><label htmlFor={`memory-artifact-${state.modelId}-${state.commandId}-${index}`}><input id={`memory-artifact-${state.modelId}-${state.commandId}-${index}`} type="radio" name={`memory-artifact-${state.modelId}-${state.commandId}`} checked={draft.selectedArtifactId === artifactId} onChange={() => update({ selectedArtifactId: artifactId })}/><span><strong>{artifact.name ?? artifact.file?.name ?? `第 ${index + 1} 条 BIN`}</strong><small>{artifact.path ?? artifact.file?.path ?? artifactId}</small></span></label><button disabled={!!state.busy || !artifactId || draft.selectedArtifactId !== artifactId} onClick={() => void prepareArtifactSend(artifactId)}>准备审核发送</button></div>; })}</div></>}</section>}
    </div>
    <footer className="vtc-memory-operation-bar"><span role="status">{draft.notice || (draft.inputMode === 'symbols' && !state.firmwareId ? '选择固件后搜索变量。' : '先校验操作，再生成 BIN；生成不会发送。')}</span><button disabled={!!state.busy || !count} onClick={() => void run(false)}>校验预览</button><button className="vtc-primary" disabled={!!state.busy || !count} onClick={() => void run(true)}>生成 BIN</button></footer>
  </section>;
}
