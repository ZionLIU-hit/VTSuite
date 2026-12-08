import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { setup } from './telecommand-tools.test.js';
import { VtPolicy } from '../packages/vtsuite-telecommand/src/vt-policy.js';
import { apply as applyTelecommand } from '../packages/vtsuite-telecommand/src/index.js';
import { createTelecommandTools } from '../packages/vtsuite-telecommand/src/tools.js';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import { TelemetryService } from '../packages/vtsuite-telemetry/src/service.js';
import { createTelemetryTools } from '../packages/vtsuite-telemetry/src/tools.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';

test('VT policy persists independently, reports all missing values, labels inference, and cannot authorize physical sending', async () => {
  const f = await setup();
  try {
    await f.service.policy.set('ask');
    const unlinked = await f.service.policyForUi({ sessionId: 'unrelated-session' }, f.signal);
    assert.equal(unlinked.available, true);
    assert.equal(unlinked.mode, 'ask');
    assert.equal(f.service.promptForScope({ id: 'unrelated-session' }), '');
    const args = { protocolResourceId: f.protocol, commandId: 'TC-DEMO', parameters: { Mode: 1 } };
    const missing = await f.run('command_preview', { ...args, permissionMode: 'danger-full-access' });
    assert.equal(missing.status, 'VT_INPUT_REQUIRED'); assert.equal(missing.detail.action, 'ask_user');
    assert.deepEqual(missing.detail.missingFields, ['parameters.Value']);
    assert.equal((await f.run('runtime_status', { mode: 'infer' })).vtPolicy.mode, 'ask');
    await f.service.policy.set('infer');
    assert.equal((await f.service.policyForUi({}, f.signal)).mode, 'infer');
    const again = await f.run('command_preview', args); assert.equal(again.detail.action, 'infer_and_label');
    assert.equal((await f.run('command_generate', { ...args, parameters: { Mode: 1, Value: 7 } })).status, 'VT_INFERENCES_REQUIRED');
    const generated = await f.run('command_generate', { ...args, parameters: { Mode: 1, Value: 7 }, inferences: [{ field: 'parameters.Value', value: 7, basis: '本次隔离测试采用 7' }] });
    assert.equal(generated.status, 'OK'); assert.equal(generated.inferences.length, 1); assert.equal(generated.vtPolicy.mode, 'infer');
    const folder = await f.library.catalog.register({ modelId: f.model.id, path: f.resources, resourceKind: 'command_library' }, f.signal);
    const protocol = await f.run('protocol_describe', { protocolResourceId: f.protocol });
    const named = await f.run('command_generate', { ...args, parameters: { Mode: 1, Value: 7 }, inferences: [], saveTo: { sourceId: folder.id, relativePath: 'Agent_命名.bin', protocolVersion: protocol.version } });
    assert.equal(named.status, 'OK'); assert.equal(named.artifacts[0].name, 'Agent_命名.bin');
    const restored = new VtPolicy(f.service.policy.filename); await restored.load(); assert.equal(restored.mode, 'infer');
    assert.ok(createTelecommandTools(f.service).find(tool => tool.name.endsWith('_command_generate'))!.description.includes('VT：自动推理'));
    await assert.rejects(f.service.forAgent('tc.send.confirm', { requestId: 'not-authorized', approved: true }, 'session-tool-a', f.signal), error => (error as any).code === 'OPERATOR_ONLY');
    await assert.rejects(f.service.forAgent('vt_policy_set', { mode: 'infer' }, 'session-tool-a', f.signal), error => (error as any).code === 'OPERATOR_ONLY');
    const real = await f.run('interface', { operation: 'update', targetType: 'standard', configuration: { mode: 'real', enabled: true, host: '127.0.0.1', port: 39000 } });
    assert.equal(real.status, 'HUMAN_APPROVAL_REQUIRED');
  } finally { await f.dispose(); }
});

