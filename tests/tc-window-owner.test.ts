import test from 'node:test';
import assert from 'node:assert/strict';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import { checkSendOwner, checkTestingReader } from '../packages/vtsuite-telecommand-ui/src/send-owner.js';
import { TelecommandService } from '../packages/vtsuite-telecommand/src/service.js';

const identity = { windowId: 'w1', clientId: 'page', backendInstanceId: 'backend', modelRevision: 3 };

function fixture() {
  const state = { owner: true, context: { ...identity } };
  const calls: Record<string, unknown>[] = [];
  const library = {
    getSnapshot: () => ({ selectedId: 'A' }),
    subscribe: () => () => {},
    isPanelOwner: (id: string) => id === 'vtsuite-telecommand' && state.owner,
    windowContext: () => ({ ...state.context }),
    async checkWindowOwner() {},
  };
  const controller = new TelecommandController(library as any, async (_operation, args) => {
    calls.push(args); return { status: 'OK' };
  });
  return { state, calls, controller };
}

test('遥控转移与切换型号保护待发区、编辑和审核，处理后可放行', () => {
  const { controller: c } = fixture();
  assert.equal(c.windowIssue(), undefined);
  c.patch({ pending: [{ key: 'pending' } as any] });
  assert.match(c.windowIssue()!, /待发区/);
  c.patch({ modal: { kind: 'send', request: { state: 'PENDING_AUTH' } } });
  assert.match(c.windowIssue()!, /审核/);
  c.patch({ modal: null, pending: [], dirty: true });
  assert.match(c.windowIssue()!, /保存/);
  c.patch({ dirty: false, binSettingsDirty: true });
  assert.match(c.windowIssue()!, /保存/);
  c.patch({ binSettingsDirty: false, modal: { kind: 'protocol-file' } });
  assert.match(c.windowIssue()!, /编辑/);
  c.patch({ modal: null, busy: '确认发送' });
  assert.match(c.windowIssue()!, /确认发送/);
  c.patch({ busy: '' });
  assert.equal(c.windowIssue(), undefined);
});

test('非所有者及核对期间失去所有权或切换型号的窗口不能准备或确认遥控请求', async () => {
  const { state, calls, controller: c } = fixture();
  state.owner = false;
  for (const method of ['tc.send.prepare', 'tc.command.send', 'tc.bin.send', 'tc.artifact.send']) {
    await assert.rejects(c.api(method), /活动遥控窗口/);
  }
  await assert.rejects(c.request('confirm_send'), /活动遥控窗口/);
  state.owner = true;
  const pending = c.api('tc.send.prepare');
  state.owner = false;
  await assert.rejects(pending, /活动遥控窗口/);
  state.owner = true;
  const confirm = c.request('confirm_send');
  state.context.modelRevision++;
  await assert.rejects(confirm, /活动遥控窗口/);
  assert.equal(calls.length, 0);
  await c.api('tc.send.prepare');
  await c.request('confirm_send');
  assert.deepEqual(calls.map(call => call.windowContext), [state.context, state.context]);
  state.owner = false;
  await c.api('tc.command.status');
  assert.ok(!('windowContext' in calls[2]));
});

test('已打开的审核窗口不能沿用旧型号版本，确认过程中更改接口也不会放行', async () => {
  const { state, calls, controller: c } = fixture();
  const request = { requestId: 'r', bindingMessage: 'immutable', modelId: 'A', state: 'PENDING_AUTH' };
  const modal = { kind: 'send', request, reviewRevision: identity.modelRevision };
  c.patch({ modal });
  state.context.modelRevision++;
  await c.confirmSend('approve', 'r');
  assert.match(c.getSnapshot().error, /审核期间型号已变更/);
  assert.equal(calls.length, 0);
  const fresh = { ...modal, reviewRevision: state.context.modelRevision };
  c.patch({ modal: fresh });
  const approving = c.confirmSend('approve', 'r');
  c.patch({ communicationRevision: 'new' });
  await approving;
  assert.ok(calls.every(call => call.method === 'tc.command.status'));
  c.patch({ modal: fresh });
  await c.confirmSend('approve', 'r');
  assert.deepEqual(calls.filter(call => call.decision === 'approve'), [{
    decision: 'approve', requestId: 'r', bindingMessage: 'immutable', windowContext: state.context, modelId: 'A',
  }]);
});

test('Host 按页面实例、后端实例和型号版本核验遥控归属', () => {
  const manager = {
    isOwner: (plugin: string, id: string, _backend: string, client: string) =>
      plugin === 'vtsuite-telecommand' && id === identity.windowId && client === identity.clientId,
    getSharedState: () => ({ ...identity, activeModelId: 'A', disposed: false, windows: [], windowRevision: 1 }),
  } as any;
  checkSendOwner(manager, 'A', identity);
  assert.throws(() => checkSendOwner(undefined, 'A', identity));
  assert.throws(() => checkSendOwner(manager, 'B', identity));
  assert.throws(() => checkSendOwner(manager, 'A', undefined));
  for (const override of [{ windowId: 'main' }, { clientId: 'clone' }, { backendInstanceId: 'old' }, { modelRevision: 2 }]) {
    assert.throws(() => checkSendOwner(manager, 'A', { ...identity, ...override }));
  }
});

test('接口异步解析期间发生移交，准备和确认都必须在进入 Runtime 前中止', async () => {
  let owner = true;
  const guard = () => { if (!owner) throw Error('owner changed'); };
  const service = {
    runtime: { status: () => ({ state: 'READY' }), call: assert.fail, confirmOperatorAction: assert.fail },
    access: { forModel: async () => ({ modelId: 'A' }), nativeArguments: () => ({}) },
    request: TelecommandService.prototype.request,
    async configuredScope(scope: unknown) { owner = false; return scope; },
  } as any;
  const signal = new AbortController().signal;
  await assert.rejects(TelecommandService.prototype.forModel.call(service, 'tc.send.prepare', { modelId: 'A' }, signal, guard), /owner changed/);
  owner = true;
  await assert.rejects(TelecommandService.prototype.confirmForOperator.call(service, { modelId: 'A' }, signal, guard), /owner changed/);
});

test('细则窗口只读遥控选择，不能复用读取权限发送或跨型号读取', () => {
  const manager = {
    isOwner: (panel: string) => panel === 'vtsuite-testing',
    getSharedState: () => ({ activeModelId: 'A', backendInstanceId: 'backend', modelRevision: 3 }),
  } as any;
  checkTestingReader(manager, 'A', identity);
  assert.throws(() => checkTestingReader(manager, 'B', identity));
  assert.throws(() => checkTestingReader(manager, 'A', { ...identity, modelRevision: 2 }));
  assert.throws(() => checkSendOwner(manager, 'A', identity));
});
