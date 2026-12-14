import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { TcState, TelecommandController } from './controller.js';
import { compileReplacement, replacementName, type ReplacementRow } from './telemetry-replacement.js';
import styles from './parameter-injection.css';

interface Props { controller: TelecommandController; state: TcState }
export function TelemetryReplacement({ controller, state }: Props) {
  const key = JSON.stringify([state.modelId, state.protocol?.resourceId, state.protocol?.version, state.commandId]);
  return <ReplacementRows key={key} controller={controller} state={state}/>;
}

function ReplacementRows({ controller, state }: Props) {
  const [rows, setRows] = useState<(ReplacementRow & { id: number })[]>(() => {
    const seed = state.specialSnapshot?.rows;
    return seed && state.values[replacementName] && compileReplacement(seed).hex === state.values[replacementName]
      ? seed.map((row, index) => ({ ...row, id: index + 1 })) : [];
  });
  const id = useRef(rows.length), hadInput = useRef(false);
  const encoded = useMemo(() => compileReplacement(rows), [rows]);
  const stored = state.values[replacementName];
  const disabled = !!state.busy || !!state.modal;
  useLayoutEffect(() => {
    const current = controller.getSnapshot();
    if (current.modelId !== state.modelId || current.commandId !== state.commandId || current.protocol?.resourceId !== state.protocol?.resourceId) return;
    const cleared = hadInput.current && stored === undefined;
    hadInput.current = stored !== undefined;
    if (cleared && rows.length) { setRows([]); return; }
    if (encoded.hex) {
      controller.patch({ specialSnapshot: { revision: '', rows: rows.map(({ address, length, offset }) => ({ address, length, offset })) } });
    } else if (current.specialSnapshot) controller.patch({ specialSnapshot: undefined });
    if (stored !== encoded.hex && (rows.length || stored !== undefined)) controller.setValue(replacementName, encoded.hex);
  }, [controller, stored, state.modelId, state.commandId, state.protocol?.resourceId, encoded.hex, rows]);

  const update = (index: number, patch: Partial<ReplacementRow>) =>
    setRows(rows.map((row, i) => i === index ? { ...row, ...patch } : row));
  const remove = (index: number) => {
    const remaining = rows.filter((_, i) => i !== index);
    // If an automatic row becomes first, keep the previously displayed offset as a manual start.
    if (index === 0 && remaining.length && encoded.parts[1].automatic) {
      remaining[0] = { ...remaining[0], offset: String(encoded.parts[1].offset ?? '') };
    }
    setRows(remaining);
  };
  return <section className="vtc-pt" aria-label="遥测替换">
    <style>{styles}</style>
    <div className="vtc-pt-bar">
      <strong>遥测替换 · {rows.length} / 255</strong>
      <span>首条填写偏移，后续留空自动接续</span>
      <button disabled={disabled || rows.length >= 255} onClick={() => setRows([...rows, { id: ++id.current, address: '', length: '6', offset: '' }])}>添加条目</button>
      {rows.length > 0 && <button disabled={disabled} onClick={() => setRows([])}>清空</button>}
    </div>
    {rows.length > 0 && <div className="vtc-pt-scroll" style={{ maxHeight: '40vh' }}>
      <table>
        <thead><tr><th>序号</th><th>地址 HEX</th><th>长度（字节）</th><th>包 4 偏移</th><th>条目 HEX</th><th/></tr></thead>
        <tbody>{rows.map((row, index) => {
          const result = encoded.parts[index], label = '第 ' + (index + 1) + ' 条';
          return <tr key={row.id}>
            <td>{index + 1}</td>
            <td><input aria-label={label + '地址'} autoFocus disabled={disabled} spellCheck={false} value={row.address} onChange={event => update(index, { address: event.target.value })}/></td>
            <td><input aria-label={label + '长度'} disabled={disabled} value={row.length} onChange={event => update(index, { length: event.target.value })}/></td>
            <td><input aria-label={label + '包 4 偏移'} disabled={disabled} value={row.offset}
              placeholder={result.automatic ? result.offset === undefined ? '无法接续' : '自动 ' + result.offset : '手动填写'}
              onChange={event => update(index, { offset: event.target.value })}/></td>
            <td>{result.error ? <span className="vtc-form-error">{result.error}</span> : <code>{result.hex}</code>}</td>
            <td><button disabled={disabled} aria-label={'移除' + label} onClick={() => remove(index)}>移除</button></td>
          </tr>;
        })}</tbody>
      </table>
    </div>}
  </section>;
}
