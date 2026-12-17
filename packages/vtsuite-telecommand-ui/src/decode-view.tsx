import { TableHead } from './catalog-head.js';
import { displayBinName, displayCommandCode } from './bin-identity.js';
import React from 'react';
import type { TcResult } from './remote.js';
import { hasUniqueDecodedMatch } from './workspace-actions.js';
import type { TcState, TelecommandController } from './controller.js';
import type { SpecialDecode } from './special-decode.js';
import { compileReplacement } from './telemetry-replacement.js';

type Cell = string | number;
interface Detail { title?: string; headers: string[]; rows: Cell[][] }
const textOf = (value: unknown): string => value && typeof value === 'object'
  ? Object.entries(value).map(([name, item]) => name + ' = ' + textOf(item)).join('，') : String(value ?? '—');

function detailFor(match: Record<string, any>): Detail {
  const special: SpecialDecode | undefined = match.special;
  if (special?.verified && special.items) {
    return { title: '参数注入', headers: ['编码', '参数名称', '类型', '本次值', '单位'], rows: special.items.map(({ field, value }) => {
      const meaning = field.options.find(item => item.value === value)?.label;
      return [field.code, field.name, field.type + (field.little ? ' LE' : ''), meaning ? value + '（' + meaning + '）' : value, field.unit || '—'];
    }) };
  }
  if (special?.verified && special.rows) {
    const parts = compileReplacement(special.rows).parts;
    return { title: '遥测替换', headers: ['序号', '地址 HEX', '长度（字节）', '包 4 偏移'],
      rows: special.rows.map((row, i) => [i + 1, row.address, row.length, parts[i].offset ?? row.offset]) };
  }
  const blocks = match.parameters?.__vtc_memory_blocks;
  if (blocks) return { title: '内存写入', headers: ['序号', '地址 HEX', '数据 HEX'],
    rows: blocks.map((row: any, i: number) => [i + 1, row.address, row.data]) };
  const cells = match.parameters?.__vtc_memory_cells;
  if (cells?.length) {
    const names = Object.keys(cells[0]);
    return { title: '内存单元', headers: ['序号', ...names], rows: cells.map((row: any, i: number) => [i + 1, ...names.map(name => textOf(row[name]))]) };
  }
  const generator = String(match.generator_type ?? '').toLowerCase();
  return { title: special ? special.kind === 'parameter_injection' ? '参数注入' : '遥测替换' :
    generator.includes('memory_dump') ? '内存下卸' : generator.includes('memory_write') ? '内存写入' : undefined,
    headers: ['参数', '参数值（对查含义）', '备注'],
    rows: (match.businessRows ?? []).map((row: any) => [row.name, textOf(row.value), row.remark || '—']) };
}

