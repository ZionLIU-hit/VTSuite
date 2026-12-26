import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { rebindTelemetry, telemetryIdentity } from '../packages/vtsuite-testing-ui/src/model.js';
import { CommandBrowser, catalogRows, commandKey, commandStep } from '../packages/vtsuite-testing-ui/src/command-shelf.js';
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

test('step editor orders command, trigger and verdict, preserving internal telemetry references', () => {
  const telemetry_ref = { sourceId: 'uuid-private', packetId: 'internal-packet', telemetryId: 'test1' };
  const step = { ...commandStep(command, files, commands), expectation: { timeout_ms: 10000,
    atoms: [{ kind: 'STRUCTURED' as const, telemetry_ref, op: 'equal', value: 0 }] } };
  const html = renderToStaticMarkup(React.createElement(StepEditor, { step, resources: files, definitions: [], update() {} }));
  assert.match(html, /vt-test-block vt-test-action.*vt-test-block vt-test-trigger.*vt-test-block vt-test-verdict/s);
  assert.match(html, /vt-test-verdict.*vt-timing-summary-pill" aria-expanded="false".*时限 10s · 连续 0s/s);
  assert.doesNotMatch(html, /class="vt-timing-bar"/);
  assert.match(html, /test1/);
  assert.doesNotMatch(html, /uuid-private|internal-packet|来源标识|报文标识|添加字段/);
  assert.equal(step.expectation.atoms[0].telemetry_ref.sourceId, 'uuid-private');
  assert.equal(step.expectation.timeout_ms, 10000);
});

test('command choices bind both protocol and command, without a separate JSON selector', () => {
  const other = { id: 'protocol-b', label: '备用协议.json' };
  const rows = catalogRows([{ protocol: files.protocols[0], commands }, { protocol: other, commands }]);
  assert.deepEqual(rows.map(item => item.label), ['采样 · 示例协议', '采样 · 备用协议']);
  assert.notEqual(commandKey(rows[0].protocolResourceId, 'TC1'), commandKey(rows[1].protocolResourceId, 'TC1'));
  const step = commandStep(command, files, commands);
  const html = renderToStaticMarkup(React.createElement(StepEditor, { step, definitions: [], update() {},
    resources: { ...files, loadedProtocols: [other], catalog: { rows: rows.slice(1) } } }));
  assert.match(html, /浏览协议指令，TC1 · 示例协议 · 已引用/);
  assert.doesNotMatch(html, /采样 · 备用协议/);
  const opened = renderToStaticMarkup(React.createElement(CommandBrowser, {
    mode: 'command', resources: { ...files, catalog: { rows: rows.slice(1) } }, insert() {}, close() {},
  }));
  assert.match(opened, /采样 · 备用协议/);
  assert.doesNotMatch(opened, /采样 · 示例协议|draggable="true"/);
  assert.doesNotMatch(html, /遥控协议|备用协议\.json/);
  assert.equal(step.payload?.protocol_resource_id, 'protocol-a');
});

test('counter wrap settings follow a telemetry identity, never another field or source', () => {
  const telemetry_ref = { sourceId: 'source', packetId: 'packet', telemetryId: 'counter' };
  const atom = { kind: 'STRUCTURED' as const, op: 'counter_increment', telemetry_ref, increment: 3,
    telemetry_width_bits: 8, wrap_modulus: 100 };
  const same = rebindTelemetry(atom, { ...telemetry_ref });
  assert.equal(same.telemetry_width_bits, 8);
  assert.equal(same.wrap_modulus, 100);
  for (const change of [{ sourceId: 'source2' }, { packetId: 'packet2' }, { telemetryId: 'counter2' }]) {
    const identity = { ...telemetry_ref, ...change };
    const next = rebindTelemetry(atom, identity);
    assert.deepEqual(telemetryIdentity(next), identity);
    assert.equal(next.telemetry_width_bits, undefined);
    assert.equal(next.wrap_modulus, undefined);
    assert.equal(next.increment, 3);
  }
});

test('drag uses only the command name and keeps the real binding, even for duplicate labels', () => {
  const bins = [{ id: 'bin-a', label: 'BZ2001 BZ2001转太阳定向 · C:/A.bin',
    originalLabel: 'BZ2001 BZ2001转太阳定向', code: 'BZ2001' }];
  const bin = commandStep({ ...source, resourceId: 'bin-a', kind: 'bin' }, { ...files, bins }, []);
  assert.equal(bin.step_name, '转太阳定向');
  assert.equal(bin.payload?.bin_resource_id, 'bin-a');
  const rows = catalogRows(['a', 'b'].map(id => ({ protocol: { id, label: id + '.json' },
    commands: [{ id: 'TC1', label: 'TC1 100s 快速下降' }] })));
  assert.equal(commandStep(command, files, rows).step_name, '100s 快速下降');
  assert.equal(commandStep(command, files, [{ id: 'TC1', label: 'TC1 TC12模式' }]).step_name, 'TC12模式');
  assert.equal(commandStep(command, files, [{ id: 'TC1', label: 'TC1' }]).step_name, 'TC1');
});
