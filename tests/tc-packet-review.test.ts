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
