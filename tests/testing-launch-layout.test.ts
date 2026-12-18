import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CommandBytes } from '../packages/vtsuite-testing-ui/src/components.js';
import { RunExplorer } from '../packages/vtsuite-testing-ui/src/run-explorer.js';
import type { Call, QueueItem, Run } from '../packages/vtsuite-testing-ui/src/model.js';
import { validateLaunchGrant, startQueuedItem } from '../packages/vtsuite-testing-ui/src/launch.js';

const item = { queueItemId: 'queue-1', specificationId: 'a', publicationRevision: 2, name: '模式测试', selectedSteps: ['a', 'b'], t0PresetSeconds: 0 };
const commands = [
  { command_id: 'TC_1', target_type: 'standard', interface_snapshot: { host: '127.0.0.1', port: 50006, mode: 'simulation' }, wire_hex: '1234' },
  { command_id: 'TC_2', target_type: 'dynamics', interface_snapshot: { host: '127.0.0.2', port: 50007, interfaceName: '台架 B', mode: 'simulation' }, wire_hex: 'AB12' },
];

test('each command owns its channel, address, and collapsed bytes even if multiple commands share one interface', () => {
  const html = renderToStaticMarkup(React.createElement(CommandBytes, { commands: [...commands, commands[0]] }));
  const rows = html.split('</li>');
  assert.match(rows[0], /TC_1.*已固化接口.*127\.0\.0\.1:50006.*<details>.*1234/);
  assert.match(rows[1], /TC_2.*台架 B.*127\.0\.0\.2:50007.*<details>.*AB12/);
  assert.match(rows[2], /TC_1.*127\.0\.0\.1:50006/);
  assert.doesNotMatch(html, /<details open|发送目标/);
  const same = renderToStaticMarkup(React.createElement(CommandBytes, { commands: [commands[0], commands[0]] }));
  assert.equal(same.match(/127\.0\.0\.1:50006/g)?.length, 2);
});

test('queue row starts explicitly without a dialog or runtime calls during rendering', () => {
  const unexpected = async (): Promise<never> => { throw new Error('no action during rendering'); };
  const html = renderToStaticMarkup(React.createElement(RunExplorer, {
    modelId: 'demo', queue: [item], liveRuns: [], call: unexpected, onRefresh: unexpected, onSelectRun: unexpected,
    onOpenReview: unexpected, onQueueChanged: unexpected, onEditQueueItem: unexpected, onStartQueueItem: unexpected,
  }));
  assert.match(html, /第 2 版 · 2 步/);
  assert.match(html, /aria-label="启动 模式测试">启动<\/button>/);
  assert.doesNotMatch(html, /role="dialog"|核对后启动|授权并启动|启动队列项/);
});

test('a queued start requires a matching signed request', () => {
  const grant = { item, commands, grantId: 'g1', bindingMessage: 'review-context' };
  assert.equal(validateLaunchGrant(grant, item), grant);
  for (const change of [{ queueItemId: 'other' }, { publicationRevision: 3 }, { selectedSteps: ['b', 'a'] }, { t0PresetSeconds: 1 }]) {
    assert.throws(() => validateLaunchGrant(grant, { ...item, ...change }), /执行内容已变化/);
  }
  assert.throws(() => validateLaunchGrant({ ...grant, bindingMessage: '' }, item), /执行内容已变化/);
});

test('queue uses a fresh grant for the clicked item and cancels stale requests without retrying', async () => {
  const operations: string[] = [];
  const grant = { item, commands, grantId: 'g1', bindingMessage: 'review-context', expiresUtcMs: Date.now() + 60_000 };
  const call: Call = async <T extends object>(method: string, args?: Record<string, unknown>) => {
    operations.push(method);
    assert.deepEqual(args, { queueItemId: item.queueItemId });
    return grant as unknown as T;
  };
  const run = { runId: 'test-run' } as Run;
  const start = async (args: Record<string, unknown>) => {
    operations.push('start');
    assert.deepEqual(args, { grantId: grant.grantId, bindingMessage: grant.bindingMessage });
    return { run };
  };
  const launch = (current: () => QueueItem | undefined) => startQueuedItem(item, call, current, start);
  assert.equal(await launch(() => ({ ...item })), run);
  assert.deepEqual(operations, ['test.execute.reviewGrant', 'start']);
  await assert.rejects(launch(() => undefined), /取消/);
  await assert.rejects(launch(() => ({ ...item, selectedSteps: ['a'] })), /变化/);
  await assert.rejects(launch(() => ({ ...item, publicationRevision: 3 })), /变化/);
  await assert.rejects(launch(() => ({ ...item, f0OffsetSeconds: 5 })), /变化/);
  grant.expiresUtcMs = Date.now() - 1;
  await assert.rejects(launch(() => item), /过期/);
  assert.equal(operations.filter(op => op === 'start').length, 1);
  assert.equal(operations.filter(op => op === 'test.execute.reviewGrant').length, 6);
});
