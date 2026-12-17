import { sendEventRow } from '../packages/vtsuite-events/src/presentation.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { packetLayers, SendPackets } from '../packages/vtsuite-events/src/send-packets.js';
import type { VTSuiteEvent } from '../packages/vtsuite-events/src/types.js';

function event(details: Record<string, unknown>, status = 'LOCAL_UDP_WRITTEN'): VTSuiteEvent {
  return { eventId: 'test', seq: 1, timestampUtc: '', modelId: 'm', source: 'ui', type: 'tc.send.udpWritten',
    status, severity: 'info', summary: '', details };
}
const render = (e: VTSuiteEvent) => renderToStaticMarkup(React.createElement(SendPackets, { event: e }));

test('packet viewer distinguishes B workbook content from source BIN and UDP bytes', () => {
  const data = { bNumber: '0123', commandHex: '00 11 01 00 aB', hex: 'ee00110100ab' };
  const layers = packetLayers(event(data));
  assert.deepEqual(layers.map(l => [l.label, l.hex]), [['UDP 报文', 'EE00110100AB'], ['指令源包', '00110100AB'], ['B 令原码', '00AB']]);
  assert.equal(packetLayers(event({ ...data, bNumber: undefined, commandId: '0123' })).length, 2);
  assert.equal(packetLayers(event({ ...data, commandHex: '00 11 02 00 AB' })).length, 2);
  const markup = render(event(data));
  assert.match(markup, /本机已写入/);
  assert.match(markup, /6 B/);
  assert.match(markup, /EE 00 11 01 00 AB/);
  assert.match(markup, /复制 HEX/);
});

test('missing layers, previews and uncertain deliveries do not fabricate complete or written packets', () => {
  const preview = render(event({ commandHexPreview: 'AA 01', commandHexTruncated: true }));
  assert.match(preview, /仅有源包预览/);
  assert.doesNotMatch(preview, /复制|UDP|本机已写入/);
  assert.equal(render(event({})), '');
  assert.match(render(event({ commandHex: 'ab' })), /指令源包/);
  assert.doesNotMatch(render(event({ commandHex: 'ab' })), /UDP/);
  assert.equal(packetLayers(event({ commandHex: 'aa BB', hex: 'aabb' })).length, 1);
  for (const status of ['LOCAL_SEND_FAILED', 'PENDING_AUTH', 'STATE_UNCERTAIN']) {
    const markup = render(event({ hex: '12 34' }, status));
    assert.match(markup, /未证实完整写入/);
    assert.doesNotMatch(markup, /本机已写入/);
  }
});

test('packet viewer uses verified per-frame sizes, and labels unverified joined wire bytes', () => {
  const details = { hex: '010203040506', datagramCount: 2, datagramSizes: [2, 4] };
  const first = render(event(details));
  assert.match(first, /第 1\/2 帧 · 2 B/);
  assert.match(first, /第 2\/2 帧 · 4 B/);
  assert.match(first, /复制本帧/);
  assert.match(first, />01 02<\/pre>/);
  for (const sizes of [undefined, [2, 2], [6], [0, 6], [-2, 8], [1.5, 4.5]]) {
    const fallback = render(event({ ...details, datagramSizes: sizes }));
    assert.match(fallback, /2 帧合并/);
    assert.doesNotMatch(fallback, /复制本帧/);
  }
});

test('historical control framing requires metadata, consistent lengths and sequence numbers', () => {
  const frame = (n: number, size: number) => {
    const data = Buffer.alloc(size);
    data.write('EB90EB90', 'hex');
    data.writeUInt32LE(size - 8, 4);
    data.writeUInt32LE(2, 12);
    data.writeUInt32LE(n, 16);
    return data.toString('hex');
  };
  const hex = frame(1, 1023) + frame(2, 30);
  const old = { hex, datagramCount: 2, vtcControl: { split_994: true } };
  assert.deepEqual(packetLayers(event(old))[0].frameSizes, [1023, 30]);
  assert.equal(packetLayers(event({ ...old, vtcControl: undefined }))[0].frameSizes, undefined);
  assert.equal(packetLayers(event({ ...old, hex: hex.slice(0, -2) }))[0].frameSizes, undefined);
  assert.equal(packetLayers(event({ ...old, hex: frame(1, 1023) + frame(1, 30) }))[0].frameSizes, undefined);
});

test('preview labels B content only for indexed B commands and preserves truncation', () => {
  const d = { commandHexPreview: '00 11 01 00 7F', commandHexTruncated: true, bNumber: '7' };
  const row = sendEventRow(event(d));
  assert.equal(row.layer, '原码');
  assert.equal(row.hex, '00 7F …');
  assert.equal(sendEventRow(event({ ...d, bNumber: undefined })).hex, '00 11 01 00 7F …');
  assert.equal(sendEventRow(event({ ...d, semantics: 'full_datagram' })).layer, '报文');
});
