import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PacketReview } from '../packages/vtsuite-telecommand-ui/src/packet-review.js';
import { PacketHex } from '../packages/vtsuite-telecommand-ui/src/packet-hex.js';
import { packetFields } from '../packages/vtsuite-telecommand-ui/src/packet-fields.js';
import { packetLayers, SendPackets } from '../packages/vtsuite-events/src/send-packets.js';
import type { VTSuiteEvent } from '../packages/vtsuite-events/src/types.js';

function event(details: Record<string, unknown>): VTSuiteEvent {
  return { eventId: 'packet', modelId: 'demo', seq: 1, timestampUtc: '', type: 'tc.send.udpWritten',
    severity: 'info', status: 'LOCAL_UDP_WRITTEN', source: 'test', summary: '', details };
}
const preview = (request: React.ComponentProps<typeof PacketReview>['request']) =>
  renderToStaticMarkup(React.createElement(PacketReview, { request, onCopy() {} }));
const archived = (details: Record<string, unknown>) =>
  renderToStaticMarkup(React.createElement(SendPackets, { event: event(details) }));
const field = (name: string, offset: number, length: number, fieldIndex: number) => ({ name, offset, length, fieldIndex });

test('send review and historical packets show the same encoder fields, including packed and direct bytes', () => {
  const source = [field('模式', 0, 1, 0), field('标志', 0, 1, 1), field('计数', 1, 2, 2)];
  const request = { hex: 'AA BB CC', commandHex: 'AABBCC', review_layout: { field_map: source, datagram_sizes: [3] } };
  for (const html of [preview(request), archived(request)]) {
    assert.match(html, /模式 · 偏移 0 · 1 字节/);
    assert.match(html, /标志 · 偏移 0 · 1 字节/);
    assert.match(html, /计数 · 偏移 1 · 2 字节/);
    assert.match(html, /class="vtc-byte field-2"/);
    assert.match(html, /class="vtc-byte field-3"/);
    assert.equal((html.match(/>AA<\/span>/g) ?? []).length, 1);
  }
});

test('mapped wire fields use the complete datagram offset while the source layer keeps source offsets', () => {
  const source = [field('电压', 0, 2, 1)];
  const wire = [field('帧头', 0, 1, -1), field('电压', 1, 1, 1), field('次帧头', 2, 2, -1), field('电压', 4, 1, 1)];
  const request = { hex: 'AF11FEFE22', commandHex: '1122', datagramCount: 2,
    review_layout: { field_map: source, wire_field_map: wire, datagram_sizes: [2, 3] } };
  const layers = packetLayers(event(request));
  assert.deepEqual(layers[0].fields, wire);
  assert.deepEqual(layers[1].fields, source);
  assert.deepEqual(layers[0].frameSizes, [2, 3]);
  assert.match(preview(request), /次帧头 · 偏移 2/);
  assert.doesNotMatch(archived(request), /次帧头/);
  const second = renderToStaticMarkup(React.createElement(PacketHex,
    { label: '第 2 帧', hex: 'FEFE22', offset: 2, fields: layers[0].fields, fallback: '' }));
  assert.match(second, /次帧头 · 偏移 2 · 2 字节/);
  assert.match(second, /电压 · 偏移 4 · 1 字节/);
  assert.doesNotMatch(second, /偏移 0/);
  assert.equal(packetLayers(event({ ...request, datagramSizes: [3, 2] }))[0].fields, undefined);
});

test('long packets render only the current byte page and keep the entire source and wire values', () => {
  const hex = '11'.repeat(512) + 'AA'.repeat(8);
  const request = { hex, commandHex: hex, review_layout: { field_map: [field('开头', 0, 512, 0), field('结尾', 512, 8, 1)] } };
  for (const html of [preview(request), archived(request)]) {
    assert.match(html, /下一段/);
    assert.match(html, /开头/);
    assert.doesNotMatch(html, /结尾/);
    assert.equal((html.match(/>11<\/span>/g) ?? []).length, 512);
  }
  assert.equal(packetLayers(event(request))[0].hex, hex);
});

test('legacy envelopes require the archived route, exact source bytes, header and length', () => {
  const rows = [
    ['eb65', 'EB65EB65000000090101AA038C', '类型'],
    ['dms_eb90', 'EB90EB9019000000AA00010000000100000000005315200000001104AA00000000', '总线包头'],
    ['sunwise_control', 'EB90EB90160000000000000001000000010000000100020003AA00000000', '部件号'],
    ['zlq_eb90', 'EB90EB90190000000000000001000000010000000100020003001104AA00000000', '数据区前缀'],
  ];
  for (const [standardEnvelope, hex, label] of rows) {
    const target = { wrapStandard: true, standardEnvelope };
    const fields = packetFields({ target }, hex, 'AA').wireFields;
    assert.ok(fields?.some(f => f.name === label), standardEnvelope);
    assert.equal(fields?.at(-1)?.name, '外层校验');
    assert.equal(packetFields({ target }, hex, '22').wireFields, undefined);
    assert.equal(packetFields({ target }, hex.slice(2), 'AA').wireFields, undefined);
    assert.equal(packetFields({}, hex, 'AA').wireFields, undefined);
    assert.equal(packetFields({ target, semantics: 'full_datagram' }, hex, 'AA').wireFields, undefined);
  }
});

test('no field guesses for opaque BINs or malformed layouts, even if the source occurs in the wire', () => {
  const request = { commandHex: 'AABB', hex: 'FFAABB', review_layout: {
    field_map: [field('源字段', 0, 2, 0)], wire_field_map: [field('越界', 1, 3, 0)] } };
  for (const html of [preview(request), archived(request)]) assert.doesNotMatch(html, /源字段|越界|vtc-byte/);
  const direct = { hex: '01 02', commandHex: '01 02' };
  for (const html of [preview(direct), archived(direct)]) assert.match(html, />01 02<\/pre>/);
});
