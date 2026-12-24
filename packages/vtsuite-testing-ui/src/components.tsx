import React, { useEffect, useRef, type ReactNode } from 'react';
import { formatDuration } from './duration.js';
import { asJson, evidenceIdentity, localTime, statusLabels, statusTone, textOf, type Call, type FrozenCommand, type Json } from './model.js';

export function Mark() {
  return <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
    <path d="M7 3.5h8l4 4v13H5v-17h2Zm7 0v5h5M8 12h2m2 0h4m-8 4h2m2 0h4"/>
  </svg>;
}
export function MonitorMark() {
  return <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
    <rect x="3" y="4" width="18" height="13" rx="2"/>
    <path d="M7 11.5h2.5l1.6-3.2 2.2 5.2 1.5-2H17M8 20h8M12 17v3"/>
  </svg>;
}
export function Status({ value, highlight }: { value?: string; highlight?(text: string): ReactNode }) {
  if (!value) return <span className="vt-test-dash">—</span>;
  return <span className="vt-test-status" data-tone={statusTone(value)}><i/>{highlight?.(statusLabels[value] ?? value) ?? statusLabels[value] ?? value}</span>;
}
export function Empty({ title, children, actions }: { title: string; children?: ReactNode; actions?: ReactNode }) {
  return <div className="vt-test-empty"><Mark/><strong>{title}</strong>{children && <p>{children}</p>}{actions && <div className="vt-test-actions">{actions}</div>}</div>;
}
export function Dialog({ title, children, actions, close, wide, className, nonModal }: {
  title: string; children: ReactNode; actions: ReactNode; close(): void; wide?: boolean; className?: string; nonModal?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = React.useId();
  useEffect(() => {
    const dialog = ref.current!;
    if (nonModal) dialog.show();
    else dialog.showModal();
    return () => { if (dialog.open) dialog.close(); };
  }, [nonModal]);
  useEffect(() => {
    if (!nonModal) return;
    const outside = (event: PointerEvent) => { if (!event.composedPath().includes(ref.current!)) close(); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [nonModal, close]);
  return <dialog ref={ref} className={'vt-test-dialog' + (wide ? ' vt-test-dialog-wide' : '') + (className ? ' ' + className : '')} aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); close(); }}>
    <header><h2 id={titleId}>{title}</h2><button className="vt-test-icon" aria-label="关闭" onClick={close}>×</button></header>
    <div className="vt-test-dialog-body">{children}</div>
    <footer>{actions}</footer>
  </dialog>;
}
export function SelectField({ label, value, options, onChange, disabled }: {
  label: string; value: string; options: [string, string][]; onChange(value: string): void; disabled?: boolean;
}) {
  return <label className="vt-test-field"><span>{label}</span><select value={value} onChange={event => onChange(event.target.value)} disabled={disabled}>
    {!options.some(([key]) => key === value) && <option value={value}>{value || '请选择'}</option>}
    {options.map(([key, text]) => <option key={key} value={key}>{text}</option>)}
  </select></label>;
}
export function TextField({ label, value, onChange, onBlur, placeholder, suggestions, multiline }: {
  label: string; value: string; onChange(value: string): void; onBlur?(value: string): void; placeholder?: string; suggestions?: string[]; multiline?: boolean;
}) {
  const listId = React.useId();
  return <label className="vt-test-field"><span>{label}</span>{multiline
    ? <textarea value={value} placeholder={placeholder} onChange={event => onChange(event.target.value)}/>
    : <input list={suggestions?.length ? listId : undefined} value={value} placeholder={placeholder} onChange={event => onChange(event.target.value)} onBlur={onBlur ? event => onBlur(event.target.value) : undefined}/>}
    {!!suggestions?.length && <datalist id={listId}>{Array.from(new Set(suggestions)).slice(0, 1000).map(item => <option key={item} value={item}/>)}</datalist>}
  </label>;
}
export function NumberField({ label, value, minimum, onChange, optional, step = 1 }: {
  label: string; value?: number; minimum?: number; onChange(value: number | undefined): void; optional?: boolean; step?: number;
}) {
  return <label className="vt-test-field"><span>{label}</span><input type="number" step={step} min={minimum} value={value ?? (optional ? '' : 0)}
    onChange={event => {
      if (!event.target.value) { onChange(optional ? undefined : 0); return; }
      const parsed = event.target.valueAsNumber;
      if (Number.isFinite(parsed)) onChange(parsed);
    }}/></label>;
}
export function frozenInterfaceName(command: FrozenCommand) {
  const endpoint = command.interface_snapshot;
  const name = endpoint?.interfaceName || endpoint?.endpointName;
  return typeof name === 'string' ? name : '已固化接口';
}

