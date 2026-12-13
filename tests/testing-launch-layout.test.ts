import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CommandBytes } from '../packages/vtsuite-testing-ui/src/components.js';
import { validateLaunchGrant, QueueStartDialog } from '../packages/vtsuite-testing-ui/src/launch.js';

const item = { queueItemId: 'queue-1', specificationId: 'a', publicationRevision: 2, name: '模式测试', selectedSteps: ['a', 'b'], t0PresetSeconds: 0 };
const commands = [
  { command_id: 'TC_1', target_type: 'standard', interface_snapshot: { host: '127.0.0.1', port: 50006, mode: 'simulation' }, wire_hex: '1234' },
  { command_id: 'TC_2', target_type: 'dynamics', interface_snapshot: { host: '127.0.0.2', port: 50007, mode: 'simulation' }, wire_hex: 'AB12' },
];

test('each command owns its channel, address, and collapsed bytes even if multiple commands share one interface', () => {
  const html = renderToStaticMarkup(React.createElement(CommandBytes, { commands: [...commands, commands[0]] }));
  const rows = html.split('</li>');
  assert.match(rows[0], /TC_1.*标准通道.*127\.0\.0\.1:50006.*<details>.*1234/);
  assert.match(rows[1], /TC_2.*动力学通道.*127\.0\.0\.2:50007.*<details>.*AB12/);
  assert.match(rows[2], /TC_1.*127\.0\.0\.1:50006/);
  assert.doesNotMatch(html, /<details open|发送目标/);
  const same = renderToStaticMarkup(React.createElement(CommandBytes, { commands: [commands[0], commands[0]] }));
  assert.equal(same.match(/127\.0\.0\.1:50006/g)?.length, 2);
});

test('a queued start is disabled until its current signed request matches the displayed version and selection', () => {
  const html = renderToStaticMarkup(React.createElement(QueueStartDialog, {
    item, close() {}, started() {}, call: async () => { throw new Error('offline'); },
    startExecution: async () => { throw new Error('not called'); },
  }));
  assert.match(html, /第 2 版/);
  assert.match(html, /disabled="">授权并启动/);
  assert.doesNotMatch(html, /checkbox|被测软件|我已核对|Rev #/);
  const grant = { item, commands, grantId: 'g1', bindingMessage: 'review-context' };
  assert.equal(validateLaunchGrant(grant, item), grant);
  for (const change of [{ queueItemId: 'other' }, { publicationRevision: 3 }, { selectedSteps: ['b', 'a'] }, { t0PresetSeconds: 1 }]) {
    assert.throws(() => validateLaunchGrant(grant, { ...item, ...change }), /执行内容已变化/);
  }
  assert.throws(() => validateLaunchGrant({ ...grant, bindingMessage: '' }, item), /执行内容已变化/);
});
