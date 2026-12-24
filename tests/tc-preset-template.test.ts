import test from 'node:test';
import assert from 'node:assert/strict';
import { protocolPresets, templateRequest } from '../packages/vtsuite-telecommand-ui/src/packet-format.js';

import { emptySourceDraft, sourceBinding } from '../packages/vtsuite-telecommand-ui/src/command-control.js';

test('new protocol exposes all five templates and keeps ordinary templates free of routing metadata', () => {
  assert.deepEqual(protocolPresets.map(([, name]) => name), ['空白协议', 'TW2 标准模板', 'ZLQ 标准模板', '主控源包', '动力学场景模板']);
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

test('source packet requires explicit valid identifiers and only forwards the five native fields', () => {
  const draft = { ...emptySourceDraft, node: 'VXWORKB', function_id: '65535', interface_id: '0', unit_id: '255' };
  assert.equal(sourceBinding(emptySourceDraft), undefined);
  for (const bad of [{ node: 'VX' }, { node: '' }, { function_id: '65536' }, { unit_id: '-1' }, { unit_id: '256' },
    { interface_id: '1.0' }, { function_id: ' ' }, { interface_id: '0x20' }])
    assert.equal(sourceBinding({ ...draft, ...bad }), undefined);
  for (const node of ['VXWORK', 'VXWORKB', 'VXWORKBB', 'VXWORKC']) {
    const binding = sourceBinding({ ...draft, node, split_994: true });
    assert.ok(binding);
    const extra = { ...binding, default_interface_id: 'do-not-copy', name: 'do-not-copy', parameters: [] };
    assert.deepEqual(templateRequest('sunwise_control', 'normal', 'scene', extra), {
      packetFormat: 'sunwise_control', generatorType: 'normal', controlLayout: 'custom',
      sunwiseControl: { node, function_id: 65535, interface_id: 0, unit_id: 255, split_994: true },
    });
  }
  assert.throws(() => templateRequest('sunwise_control', 'normal'));
  assert.throws(() => templateRequest('sunwise_control', 'memory_write', 'custom', sourceBinding(draft)));
});
