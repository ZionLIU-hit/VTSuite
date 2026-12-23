import { useSearchHighlight, ClearSearch } from '../../vtsuite-library-ui/src/search-highlight.js';
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { TcState, TelecommandController } from './controller.js';
import { MemoryGrid, MemorySplitter } from './memory-grid.js';
import { ResourceButton, useCurrentFirmware } from './shared-controls.js';
import { compileReplacement, replacementName, type ReplacementRow } from './telemetry-replacement.js';
import { removeReplacementRow, replacementSymbol, retainManualReplacements } from './telemetry-replacement-symbols.js';
import styles from './telemetry-replacement.css';

interface Props { controller: TelecommandController; state: TcState }
type Entry = ReplacementRow & { id: number };
type SymbolResult = ReturnType<typeof replacementSymbol>;

export function TelemetryReplacement({ controller, state }: Props) {
  const key = JSON.stringify([state.modelId, state.protocol?.resourceId, state.protocol?.version, state.commandId, state.reedit?.hash]);
  return <ReplacementRows key={key} controller={controller} state={state}/>;
}

function FirmwareSymbols({ controller, state, available, onAppend }: Props & {
  available: number; onAppend(rows: ReplacementRow[]): void;
}) {
  const [query, setQuery] = useState('');
  const highlight = useSearchHighlight(query);
  const [offset, setOffset] = useState(0);
  const [retry, setRetry] = useState(0);
  const [matches, setMatches] = useState<SymbolResult[]>([]);
  const [total, setTotal] = useState(0);
  const [next, setNext] = useState<number>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<number[]>([]);
  const anchor = useRef(-1);
  const { firmwareId, modelId, firmwareInfo } = state;
  const version = firmwareInfo?.version;
  const activeFirmware = useCurrentFirmware(controller, state);
  const disabled = !!state.busy || !!state.modal;
  const search = (value: string) => {
    setQuery(value); setOffset(0); setMatches([]); setNext(undefined); setTotal(0);
    setSelected([]); anchor.current = -1; setError('');
  };
  useEffect(() => {
    if (!firmwareId || !query.trim()) { setLoading(false); return; }
    const request = new AbortController();
    setLoading(true); setError('');
    const timer = setTimeout(async () => {
      try {
        const result = await controller.api('tc.symbol.search', {
          firmwareResourceId: firmwareId, ...(version ? { firmwareVersion: version } : {}), query, offset, limit: 100,
        }, modelId, request.signal);
        if (request.signal.aborted) return;
        if (result.firmwareResourceId !== firmwareId || (version && result.firmwareVersion !== version))
          throw Error('固件已变化，请重新解析。');
        setMatches(old => [...old.slice(0, offset), ...result.symbols.map(replacementSymbol)]);
        setTotal(result.total); setNext(result.nextOffset ?? undefined);
      } catch (e) {
        if (!request.signal.aborted) {
          setError(e instanceof Error ? e.message : String(e));
          setMatches([]); setSelected([]); setNext(undefined); setTotal(0); anchor.current = -1;
        }
      } finally { if (!request.signal.aborted) setLoading(false); }
    }, offset ? 0 : 180);
    return () => { clearTimeout(timer); request.abort(); };
  }, [controller, modelId, firmwareId, version, offset, query, retry]);

  const select = (index: number, event: React.MouseEvent) => {
    if (disabled || matches[index].issue) return;
    if (event.shiftKey && anchor.current >= 0) {
      const first = Math.min(anchor.current, index), last = Math.max(anchor.current, index);
      setSelected(matches.flatMap((item, i) => i >= first && i <= last && !item.issue ? [i] : []));
    } else {
      anchor.current = index;
      setSelected(old => event.ctrlKey || event.metaKey
        ? old.includes(index) ? old.filter(i => i !== index) : [...old, index] : [index]);
    }
  };
  const append = (indices: number[]) => {
    if (disabled || !indices.length || indices.length > available) return;
    const rows = [...indices].sort((a, b) => a - b).map(i => matches[i]).filter(item => item && !item.issue).map(item => item.row);
    if (rows.length) { onAppend(rows); setSelected([]); anchor.current = -1; }
  };
  return <section className="vtc-replace-pane" aria-label="固件变量">
    <div className="vtc-replace-tools">
      <strong className={activeFirmware && 'vtc-active-firmware'} title={activeFirmware?.title}>{activeFirmware?.name || '未选择固件'}</strong>
      <ResourceButton controller={controller} resourceType="firmware" action="open">选择固件…</ResourceButton>
      {firmwareId && <button disabled={disabled} onClick={() => void controller.selectFirmware(firmwareId, true, null, modelId)}>重新解析</button>}
      <div className="vtc-replace-search">
        <input type="search" aria-label="搜索固件变量" placeholder="搜索变量名或数据类型" title="多个关键词用空格分隔"
          disabled={!firmwareId} value={query} onChange={event => search(event.target.value)}/>
        <ClearSearch value={query} onClear={() => search('')} />
      </div>
      <span>{loading ? '搜索中…' : selected.length > available ? '还可加入 ' + available + ' 条'
        : selected.length ? '已选 ' + selected.length + ' 项' : total + ' 项'}</span>
      <button disabled={disabled || !selected.length || selected.length > available} onClick={() => append(selected)}>加入所选变量</button>
    </div>
    <div className="vtc-replace-scroll" aria-busy={loading}>
      <MemoryGrid name="遥测替换变量" columns={[['变量', 172], ['地址 HEX', 120], ['数据类型', 122], ['长度（字节）', 120], ['状态', 98]]}>
        {matches.map(({ row, issue }, index) => <tr key={index} aria-selected={selected.includes(index)}
          aria-disabled={!!issue} onClick={event => select(index, event)}
          onDoubleClick={() => append([index])}>
          <td title={row.variable}>{highlight(row.variable ?? '')}</td><td><code>{highlight(row.address)}</code></td>
          <td title={row.dataType}>{highlight(row.dataType ?? '')}</td><td>{highlight(row.length)}</td><td>{issue || '可读'}</td>
        </tr>)}
      </MemoryGrid>
      {!matches.length && <div className="vtc-replace-empty" role="status">
        {error || (!firmwareId ? '请选择固件，或在下方添加空白条目。' : !query.trim() ? '输入关键词搜索固件变量。'
          : loading ? '正在检索…' : '没有匹配的变量。')}
        {error && <button onClick={() => { setOffset(0); setRetry(n => n + 1); }}>重试</button>}
      </div>}
      {next != null && <button className="vtc-replace-more" disabled={loading} onClick={() => setOffset(next)}>继续加载（{matches.length} / {total}）</button>}
    </div>
  </section>;
}