export function DecodeView({ value, rawHex, onCopy, onEdit, hideHex, heading, commandCode }: {
  commandCode?(id: string): string;
  value?: TcResult; rawHex?: string; onCopy?(value: string): void; onEdit?(): void; hideHex?: boolean; heading?: React.ReactNode;
}) {
  if (!value) return <div className="vtc-empty-note">尚未解析。</div>;
  if (value.records?.length) return <div className="vtc-decoded">{value.records.map((record: any, i: number) => <section className="vtc-decode-record" key={i}><header><strong>{record.name}</strong></header><DecodeView value={{ status: 'OK', decoded: record.decoded }} rawHex={record.decoded?.hex} onCopy={onCopy} commandCode={commandCode}/></section>)}</div>;
  const decoded = value.decoded;
  if (!decoded) return <div className="vtc-empty-note">{value.message ?? '尚未解析此 BIN。'}</div>;
  const matches: Record<string, any>[] = decoded.matches ?? [];
  const unique = hasUniqueDecodedMatch(decoded) && matches[0].reencoded_exact !== false && (!matches[0].special || matches[0].special.verified);
  const tables = matches.map(detailFor);
  const copyResult = unique ? (tables[0].title ? [matches[0].command_name || matches[0].name || tables[0].title,
    ...[tables[0].headers, ...tables[0].rows].map(cells => cells.join('\t'))].join('\n') : String(matches[0].clipboardText ?? '')) : '';
  return <section className="vtc-decoded" aria-label="指令解析结果">
    <header>{heading ?? <strong>匹配结果</strong>}{matches.length > 1 && <span>多个候选，请确认 · 已停用重新编辑</span>}
      {unique && <button className="vtc-copy-decode" onClick={() => onCopy?.(copyResult)}>复制解析结果</button>}
      {unique && onEdit && <button onClick={onEdit}>重新编辑</button>}
    </header>
    {decoded.error_message && <p role="alert">{decoded.error_message}</p>}
    {matches.map((match, i) => <section className="vtc-decode-match" key={i}>
      <h3>{!heading && <span className="vtc-decode-protocol">遥控协议：{decoded.protocolName || '—'}</span>}
        <strong>{match.name ?? match.command_name ?? '候选 ' + (i + 1)}</strong>
        {match.command_id && <code title={match.command_id}>{commandCode?.(match.command_id) ?? match.command_id}</code>}{tables[i].title && <span>{tables[i].title}</span>}
        {match.special?.source === 'snapshot' && <small>生成快照</small>}
      </h3>
      {match.special?.issue && <p role="alert">{match.special.issue}</p>}
      {tables[i].rows.length > 0 && <div className="vtc-local-table-scroll"><table><TableHead name="decode" titles={tables[i].headers}/>
        <tbody>{tables[i].rows.map((cells, j) => <tr key={j}>{cells.map((cell, k) => <td key={k}>{cell}</td>)}</tr>)}</tbody></table></div>}
    </section>)}
    {!matches.length && !decoded.error_message && <p className="vtc-empty-note">协议中没有找到能够解释此报文的候选指令。</p>}
    {!unique && decoded.diagnostics?.length > 0 && !decoded.error_message && <div role="alert">{decoded.diagnostics.map((item: any, i: number) => <p key={i}>{item.message ?? item.text ?? '报文校验未通过'}</p>)}</div>}
    {!hideHex && <details className="vtc-raw-hex"><summary>原始 HEX {rawHex ? `（${String(rawHex).trim().split(/\s+/).filter(Boolean).length} 字节）` : ''}</summary><div><pre>{rawHex ?? decoded.hex ?? '尚无原始字节'}</pre><button disabled={!rawHex && !decoded.hex} onClick={() => onCopy?.(rawHex ?? decoded.hex ?? '')}>复制 HEX</button></div></details>}
  </section>;
}

export function InspectionPanel({ controller, state }: { controller: TelecommandController; state: TcState }) {
  const row = state.pending.find(item => item.key === state.inspectedPending);
  const generated = row?.source.kind === 'command';
  const hash = generated ? row.hash : state.binVerifiedHash;
  const name = row?.name ?? (state.binSettings.commandName || state.binInfo?.file?.name);
  const data = generated ? undefined : state.binHex;
  if (!name || (!generated && !state.binInfo)) return null;
  const stale = !generated && state.binHexStale;
  const changed = !generated && hash && state.binSettings.catalogHash && state.binSettings.catalogHash !== hash;
  const blocked = !!state.busy || (!!state.modal && state.modal.kind !== 'inspection');
  const invalid = state.dirty || state.externalChange || state.protocol?.version !== state.decoded?.protocolVersion ||
    state.protocol?.resourceId !== state.decoded?.protocolResourceId;
  const hex = data?.hex ?? state.decoded?.hex;
  const node = row?.controlNode ?? (!generated && state.binSettings.vtcNode);
  const title = [name, !generated && state.binInfo?.file?.path, hash && 'SHA-256 ' + hash].filter(Boolean).join(' · ');
  const heading = <>
      <strong title={title}>{row ? '待发区' : '指令工作集'} · {generated ? name : displayBinName(name)}</strong>
      <span>{node ? node + ' · ' + (row?.interfaceName || '主控源包') : row?.interfaceName || ((row?.target ?? state.binSettings.targetType) === 'dynamics' ? '动力学指令' : '标准指令')} · {row?.size ?? data?.totalBytes ?? state.binInfo?.file?.size} 字节</span>
  </>;
  const ready = !!state.decoded && !invalid && !stale;
  return <section className="vtc-inspection" data-origin={row ? 'pending' : 'catalog'} aria-label="指令解析" key={state.inspectedPending ?? state.binId}>
    {(!ready || state.decoded?.records || !state.decoded?.decoded) && <header>{heading}</header>}
    {changed && <p className="vtc-form-error">{node ? '文件内容与主控索引不一致，请核对来源后重新加载。' : '文件内容与登记时不一致，请核对后重新编辑保存。'}</p>}
    {stale ? <span>文件已变化，请重新预览。</span> : <>
      {ready ? <DecodeView value={state.decoded} heading={heading} hideHex onCopy={value => void controller.copy(value)}
        commandCode={id => displayCommandCode(id,
          state.protocolDraft?.commands.find(c => c.command_id === id)?.metadata?.sunwise_control?.node)}
        onEdit={node || blocked || changed || !hash ? undefined : () => void controller.reeditDecoded()}/> :
        !blocked && !state.error && !!state.protocol && <p>请确认协议已保存，重新反解指令。</p>}
      {hex && <details className="vtc-raw-hex" open={!state.decoded || invalid}><summary>原始 HEX</summary>
        <div><pre>{hex}</pre>
          {data && data.totalBytes > 4096 && <>
            <span>{data.offset}–{data.offset + data.length} / {data.totalBytes} 字节</span>
            <button disabled={blocked || !data.offset} onClick={() => void controller.readBin(Math.max(0, data.offset - 4096))}>上一段</button>
            <button disabled={blocked || data.nextOffset == null} onClick={() => void controller.readBin(data.nextOffset)}>下一段</button>
          </>}
          <button onClick={() => void controller.copy(hex)}>{data?.totalBytes > 4096 ? '复制本段 HEX' : '复制 HEX'}</button>
        </div>
      </details>}
    </>}
  </section>;
}

