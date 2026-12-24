import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ControlHeader, controlDraft } from '../packages/vtsuite-telecommand-ui/src/command-control.js';
import { describeEb90 } from '../packages/vtsuite-telecommand-ui/src/packet-fields.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { packetReviewInfo } from '../packages/vtsuite-telecommand-ui/src/packet-review.js';
test('review uses frozen source and final bytes and distinguishes both EB90 variants', () => {
  for (const [standardEnvelope, name] of [['zlq_eb90', 'ZLQ 主控'], ['dms_eb90', 'DMS 注入']]) {
    const result = packetReviewInfo({ targetType: 'standard', target: { wrapStandard: true, standardEnvelope }, semantics: 'command_payload', hex: '00 '.repeat(34), commandHex: '00 00' });
    assert.equal(result.dual, true);
    assert.equal(result.total - result.inner, 32);
    assert.ok(result.format.includes(name));
  }
});
test('a complete datagram is never presented as an inner packet', () => {
  const info = packetReviewInfo({ semantics: 'full_datagram', hex: 'AA 00', commandHex: 'AA 00', targetType: 'standard', target: { wrapStandard: true } });
  assert.equal(info.source, ''); assert.equal(info.dual, false); assert.equal(info.format, '完整报文直发');
});

test('source preview shows both little-endian IDs and the one-byte unit without guessing incomplete inputs', () => {
  const view = (function_id: number, interface_id: number, unit_id: number) =>
    renderToStaticMarkup(React.createElement(ControlHeader, { draft: controlDraft({ function_id, interface_id, unit_id }) }));
  assert.match(view(0x1234, 0x5678, 0xab), /34 12.*78 56.*AB/);
  assert.equal(view(0x1234, 65536, 0), '');
});

test('EB90 wire labels use each complete four-byte length, including paging and nonzero high bytes', () => {
  const field = { name: '报文长度', fieldIndex: -2, offset: 4, length: 4 };
  const a = 'EB90EB9018000000' + '00'.repeat(24);
  const b = 'EB90EB9014010000' + '00'.repeat(276);
  const output = describeEb90([field, { ...field, offset: 36 }], a + b, 0, [32, 284]);
  assert.match(output[0].name, /0x18 = 24 .*整帧 32/);
  assert.match(output[1].name, /0x114 = 276 .*整帧 284/);
  assert.equal(describeEb90([{ ...field, offset: 36 }], b, 32)[0].name, output[1].name);
  assert.equal(describeEb90([field], a.slice(0, -2), 0)[0].name, field.name);
  assert.equal(describeEb90([{ ...field, fieldIndex: 1 }], a, 0)[0].name, field.name);
  assert.equal(describeEb90([field], 'EB65EB65' + a.slice(8), 0)[0].name, field.name);
});