export function CommandBytes({ commands }: { commands: FrozenCommand[] }) {
  if (!commands.length) return <p className="vt-test-muted">所选步骤无需发令。</p>;
  return <ol className="vt-launch-commands" aria-label="本次指令和各自目标">
    {commands.map((command, index) => {
      const endpoint = command.interface_snapshot;
      const channel = frozenInterfaceName(command);
      const address = endpoint?.host && endpoint.port ? String(endpoint.host) + ':' + String(endpoint.port) : endpoint?.host;
      const wire = command.wire_hex || '';
      const payload = command.command_payload_hex || '';
      return <li key={index}>
        <span className="vt-launch-ordinal">{index + 1}</span>
        <strong>{command.command_id || '指令'}</strong>
        <span className="vt-launch-endpoint">
          <span>{channel}</span><span>{String(address || '未指定地址')}</span>
        </span>
        {(wire || payload) && <details>
          <summary aria-label={'查看第 ' + (index + 1) + ' 条指令字节'}>HEX</summary>
          <code>{wire || payload}</code>
          {wire && payload && wire.toUpperCase() !== payload.toUpperCase() &&
            <><small>指令载荷</small><code>{payload}</code></>}
        </details>}
      </li>;
    })}
  </ol>;
}
export function FeedbackList({ items, tone }: { items: unknown[]; tone: 'bad' | 'warn' }) {
  return <ul className="vt-test-feedback-list" data-tone={tone}>{items.map((item, index) => {
    const data = asJson(item);
    const step = data.step_id ?? data.stepId;
    return <li key={index}>{typeof step === 'string' && <code>{step} </code>}{textOf(item) || '无说明'}</li>;
  })}</ul>;
}
export function EvidenceTable({ value }: { value: unknown }) {
  const evidence = evidenceRows(value);
  if (!evidence.length) return <p className="vt-test-muted">该步骤暂无逐帧证据。</p>;
  return <div className="vt-test-table-scroll"><table className="vt-test-table">
    <thead><tr><th>遥测 / 判据</th><th>当前值</th><th>目标</th><th>帧号</th><th>时间 / 时龄</th><th>进展 / 原因</th></tr></thead>
    <tbody>{evidence.map((entry, index) => {
      const sample = asJson(entry.referenced_sample ?? entry.sample ?? entry.frame);
      const time = entry.timestampUtc ?? entry.receiveTimeUtc ?? sample.timestampUtc ?? timestampFromNs(sample.receive_time_ns ?? entry.receive_time_ns);
      const age = sample.age_ms ?? entry.ageMs ?? entry.age_ms ?? sample.ageMs;
      const identity = evidenceIdentity(entry);
      return <tr key={index}>
        <td>{textOf(entry.name ?? entry.reference ?? entry.telemetryId ?? entry.telemetry_id ?? entry.telemetry_ref ?? entry.expression) || '—'}
          <small>{[identity.sourceId, identity.packetId].filter(Boolean).join(' / ')}</small></td>
        <td>{textOf(sample.value ?? entry.value ?? entry.actual ?? entry.currentValue) || '—'}
          {typeof (sample.raw ?? entry.raw) === 'string' && <small>原码 <code>{textOf(sample.raw ?? entry.raw)}</code></small>}</td>
        <td>{textOf(entry.target ?? entry.expected ?? entry.targetValue) || '—'}</td>
        <td>{textOf(sample.frame_sequence ?? entry.frameSequence ?? entry.frame_sequence ?? entry.frameSeq ?? entry.sequence ?? entry.seq ?? sample.sequence ?? sample.seq) || '—'}</td>
        <td>{localTime(typeof time === 'string' ? time : undefined)}{age != null && <small>{formatDuration(age)}</small>}</td>
        <td>{reasonText(entry)}</td>
      </tr>;
    })}</tbody>
  </table></div>;
}
export function timestampFromNs(value: unknown) {
  if (typeof value !== 'string' || !/^\d+$/.test(value) || value === '0') return undefined;
  const milliseconds = Number(BigInt(value) / 1_000_000n);
  const date = new Date(milliseconds);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}
