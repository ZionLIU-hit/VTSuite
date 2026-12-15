import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createSearchMatcher } from '../packages/vtsuite-library/src/search/matcher.js';
import { PresetCatalog, presetRow } from '../packages/vtsuite-telecommand-ui/src/preset-catalog.js';
import type { TcState, TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';

const preset = {
  command_id: 'SW_0123456789ABCDEF00',
  name: '时间预设甲',
  category: '预设/时间',
  metadata: { sunwise_control: { node: 'VXWORKB' }, sunwise_aliases: [{ name: '时刻设置', category: '设置' }] },
  parameters: [
    { name: '填充', input_mode: 'fixed', fixed_value: 'ABCD' },
    { name: '秒', metadata: { xlsx_initial_value: '0.00' } },
  ],
};

test('preset rows use the original identifiers and initial values, ignoring fixed bytes and preserving zero', () => {
  const row = presetRow(preset);
  assert.equal(row.id, preset.command_id);
  assert.equal(row.code, 'ZLQ_ABCDEF00');
  assert.equal(row.summary, '秒 = 0.00');
  assert.equal(presetRow({ ...preset, parameters: [{ name: '次数', default_value: 0 }] }).summary, '次数 = 0');
  for (const query of ['ZLQ_ABC 时间 vxworkb', '时刻设置 0.00', 'SW_012345 秒', 'ZLQ_0123456789ABCDEF00 预设/时间'])
    assert.ok(createSearchMatcher(query)(row.search));
  assert.ok(!createSearchMatcher('时间 填充')(row.search));
});

test('preset list shows each entry even for identical values and searches more fields than the abbreviated tooltip', () => {
  const multi = { ...preset, command_id: 'SW_1111111122222222', name: '预设乙',
    parameters: Array.from({ length: 10 }, (_, i) => ({ name: '字段' + i, default_value: i })) };
  const row = presetRow(multi);
  assert.equal(row.summary, '10 个参数');
  assert.doesNotMatch(row.detail, /字段9/);
  assert.ok(createSearchMatcher('预设乙 字段9')(row.search));
  const html = renderToStaticMarkup(React.createElement(PresetCatalog, {
    commands: [preset, { ...preset, command_id: 'SW_22334455', name: '同值预设' }, multi],
    controller: {} as TelecommandController,
    state: { commandId: preset.command_id } as TcState,
  }));
  assert.match(html, /秒 = 0.00/);
  assert.match(html, /10 个参数/);
  assert.match(html, /同值预设/);
  assert.equal(html.match(/aria-label="打开预设 /g)?.length, 3);
  assert.doesNotMatch(html, /发送|填充/);
});