export function InspectionDialog({ controller, state }: { controller: TelecommandController; state: TcState }) {
  const ref = React.useRef<HTMLDialogElement>(null);
  const [protocols, setProtocols] = React.useState<{ resourceId: string; name: string; path: string }[]>([]);
  const [issue, setIssue] = React.useState('');
  const source = state.pending.find(row => row.key === state.inspectedPending)?.source;
  const required = source?.kind === 'command' ? source.protocolResourceId : undefined;
  const choose = !state.protocol || (required && state.protocol.resourceId !== required);
  React.useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  React.useEffect(() => {
    if (!choose) return;
    let live = true;
    async function list() {
      const rows = [];
      let offset = 0;
      while (live) {
        const page = await controller.api('tc.protocol.list', { limit: 100, offset }, state.modelId);
        rows.push(...(page.protocols ?? page.items ?? []));
        if (page.nextOffset == null) break;
        if (!Number.isInteger(page.nextOffset) || page.nextOffset <= offset) throw Error('协议列表分页异常。');
        offset = page.nextOffset;
      }
      if (live) setProtocols(rows.filter(row => row.exists !== false && (!required || required === row.resourceId)));
    }
    void list().catch(error => { if (live) setIssue(String(error)); });
    return () => { live = false; };
  }, [controller, state.modelId, choose, required]);
  const close = () => {
    if (!controller.getSnapshot().busy) controller.patch({ modal: null, inspectedPending: undefined, error: '' }, state.modelId);
  };
  return <dialog ref={ref} className="vtc-inspect-dialog" aria-label="指令反解" onCancel={e => { e.preventDefault(); close(); }}>
    <div className="vtc-inspect-title">
      <strong>指令反解</strong>
      {choose ? <select aria-label="打开遥控协议" value="" disabled={!!state.busy || state.dirty || !protocols.length}
        onChange={e => void controller.inspectWithProtocol(e.target.value)}>
        <option value="">{protocols.length ? '选择遥控协议' : '暂无可用协议'}</option>
        {protocols.map(p => <option key={p.resourceId} value={p.resourceId} title={p.path}>{p.name}</option>)}
      </select> : <span>{state.protocol?.name || state.decoded?.decoded?.protocolName}</span>}
      <button aria-label="关闭反解" disabled={!!state.busy} onClick={close}>×</button>
    </div>
    {(issue || state.error) && <p role="alert" className="vtc-form-error">{issue || state.error}</p>}
    {state.busy ? <p role="status">{state.busy}…</p> : <InspectionPanel controller={controller} state={state}/>}
  </dialog>;
}
