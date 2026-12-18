import { prefixAction, presetLabels } from '../../vtsuite-library-ui/src/control-labels.js';
import React, { useState } from 'react';

type Request = {
  datagramCount?: number;
  vtcControl?: { node: string; function_id: number; interface_id: number; unit_id: number; split_994?: boolean };
  target?: { controlPrefixHex?: string; controlSuffixHex?: string; controlNode?: string; standardEnvelope?: string; wrapStandard?: boolean; standardPrefix?: string; standardPrefixEncoding?: string };
  targetType?: string; semantics?: string; hex?: string; commandHex?: string;
  commandId?: string; commandName?: string; requestId?: string; payloadHash?: string; logicalPayloadHash?: string;
};

export function packetReviewInfo(request: Request) {
  const target = request.target ?? {};
  const complete = request.semantics === 'full_datagram';
  const wrapped = !complete && request.targetType === 'standard' && target.wrapStandard;
  const format = !wrapped ? (complete ? '完整报文直发' : '直发')
    : target.standardEnvelope === 'sunwise_control' ? '主控 EB90 · ' + prefixAction(target) + ' · ' + target.controlNode +
      ((request.datagramCount ?? 1) > 1 ? ' · ' + request.datagramCount + ' 帧' : '')
    : target.standardEnvelope === 'zlq_eb90' ? presetLabels.closedLoop + ' · ZLQ 主控 EB90'
    : target.standardEnvelope === 'dms_eb90' ? 'DMS 注入 · EB90'
    : target.standardPrefixEncoding !== 'ascii' && (!target.standardPrefix || target.standardPrefix.replace(/[\s:_-]/g, '').toUpperCase() === 'EB65EB65') ? '标准 · EB65' : '标准 · 自定义前缀';
  const wire = request.hex?.trim() ?? '';
  const source = complete ? '' : request.commandHex?.trim() ?? '';
  const count = (hex: string) => hex.replace(/\s/g, '').length / 2;
  return { format, wire, source, total: count(wire), inner: count(source), dual: !!source && source !== wire };
}

export function PacketReview({ request, onCopy }: { request: Request; onCopy(hex: string): void }) {
  const [layer, setLayer] = useState<'wire' | 'source'>('wire');
  const info = packetReviewInfo(request);
  const showSource = info.dual && layer === 'source';
  const hex = showSource ? info.source : info.wire;
  return <section className="vtc-packet-review" aria-label="报文复核">
    <div className="vtc-packet-caption">
      <strong>{request.commandName || request.commandId || 'BIN'}</strong>
      <span>{info.format}</span>
      <small>{info.dual ? `源包 ${info.inner} + 外层 ${info.total - info.inner} = ` : ''}{info.total} 字节</small>
    </div>
    {request.vtcControl?.node && <div className="vtc-packet-caption">
      <span>功能号 {request.vtcControl.function_id}</span>
      <span>接口号 {request.vtcControl.interface_id}</span>
      <span>部件号 {request.vtcControl.unit_id}</span>
      <span>{request.vtcControl.split_994 ? '每帧最多 994 字节' : '不分帧'}</span>
    </div>}
    <div className="vtc-packet-actions">
      {info.dual ? <>
        <button aria-pressed={!showSource} onClick={() => setLayer('wire')}>最终 UDP 报文</button>
        <button aria-pressed={showSource} onClick={() => setLayer('source')}>源包</button>
      </> : <strong>最终 UDP 报文</strong>}
      <button disabled={!hex} onClick={() => onCopy(hex)}>复制 HEX</button>
    </div>
    <pre key={layer} className="vtc-review-hex" aria-label={showSource ? '源包 HEX' : '最终 UDP 报文字节'}>{hex || '报文字节不可用'}</pre>
    <details><summary>请求 ID 与校验摘要</summary>
      <dl className="vtc-review-list"><dt>请求 ID</dt><dd>{request.requestId}</dd>
        {info.dual && <><dt>源包 SHA256</dt><dd>{request.logicalPayloadHash}</dd></>}
        <dt>实际报文 SHA256</dt><dd>{request.payloadHash}</dd></dl>
    </details>
  </section>;
}