test('ordinary existing edits need no missing-field questionnaire; VT infer applies the reviewed draft without a DSH access-mode approval', async () => {
  const f = await setup();
  try {
    const before = await readFile(f.protocolPath);
    const opened = await f.run('protocol_describe', { protocolResourceId: f.protocol });
    const incomplete = await f.run('protocol_edit_propose', { protocolResourceId: f.protocol, expectedVersion: opened.version, changes: [{ commandId: 'NEW', definition: { command_id: 'NEW', name: '新定义', parameters: [] } }] });
    assert.equal(incomplete.status, 'VT_INPUT_REQUIRED'); assert.ok(incomplete.detail.missingFields.includes('format.checksum_bytes')); assert.deepEqual(await readFile(f.protocolPath), before);
    const proposed = await f.run('protocol_edit_propose', { protocolResourceId: f.protocol, expectedVersion: opened.version, changes: [{ commandId: 'TC-DEMO', commandPatch: { name: 'Agent 已更名' } }] });
    assert.equal(proposed.status, 'PROPOSED');
    assert.equal((await f.run('protocol_edit_apply', { draftId: proposed.draftId, expectedVersion: proposed.expectedVersion })).status, 'HUMAN_APPROVAL_REQUIRED');
    await f.service.policy.set('infer');
    const result = await f.service.applyAgentProposal({ draftId: proposed.draftId, expectedVersion: proposed.expectedVersion }, 'session-tool-a', f.signal, async () => { throw new Error('must not consult DSH approval in VT infer'); });
    assert.equal(result.status, 'OK'); assert.equal(result.authorization, 'VT_MODE_INFER'); assert.equal(result.approved, false);
    assert.equal(JSON.parse(await readFile(f.protocolPath, 'utf8')).commands[0].name, 'Agent 已更名');
    await f.service.refreshPolicySessions(); assert.ok(f.service.promptForScope({ id: 'session-tool-a' }).includes('VT：自动推理')); assert.equal(f.service.promptForScope({ id: 'unrelated-session' }), '');
  } finally { await f.dispose(); }
});

test('workbench reloads Agent and direct-file updates, preserves selected command/input/page, protects local drafts, and refreshes generated BINs', async () => {
  const previous = (globalThis as any).window; (globalThis as any).window = { innerWidth: 1280 };
  const f = await setup(); let controller: TelecommandController | undefined;
  try {
    let snapshot: any = { selectedId: f.model.id, models: [f.model], sources: [] };
    const library = { getSnapshot: () => snapshot, subscribe: () => () => {}, refresh: async () => { snapshot = { ...snapshot, sources: (await f.library.catalog.load(f.signal)).sources.map(source => ({ ...source, sourceId: source.id, exists: true })) }; } };
    controller = new TelecommandController(library as any, async (operation, args) => {
      if (operation === 'api') return f.service.forModel(String(args.method), args, f.signal) as any;
      if (operation === 'synchronize') return f.service.synchronize(args, f.signal);
      throw new Error('unexpected operation ' + operation);
    });
    await controller.openProtocol(f.protocol); await controller.selectCommand('TC-DEMO', true, 'edit');
    controller.setValue('Mode', 1); controller.setValue('Value', 7); await controller.flushValues();
    await controller.synchronizeResources();
    await f.service.policy.set('infer');
    const edit = async (name: string) => {
      const opened = await f.run('protocol_describe', { protocolResourceId: f.protocol });
      const draft = await f.run('protocol_edit_propose', { protocolResourceId: f.protocol, expectedVersion: opened.version, changes: [{ commandId: 'TC-DEMO', commandPatch: { name } }], inferences: [] });
      assert.equal(draft.status, 'PROPOSED'); assert.equal((await f.run('protocol_edit_apply', { draftId: draft.draftId, expectedVersion: draft.expectedVersion })).status, 'OK');
    };
    await edit('自动同步1'); await controller.synchronizeResources();
    assert.equal(controller.getSnapshot().definition?.name, '自动同步1'); assert.equal(controller.getSnapshot().commandId, 'TC-DEMO'); assert.equal(controller.getSnapshot().page, 'edit'); assert.equal(Number(controller.getSnapshot().values.Value), 7);
    controller.editField(1, { remark: '本地草稿' });
    await edit('自动同步2'); await controller.synchronizeResources();
    assert.equal(controller.getSnapshot().externalChange, true); assert.equal(controller.getSnapshot().edits[1].remark, '本地草稿'); assert.equal(controller.getSnapshot().definition?.name, '自动同步1');
    await controller.reloadProtocol(); assert.equal(controller.getSnapshot().modal?.kind, 'reload-changed');
    await controller.reloadProtocol(true); assert.equal(controller.getSnapshot().definition?.name, '自动同步2'); assert.equal(controller.getSnapshot().externalChange, false);
    const generated = await f.run('command_generate', { protocolResourceId: f.protocol, commandId: 'TC-DEMO', parameters: { Mode: 1, Value: 7 }, inferences: [] }); assert.equal(generated.status, 'OK');
    await controller.synchronizeResources(); assert.ok(controller.getSnapshot().bins.some(row => row.resourceId === generated.artifacts[0].resourceId));
    const document = JSON.parse(await readFile(f.protocolPath, 'utf8')); document.commands.push({ ...document.commands[0], command_id: 'DIRECT', name: '文件工具新增' }); await writeFile(f.protocolPath, JSON.stringify(document));
    await controller.reloadProtocol(); assert.equal(controller.getSnapshot().commandTotal, 2);
    document.commands.push({ ...document.commands[0], command_id: 'DIRECT2', name: '文件工具自动重载' }); await writeFile(f.protocolPath, JSON.stringify(document));
    await controller.synchronizeResources(); assert.equal(controller.getSnapshot().commandTotal, 3); assert.equal(controller.getSnapshot().commandId, 'TC-DEMO');
    await assert.rejects(f.service.synchronize({ modelId: f.model.id, protocolResourceId: 'vts1.' + Buffer.from(JSON.stringify([f.foreign.id, ''])).toString('base64url') }, f.signal), error => (error as any).code === 'MODEL_SCOPE_DENIED');
  } finally { await controller?.dispose(); await f.dispose(); (globalThis as any).window = previous; }
});

