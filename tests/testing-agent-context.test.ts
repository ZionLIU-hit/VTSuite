import test from 'node:test';
import assert from 'node:assert/strict';
import { apply } from '../packages/vtsuite-testing/src/index.js';
import { TestingAgentContext } from '../packages/vtsuite-testing/src/agent-context.js';
import { bindTestingAgent, testingAgentSummary } from '../packages/vtsuite-testing-ui/src/agent-context.js';
import { TestingController } from '../packages/vtsuite-testing-ui/src/controller.js';
import { makeStep, makeSpecification } from '../packages/vtsuite-testing-ui/src/model.js';
import { communicationSettingsFor } from '../packages/vtsuite-library/src/catalog/communication-settings.js';
import type { TestingService } from '../packages/vtsuite-testing/src/service.js';

const signal = new AbortController().signal;
const draft = { ...makeSpecification('A', '触发验证'), revision: 'r2',
  steps: [{ ...makeStep('VERDICT'), sequence: 1, step_name: '温度判读', description: 'DO_NOT_COPY' }] };

test('opening the testing Agent attaches bounded runtime context to its session without sending a message', async t => {
  let service!: TestingService;
  let assemble!: (...args: any[]) => Promise<any>;
  let linkedModel = 'A';
  const methods: string[] = [];
  const project = { modelForSession: async () => ({ id: linkedModel }) };
  apply({
    get: () => ({ project }), provide: (_: string, value: TestingService) => { service = value; },
    on: (event: string, handler: typeof assemble) => { if (event === 'system-prompt/assemble') assemble = handler; },
    plugin() {}, effect() {}, tools: { register() {} },
  } as any);
  const context = async (sessionId: string) => {
    const base = { contexts: [], sections: [], tools: [] };
    return (await assemble(base, { agent: { id: sessionId }, signal }, async () => base)).contexts;
  };
  const controller = new TestingController(async (model, method, args) => {
    if (method === 'test.spec.list') return { specifications: [] };
    if (method === 'test.publish.list') return { publications: [] };
    methods.push(method);
    return service.forModel(model, method, args, signal);
  }, async () => { throw new Error('Unexpected operator action'); });
  controller.selectModel('A');
  controller.patch({ draft, phase: 'review', preflight: {
    errors: [{ message: '缺少遥测参数', step_id: draft.steps[0].step_id }], warnings: [],
    frozen_steps: [{ wire_hex: 'DO_NOT_COPY' }],
  }, diff: { changes: [{ path: 'steps/1', before: 'DO_NOT_COPY' }] } });
  const detach = bindTestingAgent(controller, 'A', 'active');
  t.after(detach);
  const [result] = await context('active');
  assert.equal(result.name, 'vtsuite:testing');
  assert.equal(result.interpolate, false);
  assert.match(result.text, /缺少遥测参数/);
  assert.match(result.text, /触发验证/);
  assert.match(result.text, /steps\/1/);
  assert.doesNotMatch(result.text, /DO_NOT_COPY/);
  assert.deepEqual(await context('other'), []);
  controller.patch({ phase: 'author' });
  controller.update({ ...draft, name: '新草稿' });
  const current = (await context('active'))[0].text;
  assert.match(current, /新草稿/);
  assert.match(current, /温度判读/);
  assert.doesNotMatch(current, /缺少遥测参数/);
  linkedModel = 'B';
  assert.deepEqual(await context('active'), []);
  linkedModel = 'A';
  assert.deepEqual(await context('active'), []);
  controller.update({ ...draft, name: '本次修订' });
  assert.match((await context('active'))[0].text, /本次修订/);
  detach();
  assert.deepEqual(await context('active'), []);
  assert.ok(methods.every(name => name === 'test.ui.context'));
  await assert.rejects(service.forAgent('test.ui.context', {}, 'active', signal), /不对 Agent 开放/);
  // This host only provides prompt context. It cannot grant access to a model or launch the runtime.
  await assert.rejects(service.forModel('A', 'test.spec.list', {}, signal), { code: 'CATALOG_UNAVAILABLE' });
  await assert.rejects(service.forAgent('test.spec.list', {}, 'active', signal), { code: 'CATALOG_UNAVAILABLE' });
  await assert.rejects(service.confirm('A', 'test.publish.approve', {}, signal), { code: 'CATALOG_UNAVAILABLE' });
  await service.dispose();
});

test('communication settings require a readable catalog and remain isolated per catalog', () => {
  for (const invalid of [null, undefined, 'bad', {}, {load:true}]) {
    assert.throws(() => communicationSettingsFor(invalid as any), { status: 'CATALOG_UNAVAILABLE' });
  }
  const catalog = { load: async () => ({models:[],sources:[]}) };
  const first = communicationSettingsFor(catalog as any);
  assert.equal(communicationSettingsFor(catalog as any), first);
  assert.notEqual(communicationSettingsFor({...catalog} as any), first);
});

test('a selected old publication never inherits pending draft findings', () => {
  const controller = new TestingController(async () => ({}), async () => ({}));
  const source = { ...draft, name: '已发布细则', revision: 'r1' };
  const summary = testingAgentSummary({ ...controller.getSnapshot(), modelId: 'A', draft, phase: 'review',
    viewingRelease: true, preflight: { errors: ['草稿问题'], warnings: [], frozen_steps: [] },
    publication: { specification_id: draft.specification_id, publication_revision: 1, specification: source } });
  assert.match(JSON.stringify(summary), /已发布细则/);
  assert.doesNotMatch(JSON.stringify(summary), /草稿问题|触发验证/);
  assert.equal(testingAgentSummary({ ...controller.getSnapshot(), modelId: 'B', draft }), null);
});

test('a late cleanup cannot erase a newer pane and delayed model checks cannot resurrect stale context', async () => {
  const ctx = new TestingAgentContext(async () => 'A');
  const current = { owner: 'new', sessionId: 's', summary: { name: 'new' }, open: true };
  ctx.update('A', current);
  ctx.update('A', { ...current, owner: 'old', summary: null, open: false });
  assert.match((await ctx.read('s', signal))!, /new/);
  const pending = ctx.read('s', signal);
  ctx.clear();
  assert.equal(await pending, undefined);
});
