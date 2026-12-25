import { FirmwareSearchField, useFirmwareSearch } from './firmware-search.js';
import { useSearchHighlight } from '../../vtsuite-library-ui/src/search-highlight.js';
import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { TcState, TelecommandController } from './controller.js';
import { MemoryGrid, MemorySplitter } from './memory-grid.js';
import { ResourceButton, useCurrentFirmware } from './shared-controls.js';
import { compileReplacement, replacementName, type ReplacementRow } from './telemetry-replacement.js';
import { removeReplacementRow, replacementSymbol, retainManualReplacements } from './telemetry-replacement-symbols.js';
import styles from './telemetry-replacement.css';

interface Props {
  controller: TelecommandController;
  state: TcState;
  title?: string;
  headerExtra?: React.ReactNode;
}
type Entry = ReplacementRow & { id: number };
type SymbolResult = ReturnType<typeof replacementSymbol>;

export function TelemetryReplacement({ controller, state, title, headerExtra }: Props) {
  const key = JSON.stringify([state.modelId, state.protocol?.resourceId, state.protocol?.version, state.commandId, state.reedit?.hash]);
  return <ReplacementRows key={key} controller={controller} state={state} title={title} headerExtra={headerExtra}/>;
}

function FirmwareSymbols({ controller, state, available, onAppend, title, headerExtra }: Props & {
  available: number; onAppend(rows: ReplacementRow[]): void;
}) {
  const [query, setQuery] = useState('');
  const highlight = useSearchHighlight(query);
  const [matches, setMatches] = useState<SymbolResult[]>([]);
  const [total, setTotal] = useState(0);
  const [next, setNext] = useState<number>();
  const [selected, setSelected] = useState<number[]>([]);
  const anchor = useRef(-1);
  const { firmwareId, modelId } = state;
  const activeFirmware = useCurrentFirmware(controller, state);
  const disabled = !!state.busy || !!state.modal;
  const { search, loading, error } = useFirmwareSearch(controller, state, undefined, {
    clear() {
      setQuery(''); setMatches([]); setTotal(0); setNext(undefined);
      setSelected([]); anchor.current = -1;
    },
    page({ query, offset, symbols, total, nextOffset }) {
      const results = symbols.map(replacementSymbol);
      setQuery(query); setMatches(previous => offset ? [...previous, ...results] : results);
      setTotal(total); setNext(nextOffset);
    },
  });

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
      <strong title={title || '固件变量'}>{title || '固件变量'}</strong>
      <div className="vtc-replace-search">
        <FirmwareSearchField key={search.key} search={search} label="搜索固件变量" disabled={!firmwareId}/>
      </div>
      <div className="vtc-replace-source">
        <ResourceButton controller={controller} resourceType="firmware" action="open">
          <span className={activeFirmware && 'vtc-active-firmware'} title={activeFirmware?.title || '选择固件'}>{activeFirmware?.name || '选择固件…'}</span>
          <span aria-hidden="true">▾</span>
        </ResourceButton>
      </div>
      {firmwareId && <button title="重新解析" aria-label="重新解析" disabled={disabled} onClick={() => void controller.selectFirmware(firmwareId, true, null, modelId)}><span className="vtc-tool-detail">重新</span>解析</button>}
      <span className="vtc-replace-count">{loading ? '搜索中…' : selected.length > available ? '还可加入 ' + available + ' 条'
        : selected.length ? '已选 ' + selected.length + ' 项' : total + ' 项'}</span>
      <button aria-label="加入所选变量" title="加入所选变量" disabled={disabled || !selected.length || selected.length > available} onClick={() => append(selected)}>加入<span className="vtc-tool-detail">所选变量</span></button>
      {headerExtra}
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
      {(!matches.length || error) && <div className="vtc-replace-empty" role="status">
        {error || (!firmwareId ? '请选择固件，或在下方添加空白条目。' : loading ? '正在检索…'
          : !query ? '输入关键词搜索固件变量。' : '没有匹配的变量。')}
        {error && <button onClick={() => void search.submit(next)}>重试</button>}
      </div>}
      {next != null && !error && <button className="vtc-replace-more" disabled={loading} onClick={() => void search.submit(next)}>继续加载（{matches.length} / {total}）</button>}
    </div>
  </section>;
}

function ReplacementRows({ controller, state, title, headerExtra }: Props) {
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
  const issue = invalid >= 0 ? '第 ' + (invalid + 1) + ' 条 · ' + encoded.parts[invalid].error : '';
  return <section className="vtc-replace" aria-label="遥测替换" style={{ gridTemplateRows: ratio + 'fr 8px ' + (100 - ratio) + 'fr' }}>
    <style>{styles}</style>
    <FirmwareSymbols key={firmwareKey} controller={controller} state={state} available={255 - rows.length} onAppend={append}
      title={title} headerExtra={headerExtra}/>
    <MemorySplitter ratio={ratio} onChange={setRatio}/>
    <section className="vtc-replace-pane" aria-label="替换条目">
      <div className="vtc-replace-tools">
        <strong>替换条目</strong>
        <span className="vtc-replace-alert" role="status" title={issue}>{issue}</span>
        <span>{rows.length} / 255 条</span>
        <button aria-label="添加空白条目" title="添加空白条目" disabled={disabled || rows.length >= 255} onClick={() => append([{ address: '', length: '6', offset: '' }])}>添加<span className="vtc-tool-detail">空白条目</span></button>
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