function ReplacementRows({ controller, state }: Props) {
  const [rows, setRows] = useState<Entry[]>(() => {
    const seed = state.specialSnapshot?.rows;
    return seed && state.values[replacementName] && compileReplacement(seed).hex === state.values[replacementName]
      ? seed.map((row, index) => ({ ...row, id: index + 1 })) : [];
  });
  const [ratio, setRatio] = useState(46);
  const [selected, setSelected] = useState<number>();
  const serial = useRef(rows.length);
  const focus = useRef<number>();
  const table = useRef<HTMLDivElement>(null);
  const hadInput = useRef(false);
  const encoded = useMemo(() => compileReplacement(rows), [rows]);
  const stored = state.values[replacementName];
  const disabled = !!state.busy || !!state.modal;
  const firmwareKey = JSON.stringify([state.firmwareId, state.firmwareInfo?.version, state.firmwareParseRevision]);
  const previousFirmware = useRef({ id: state.firmwareId, version: state.firmwareInfo?.version });

  useLayoutEffect(() => {
    const current = controller.getSnapshot();
    if (current.modelId !== state.modelId || current.commandId !== state.commandId || current.protocol?.resourceId !== state.protocol?.resourceId) return;
    const previous = previousFirmware.current;
    previousFirmware.current = { id: state.firmwareId, version: state.firmwareInfo?.version };
    if (previous.id && (previous.id !== state.firmwareId || previous.version !== state.firmwareInfo?.version)
        && rows.some(row => row.variable)) {
      focus.current = undefined;
      setSelected(undefined);
      setRows(retainManualReplacements(rows));
      controller.patch({ preview: undefined, notice: '固件已更换，请重新添加遥测替换变量。' });
      return;
    }
    const cleared = hadInput.current && stored === undefined;
    hadInput.current = stored !== undefined;
    if (cleared && rows.length) { setRows([]); setSelected(undefined); return; }
    if (encoded.hex) {
      controller.patch({ specialSnapshot: { revision: '', rows: rows.map(({ id, ...row }) => row) } });
    } else if (current.specialSnapshot) controller.patch({ specialSnapshot: undefined });
    if (stored !== encoded.hex && (rows.length || stored !== undefined)) controller.setValue(replacementName, encoded.hex);
  }, [controller, stored, state.modelId, state.commandId, state.protocol?.resourceId, firmwareKey, encoded.hex, rows]);

  useLayoutEffect(() => {
    if (focus.current == null) return;
    const index = rows.findIndex(row => row.id === focus.current);
    focus.current = undefined;
    if (index < 0) return;
    const row = table.current?.querySelectorAll('tbody tr')[index];
    row?.scrollIntoView({ block: 'nearest' });
    row?.querySelectorAll('input')[rows[index].variable ? 2 : 0]?.focus();
  }, [rows]);
  const append = (items: ReplacementRow[]) => {
    if (!items.length || items.length + rows.length > 255 || disabled) return;
    const added = items.map(row => ({ ...row, id: ++serial.current }));
    const target = added[0];
    setRows([...rows, ...added]); setSelected(target.id); focus.current = target.id;
  };
  const remove = () => {
    const index = rows.findIndex(row => row.id === selected);
    if (index < 0) return;
    const kept = removeReplacementRow(rows, index);
    const next = kept[Math.min(index, kept.length - 1)]?.id;
    setRows(kept); setSelected(next); focus.current = next;
  };
  const update = (index: number, patch: Partial<ReplacementRow>) =>
    setRows(rows.map((row, i) => i === index ? { ...row, ...patch } : row));
  const invalid = encoded.parts.findIndex(item => item.error);
  return <section className="vtc-replace" aria-label="遥测替换" style={{ gridTemplateRows: ratio + 'fr 8px ' + (100 - ratio) + 'fr' }}>
    <style>{styles}</style>
    <FirmwareSymbols key={firmwareKey} controller={controller} state={state} available={255 - rows.length} onAppend={append}/>
    <MemorySplitter ratio={ratio} onChange={setRatio}/>
    <section className="vtc-replace-pane" aria-label="替换条目">
      <div className="vtc-replace-tools">
        <strong>替换条目</strong>
        <span className="vtc-replace-alert" role="status">{invalid >= 0 ? '第 ' + (invalid + 1) + ' 条 · ' + encoded.parts[invalid].error : ''}</span>
        <span>{rows.length} / 255 条</span>
        <button disabled={disabled || rows.length >= 255} onClick={() => append([{ address: '', length: '6', offset: '' }])}>添加空白条目</button>
        <button disabled={disabled || selected === undefined} onClick={remove}>移除</button>
      </div>
      <div className="vtc-replace-scroll" ref={table}>
        <MemoryGrid name="遥测替换条目" columns={[['变量', 160], ['地址 HEX', 120], ['数据类型', 114], ['长度（字节）', 120], ['包 4 中的偏移', 140]]}>
          {rows.map((row, index) => {
            const part = encoded.parts[index], label = '第 ' + (index + 1) + ' 条';
            return <tr key={row.id} aria-selected={row.id === selected} onClick={() => setSelected(row.id)} onFocus={() => setSelected(row.id)}>
              <td title={row.variable || '手工'}>{row.variable || '手工'}</td>
              <td><input aria-label={label + '地址'} disabled={disabled} spellCheck={false} value={row.address}
                placeholder="输入 HEX" onChange={event => update(index, { address: event.target.value })}/></td>
              <td title={row.dataType}>{row.dataType || '—'}</td>
              <td><input aria-label={label + '长度'} disabled={disabled} value={row.length} onChange={event => update(index, { length: event.target.value })}/></td>
              <td><input aria-label={label + '包 4 偏移'} disabled={disabled} value={row.offset}
                title={index ? '留空自动接续上一条。' : '首条偏移支持正负值。'}
                placeholder={part.automatic ? part.offset === undefined ? '无法接续' : '自动 ' + part.offset : '手动填写'}
                onChange={event => update(index, { offset: event.target.value })}/></td>
            </tr>;
          })}
        </MemoryGrid>
        {!rows.length && <div className="vtc-replace-empty">暂无替换条目</div>}
      </div>
    </section>
  </section>;
}
