import test from 'node:test';
import assert from 'node:assert/strict';
import { nativePreviewSendability } from '../packages/vtsuite-telecommand-ui/src/workspace-actions.js';

test('Native sendability follows the actual format-specific gate for TW2 and zlq', () => {
  assert.deepEqual(nativePreviewSendability('tw2', { sendable: true, sendabilityKnown: false }), { blocked: false, message: '' });
  assert.deepEqual(nativePreviewSendability('tw2', { sendable: false, sendabilityKnown: false }), { blocked: false, message: '' });
  assert.deepEqual(nativePreviewSendability('tw2', { sendable: true, sendabilityKnown: true }), { blocked: false, message: '' });
  assert.equal(nativePreviewSendability('tw2', { sendable: false, sendabilityKnown: true }).blocked, true);
  const unconfigured = nativePreviewSendability('zlq', { sendable: false, sendabilityKnown: false, sendabilityMessage: '校验算法未配置' });
  assert.equal(unconfigured.blocked, true); assert.equal(unconfigured.message, '校验算法未配置');
  assert.deepEqual(nativePreviewSendability('zlq', { sendable: true, sendabilityKnown: true }), { blocked: false, message: '' });
});
