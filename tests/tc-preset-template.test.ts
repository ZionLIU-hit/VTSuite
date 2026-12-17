import test from 'node:test';
import assert from 'node:assert/strict';
import { protocolPresets, templateRequest } from '../packages/vtsuite-telecommand-ui/src/packet-format.js';

test('new protocol starts with four business templates, no transport envelope in the protocol request', () => {
  assert.deepEqual(protocolPresets.map(([, name]) => name), ['空白协议', 'TW2 标准模板', 'ZLQ 标准模板', '动力学场景模板']);
  for (const packetFormat of ['custom', 'tw2', 'zlq']) {
    assert.deepEqual(templateRequest(packetFormat, 'normal'), { packetFormat, generatorType: 'normal' });
  }
  for (const controlLayout of ['scene', 'scene_optional']) {
    assert.deepEqual(templateRequest('scene', 'normal', controlLayout), {
      packetFormat: 'custom', generatorType: 'normal', controlLayout,
    });
  }
});

test('dedicated generators request a compatible native base layout', () => {
  for (const generator of ['parameter_injection', 'telemetry_replacement']) {
    assert.deepEqual(templateRequest('custom', generator), { generatorType: 'normal', packetFormat: 'zlq' });
  }
  for (const generatorType of ['memory_write', 'memory_dump']) {
    assert.deepEqual(templateRequest('custom', generatorType), { generatorType, packetFormat: 'tw2' });
    assert.deepEqual(templateRequest('zlq', generatorType), { generatorType, packetFormat: 'zlq' });
  }
});