export function reasonText(row: Json) {
  const name = textOf(row.reason ?? row.code ?? row.status);
  if (name === 'STALE') return '数据过期' + (row.max_age_ms != null ? '（上限 ' + formatDuration(row.max_age_ms) + '）' : '');
  if (name === 'HISTORY_MISSING') return '缺少历史样本（当前 ' + textOf(row.available_samples) + ' / ' + textOf(row.required_samples) + ' 条）';
  if (name === 'WAITING_STABILITY') return '持续满足 ' + formatDuration(row.elapsedMs) + ' / ' + formatDuration(row.requiredMs);
  if (name === 'WAITING_DELAY') return '等待延时，剩余 ' + formatDuration(row.remainingMs);
  if (name === 'WAITING_COMMAND') return '等待匹配指令（' + textOf(row.matchedCount) + ' / ' + textOf(row.expectedCount) + '）';
  if (name === 'ANCHOR_UNAVAILABLE') return '等待 ' + textOf(row.anchor) + ' 锚点';
  return textOf(row.message ?? row.detail) || ({
    NOT_RECEIVED: '未接收', INVALID_QUALITY: '解码质量无效', BEFORE_WATERLINE: '等待发令后的新样本',
    WAITING_FOR_COUNTER_SAMPLE: '等待基线后的新计数样本', BASELINE_MISSING: '发令前基线缺失', ENUM_VALUE_INVALID: '枚举值无效', RAW_UNAVAILABLE: '无法读取原码',
    READY: '样本可用', CONDITION_UNMET: '条件未满足', UNBOUND: '遥测未绑定', COUNTER_INPUT_INVALID: '计数器输入无效',
  } as Record<string, string>)[name] || name || '—';
}
export function evidenceRows(value: unknown): Json[] {
  if (typeof value === 'string' && value) return [{ message: value }];
  if (Array.isArray(value)) return value.flatMap(evidenceRows);
  const entry = asJson(value);
  if (!Object.keys(entry).length) return [];
  const nested = entry.diagnostics ?? entry.observations ?? entry.references ?? entry.predicates ?? entry.atoms;
  return Array.isArray(nested) && nested.length ? nested.flatMap(evidenceRows) : [entry];
}
export async function uploadBytes(file: File) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(binary);
}
export function saveDownload(fileName: string, mimeType: string, parts: BlobPart[]) {
  const link = document.createElement('a');
  const url = URL.createObjectURL(new Blob(parts, { type: mimeType }));
  link.href = url;
  link.download = fileName;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export async function downloadRecord(call: Call, runId: string, format: 'Csv' | 'Xlsx' | 'Docx') {
  const result = await call<{ downloadId: string; name: string; mimeType: string; path?: string }>('test.record.export' + format, { runId });
  if (!result.downloadId) return result.path;
  const bytes: ArrayBuffer[] = [];
  let offset = 0;
  do {
    const chunk = await call<{ base64: string; nextOffset?: number }>('test.record.exportChunk', { downloadId: result.downloadId, offset });
    const data = Uint8Array.from(atob(chunk.base64), char => char.charCodeAt(0));
    bytes.push(data.buffer);
    if (chunk.nextOffset == null) break;
    if (chunk.nextOffset <= offset) throw new Error('导出文件分段游标无效。');
    offset = chunk.nextOffset;
  } while (true);
  saveDownload(result.name, result.mimeType, bytes);
  return result.path;
}
