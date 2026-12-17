import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { blankControl, validControl, withControl, ControlFields, ControlNode } from '../packages/vtsuite-telecommand-ui/src/control-binding.js';

const binding = { node: 'VXWORK', function_id: 0, interface_id: 65535, unit_id: 255, split_994: false };

test('the control binding needs a terminal, two UInt16 codes and a byte unit', () => {
  assert.equal(validControl(blankControl), false);
  assert.equal(validControl(binding), true);
  for (const invalid of [{ node: '' }, { node: 'UNKNOWN' }, { function_id: '' }, { function_id: 65536 },
    { interface_id: -1 }, { interface_id: 0.5 }, { unit_id: 256 }, { unit_id: NaN }, { split_994: 'true' }])
    assert.equal(validControl({ ...binding, ...invalid }), false);
});

test('changing terminal clears the old default route without dropping other protocol metadata', () => {
  const meta = { sunwise_control: binding, default_interface_id: 'old', sunwise_payload_size: 42 };
  const changed = withControl(meta, { ...binding, node: 'VXWORKB' });
  assert.equal(changed.default_interface_id, undefined);
  assert.equal(changed.sunwise_payload_size, 42);
  assert.equal(withControl(meta, { ...binding, unit_id: 0 }).default_interface_id, 'old');
  assert.equal(meta.sunwise_control.node, 'VXWORK');
});

test('control binding editors expose all terminals and preserve the scene schema lock', () => {
  const props = { value: binding, change() {} };
  const nodes = renderToStaticMarkup(React.createElement(ControlNode, props));
  for (const node of ['VXWORK', 'VXWORKB', 'VXWORKBB', 'VXWORKC']) assert.ok(nodes.includes('value="' + node + '"'));
  const fields = renderToStaticMarkup(React.createElement(ControlFields, { ...props, disabled: true }));
  assert.equal(fields.match(/disabled=""/g)?.length, 4);
});
