import React from 'react';
import type { TcResult } from './remote.js';
import { hasUniqueDecodedMatch } from './workspace-actions.js';

export function DecodeView({ value, rawHex, onCopy }: { value?: TcResult; rawHex?: string; onCopy?(value: string): void }) {
  if (!value) return <div className="vtc-empty-note">尚未解析。</div>;
  if (value.records?.length) return <div className="vtc-decoded">{value.records.map((record: any, i: number) => <section className="vtc-decode-record" key={i}><header><strong>{record.name}</strong></header><DecodeView value={{ status: 'OK', decoded: record.decoded }} rawHex={record.decoded?.hex} onCopy={onCopy}/></section>)}</div>;
  const decoded = value.decoded;
  if (!decoded) return <div className="vtc-empty-note">{value.message ?? '尚未解析此 BIN。'}</div>;
  const matches = decoded.matches ?? [], unique = hasUniqueDecodedMatch(decoded);
  const copyResult = unique ? String(matches[0].clipboardText ?? '') : '';
  return <section className="vtc-decoded" aria-label="指令解析结果"><header><strong>匹配结果</strong>{matches.length > 1 && <span>多个候选，请确认</span>}{unique && <button className="vtc-copy-decode" onClick={() => onCopy?.(copyResult)}>复制解析结果</button>}</header>
    {decoded.error_message && <p role="alert">{decoded.error_message}</p>}
    {matches.map((match: any, i: number) => <section className="vtc-decode-match" key={i}><h3><span className="vtc-decode-protocol">遥控协议：{decoded.protocolName || '—'}</span><strong>{match.name ?? match.command_name ?? `候选 ${i + 1}`}</strong>{match.command_id && <code>{match.command_id}</code>}</h3><table><thead><tr><th>参数</th><th>参数值（对查含义）</th><th>备注</th></tr></thead><tbody>{(match.businessRows ?? []).map((row: any, index: number) => { return <tr key={index}><td>{row.name}</td><td>{row.value}</td><td>{row.remark || '—'}</td></tr>; })}</tbody></table></section>)}
    {!matches.length && !decoded.error_message && <p className="vtc-empty-note">协议中没有找到能够解释此报文的候选指令。</p>}
    {!unique && decoded.diagnostics?.length > 0 && !decoded.error_message && <div role="alert">{decoded.diagnostics.map((item: any, i: number) => <p key={i}>{item.message ?? item.text ?? '报文校验未通过'}</p>)}</div>}
    <details className="vtc-raw-hex"><summary>原始 HEX {rawHex ? `（${String(rawHex).trim().split(/\s+/).filter(Boolean).length} 字节）` : ''}</summary><div><pre>{rawHex ?? decoded.hex ?? '尚无原始字节'}</pre><button disabled={!rawHex && !decoded.hex} onClick={() => onCopy?.(rawHex ?? decoded.hex ?? '')}>复制 HEX</button></div></details>
  </section>;
}
