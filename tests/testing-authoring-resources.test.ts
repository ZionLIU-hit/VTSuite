import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { commandStep } from '../packages/vtsuite-testing-ui/src/command-shelf.js';
import { StepEditor } from '../packages/vtsuite-testing-ui/src/step-editor.js';

const files = { protocols: [{ id: 'protocol-a', label: '示例协议' }],
  bins: [{ id: 'bin-a', label: '示例.bin' }], firmware: [] };
const source = { modelId: 'model', resourceId: 'protocol-a', name: '外部名称' };
const command = { ...source, kind: 'command' as const, commandId: 'TC1' };
const commands = [{ id: 'TC1', label: '采样', targetType: 'dynamics' }];

test('dropped resources resolve against the active catalog and never guess the first command', () => {
  const step = commandStep(command, files, commands);
  assert.equal(step.step_name, '采样');
  assert.equal(step.payload?.target_type, 'dynamics');
  assert.equal(step.payload?.command_id, 'TC1');
  assert.deepEqual(step.payload?.parameters, {});
  const protocol = commandStep({ ...source, kind: 'protocol' }, files, commands);
  assert.equal(protocol.payload?.protocol_resource_id, 'protocol-a');
  assert.equal(protocol.payload?.command_id, undefined);
  const bin = commandStep({ ...source, resourceId: 'bin-a', kind: 'bin' }, files, []);
  assert.equal(bin.payload?.bin_resource_id, 'bin-a');
  assert.equal(bin.step_name, '示例.bin');
  assert.throws(() => commandStep(command, files, []), /找不到所拖入的指令/);
  assert.throws(() => commandStep({ ...command, resourceId: 'gone' }, files, commands), /当前型号中找不到/);
});

test('step editor separates trigger, command and verdict, preserving internal telemetry references', () => {
  const telemetry_ref = { sourceId: 'uuid-private', packetId: 'internal-packet', telemetryId: 'test1' };
  const step = { ...commandStep(command, files, commands), expectation: { timeout_ms: 10000,
    atoms: [{ kind: 'STRUCTURED' as const, telemetry_ref, op: 'equal', value: 0 }] } };
  const html = renderToStaticMarkup(React.createElement(StepEditor, { step, resources: files, definitions: [], update() {} }));
  assert.match(html, /vt-test-block vt-test-trigger.*vt-test-block vt-test-action.*vt-test-block vt-test-verdict/s);
  assert.match(html, /value="10"/);
  assert.match(html, /test1/);
  assert.doesNotMatch(html, /uuid-private|internal-packet|来源标识|报文标识|添加字段/);
  assert.equal(step.expectation.atoms[0].telemetry_ref.sourceId, 'uuid-private');
  assert.equal(step.expectation.timeout_ms, 10000);
});
