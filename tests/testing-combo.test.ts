import { loadCommandFiles } from '../packages/vtsuite-testing-ui/src/command-options.js';
import { stepsFromChoices } from '../packages/vtsuite-testing-ui/src/command-shelf.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { choices, mergePicks } from '../packages/vtsuite-testing-ui/src/command-choices.js';
import { CommandCombo, comboResults, nameHighlighter } from '../packages/vtsuite-testing-ui/src/command-combo.js';

test('command combobox filters all BIN entries before limiting displayed rows', () => {
  const bins = choices(Array.from({ length: 3100 }, (_, i) => ({
    id: 'file-' + i, code: 'BZ' + i, label: i === 3099 ? 'GNC启控无效' : '测试' + i,
    path: '硬件指令/文件' + i + '.bin', category: '闭环',
  })));
  const page = comboResults(bins, '硬件');
  assert.equal(page.rows.length, 50);
  assert.equal(page.more, true);
  for (const query of ['硬件 启控', 'bz3099 闭环', '硬件 文件3099.bin']) {
    assert.deepEqual(comboResults(bins, query), { rows: [bins[3099]], more: false });
  }
  assert.deepEqual(comboResults(bins, '不存在'), { rows: [], more: false });
});

test('protocol lookup retains the full protocol key and highlights literal name tokens safely', () => {
  const items = choices(['A', 'B'].map(protocolResourceId => ({
    protocolResourceId, id: 'TC01', label: '电源[1]+启动', category: '上电',
  })));
  const { rows } = comboResults(items, 'tc01 上电 [1]+');
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0].key, rows[1].key);
  assert.equal(renderToStaticMarkup(React.createElement('span', null, nameHighlighter('gnc [1]+')('GNC[1]+<启动>'))),
    '<span><mark>GNC</mark><mark>[1]+</mark>&lt;启动&gt;</span>');
});

test('closed combobox displays the saved selection without mounting catalog options', () => {
  const html = renderToStaticMarkup(React.createElement(CommandCombo, {
    label: '协议指令', selected: '已选指令', title: 'TC02',
    items: choices([{ protocolResourceId: 'P', id: 'TC01', label: '其他指令' }]),
    onSelect() { assert.fail('render must not modify a step'); },
  }));
  assert.match(html, /role="combobox".*aria-label="协议指令".*aria-expanded="false".*value="已选指令"/);
  assert.doesNotMatch(html, /其他指令|role="option"/);
});

test('real summary fields keep the B number, name, directory and underlying resource distinct', async () => {
  const { bins } = await loadCommandFiles(async method => method === 'tc.protocol.list' ? { protocols: [] } :
    { items: [{ resourceId: 'long-internal-id', path: 'D:/硬件指令/test.bin', name: 'test.bin',
      metadata: { commandCode: 'BZ2001', commandName: 'GNC启控无效', category: '控温', targetType: 'standard' } }] });
  const { rows } = comboResults(choices(bins), '硬件 启控 控温 bz20 test.bin');
  assert.equal(rows[0].code, 'BZ2001');
  assert.equal(rows[0].name, 'GNC启控无效');
  assert.equal(rows[0].row.id, 'long-internal-id');
});

test('mixed picks preserve check order and produce independent steps with original defaults', () => {
  const bins = choices([{ id: 'aa', label: 'A', defaultInterfaceId: 'channel' }, { id: 'bb', label: 'B' }]);
  const cmds = choices([{ id: 'A', label: '命令 A', protocolResourceId: 'p', targetType: 'dynamics' }]);
  const binIndex = new Map(bins.map(item => [item.key, item]));
  const cmdIndex = new Map(cmds.map(item => [item.key, item]));
  let order = mergePicks([], [bins[1].key, bins[0].key], binIndex);
  order = mergePicks(order, [cmds[0].key], cmdIndex);
  order = mergePicks(order, [bins[0].key], binIndex);
  order = mergePicks(order, [bins[0].key, bins[1].key], binIndex);
  const items = order.map(key => binIndex.get(key) ?? cmdIndex.get(key)!);
  assert.throws(() => stepsFromChoices(items, []), /刷新/);
  const steps = stepsFromChoices(items, [{ id: 'p', label: '协议' }], [{ interfaceId: 'channel', interfaceName: '通道 A' }]);
  assert.deepEqual(steps.map(step => step.step_name), ['A', '命令 A', 'B']);
  assert.deepEqual(steps.map(step => step.payload?.command_source), ['bin', 'protocol_command', 'bin']);
  assert.equal(new Set(steps.map(step => step.step_id)).size, 3);
  assert.ok(steps.every(step => step.step_kind === 'COMMAND'));
  assert.equal(steps[0].payload?.interface_name, '通道 A');
  assert.equal(steps[0].payload?.bin_resource_id, 'aa');
  assert.equal(steps[1].payload?.protocol_resource_id, 'p');
  assert.equal(steps[1].payload?.command_id, 'A');
  assert.equal(steps[1].payload?.target_type, 'dynamics');
  assert.deepEqual(steps[1].payload?.parameters, {});
});