test('VT policy shares state with TM, injects system-prompt rules for linked & workspace sessions, and controls TM protocol apply', async () => {
  const f = await setup();
  const tmService = new TelemetryService(f.manager, f.library);
  await tmService.initialize();
  const disposers: Array<() => void> = [];
  try {
    assert.equal(f.service.policy, f.manager.policy);
    assert.equal(tmService.policy, f.manager.policy);

    await f.library.catalog.change(f.signal, data => {
      data.models.find(row => row.id === f.model.id)!.workspaceId = 'ws-model-a';
    });
    f.library.project.runtime = {
      async createWorkspace(root, title) { return { workspaceId: 'ws-model-a', path: root, title }; },
      async sessionWorkspace(sessionId) { return sessionId === 'workspace-new-session' ? 'ws-model-a' : undefined; },
    };

    let assembleHandler: ((assembly: any, context: any, next: () => Promise<any>) => Promise<any>) | undefined;
    const emitted: string[] = [];
    const mockCtx: any = {
      vtsuiteRuntime: f.manager,
      vtsuiteEvents: f.service.events,
      get: (name: string) => name === 'vtsuiteLibrary' ? f.library : undefined,
      provide: () => {},
      effect: (fn: () => (() => void) | void) => { const d = fn(); if (typeof d === 'function') disposers.push(d); },
      on: (event: string, fn: any) => { if (event === 'system-prompt/assemble') assembleHandler = fn; return () => {}; },
      emit: (event: string) => emitted.push(event),
      tools: { register: () => () => {} },
    };
    applyTelecommand(mockCtx);
    assert.ok(assembleHandler);

    const runAssemble = async (sessionId: string, withQuestionTool = false) => {
      const base = {
        sections: [] as Array<{ name: string; text: string; interpolate?: boolean }>,
        contexts: [] as Array<{ name: string; text: string; interpolate?: boolean }>,
        tools: withQuestionTool ? [{ name: 'ask_question', description: '', parameters: {} }] : [],
        variables: {},
      };
      return assembleHandler!(base, { agent: { id: sessionId }, signal: f.signal }, async () => base);
    };

    await f.manager.policy.set('ask');
    const unrelated = await runAssemble('unrelated-chat', true);
    assert.equal(unrelated.sections.length, 0);
    assert.equal(unrelated.contexts.length, 0);

    const askWs = await runAssemble('workspace-new-session', true);
    const askRule = askWs.sections.find((s: any) => s.name === 'vtsuite:vt-policy-rules')?.text ?? '';
    const askCtx = askWs.contexts.find((c: any) => c.name === 'vtsuite:vt-policy')?.text ?? '';
    assert.ok(askRule.includes('VT：询问'));
    assert.ok(askRule.includes('ask_question'));
    assert.ok(askCtx.includes('待确认清单'));

    const tmDir = path.join(f.root, 'tm-protocols');
    await mkdir(tmDir, { recursive: true });
    const tmSource = await f.library.catalog.register({ modelId: f.model.id, path: tmDir, resourceKind: 'tm_protocol' }, f.signal);
    const tmProtocol = { schemaVersion: '2.0', protocolId: 'tm-demo', protocolName: '遥测示例', telemetry: [{ id: 'TM1', name: '电压', dataType: 'UInt8', streamPosition: 0, declaredLength: 1 }] };
    const tmToolsAsk = createTelemetryTools(tmService, async () => false);
    const createAskTool = tmToolsAsk.find(t => t.name === 'vtsuite_tm_protocol_create')!;
    const applyAskTool = tmToolsAsk.find(t => t.name === 'vtsuite_tm_protocol_edit_apply')!;
    assert.ok(createAskTool.description.includes('VT：询问'));
    assert.ok(!createAskTool.description.includes('缺少类型/字节序/位置等信息时先询问用户'));
    assert.ok(applyAskTool.description.includes('VT：询问'));

    const created = await createAskTool.execute(
      { protocol: tmProtocol, saveTo: { sourceId: tmSource.id, relativePath: 'tm-demo.json' } },
      { signal: f.signal, agent: { id: 'session-tool-a' } } as never,
    ) as Record<string, any>;
    assert.equal(created.status, 'OK', JSON.stringify(created));
    assert.equal(created.vtPolicy.mode, 'ask');

    const unconfirmed = await tmService.forAgent(
      'tm.page.create',
      { name: '未确认页面', references: [], layout: {}, inferences: [{ field: 'layout', value: 'grid', basis: '猜测' }] },
      'session-tool-a',
      f.signal,
    ).catch(e => e);
    assert.equal((unconfirmed as any).code, 'VT_CONFIRMATION_REQUIRED');

    const tmResId = resourceId(created.sourceId, '');
    const described = await tmService.forAgent('tm.protocol.describe', { protocolResourceId: tmResId }, 'session-tool-a', f.signal);
    const proposed = await tmService.forAgent('agent.protocol.propose', {
      protocolResourceId: tmResId,
      expectedVersion: described.version,
      changes: [{ index: 0, definition: { ...tmProtocol.telemetry[0], name: '母线电压' } }],
    }, 'session-tool-a', f.signal);
    assert.equal(proposed.status, 'PROPOSED');

    const deniedApply = await tmService.applyAgentProposal(
      { draftId: proposed.draftId, expectedVersion: proposed.expectedVersion },
      'session-tool-a',
      f.signal,
      async () => false,
    ).catch(e => e);
    assert.equal((deniedApply as any).code, 'HUMAN_APPROVAL_REQUIRED');

    emitted.length = 0;
    await f.manager.policy.set('infer');
    assert.ok(emitted.includes('system-prompt/change'));

    const inferWs = await runAssemble('workspace-new-session', true);
    const inferRule = inferWs.sections.find((s: any) => s.name === 'vtsuite:vt-policy-rules')?.text ?? '';
    assert.ok(inferRule.includes('VT：自动推理'));
    assert.ok(inferRule.includes('《自动补充与推断清单》'));

    const tmToolsInfer = createTelemetryTools(tmService, async () => { throw new Error('must not ask approval in infer mode'); });
    assert.ok(tmToolsInfer.find(t => t.name === 'vtsuite_tm_protocol_create')!.description.includes('VT：自动推理'));

    const applied = await tmService.applyAgentProposal(
      { draftId: proposed.draftId, expectedVersion: proposed.expectedVersion },
      'session-tool-a',
      f.signal,
      async () => { throw new Error('must not ask approval in infer mode'); },
    );
    assert.equal(applied.status, 'OK');
    assert.equal(applied.authorization, 'VT_MODE_INFER');
    assert.equal(applied.approved, false);
    assert.equal(applied.vtPolicy.mode, 'infer');
  } finally {
    for (const d of disposers) d();
    f.library.project.runtime = undefined;
    await tmService.dispose();
    await f.dispose();
  }
});
