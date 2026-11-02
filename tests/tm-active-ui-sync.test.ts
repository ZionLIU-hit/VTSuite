import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { RuntimeManager } from '../packages/vtsuite-runtime-host/src/manager.js';
import { TelemetryService } from '../packages/vtsuite-telemetry/src/service.js';
import { TelemetryController } from '../packages/vtsuite-telemetry-ui/src/controller.js';
import { newTelemetryProtocol } from '../packages/vtsuite-telemetry-ui/src/protocol-defaults.js';
import type { LibraryController } from '../packages/vtsuite-library-ui/src/client.js';

test('UI adopts Agent activation through snapshots, preserves live samples and protects local drafts', async () => {
  const root = path.resolve('.local/tests/tm-active-ui', randomUUID()); await mkdir(root, { recursive: true });
  const signal = new AbortController().signal, library = createServices({ catalogPath: path.join(root, 'catalog.json') });
  const model = await library.catalog.create({ name: 'UI与Agent激活协议同步' }, signal);
  await library.catalog.change(signal, c => { c.models.find(m => m.id === model.id)!.rootPath = root; });
  const source = await library.catalog.register({ modelId: model.id, path: root, resourceKind: 'tm_protocol' }, signal);
  const runtime = new RuntimeManager({ executable: path.resolve(process.env.VTSUITE_TEST_RUNTIME ?? 'packages/vtsuite-all/runtime/vtsuite-runtime.exe'), stateDirectory: path.join(root, 'runtime') });
  const service = new TelemetryService(runtime, library); await service.initialize();
  const call = (method: string, args: Record<string, unknown> = {}) => service.forModel(method, { ...args, modelId: model.id }, signal);
  const methods: string[] = [];
  const uiLibrary = { getSnapshot: () => ({ selectedId: model.id, sources: [], models: [model] }), subscribe: () => () => {} } as unknown as LibraryController;
  const controller = new TelemetryController(uiLibrary, async (operation, args): Promise<any> => {
    if (operation === 'api') { methods.push(String(args.method)); return call(String(args.method), args); }
    if (operation === 'synchronize') return service.synchronize(args, signal);
    throw new Error('Unexpected UI operation: ' + operation);
  });
  const protocol = (name: string) => ({ ...newTelemetryProtocol({ protocolId: name, protocolName: name }), telemetry: [{ id: 'A', name, dataType: 'UInt8', streamPosition: 0, declaredLength: 1 }] });
  try {
    const first = await call('tm.protocol.create', { protocol: protocol('Agent协议一'), saveTo: { sourceId: source.id, relativePath: 'one.json' }, activate: true });
    await call('tm.decode', { resourceId: first.resourceId, hex: '2A', apply: true });
    controller.visible([{ sourceId: '', packetId: '', telemetryId: 'A' }]);
    await controller.poll();
    assert.equal(controller.getSnapshot().protocol?.resourceId, first.resourceId);
    assert.equal(controller.getSnapshot().definitions[0].name, 'Agent协议一');
    assert.equal(Object.values(controller.getSnapshot().values)[0].rawValue, '42');
    assert.equal(methods.includes('tm.protocol.open'), false, 'adopting an already active protocol must not reactivate it');

    const second = await call('tm.protocol.create', { protocol: protocol('Agent协议二'), saveTo: { sourceId: source.id, relativePath: 'two.json' }, activate: true });
    await controller.poll();
    assert.equal(controller.getSnapshot().protocol?.resourceId, second.resourceId);
    assert.equal(controller.getSnapshot().definitions[0].name, 'Agent协议二');
    assert.equal(Object.values(controller.getSnapshot().values)[0].hasData, false);

    controller.edit(0, { ...controller.getSnapshot().definitions[0], name: '本地未保存草稿' });
    await call('tm.protocol.patch', { resourceId: second.resourceId, version: second.version, changes: [{ index: 0, definition: { id: 'A', name: 'Agent已保存的新名称', dataType: 'UInt8', streamPosition: 0, declaredLength: 1 } }] });
    await controller.poll();
    assert.equal(controller.getSnapshot().definitions[0].name, '本地未保存草稿');
    assert.equal(controller.getSnapshot().dirty, true); assert.equal(controller.getSnapshot().externalChange, true);
    await controller.reloadChangedProtocol(); await controller.poll();
    assert.equal(controller.getSnapshot().definitions[0].name, 'Agent已保存的新名称');
    assert.equal(controller.getSnapshot().externalChange, false); assert.equal(controller.getSnapshot().error, '');
    controller.edit(0, { ...controller.getSnapshot().definitions[0], name: '切换前的本地草稿' });
    const third = await call('tm.protocol.create', { protocol: protocol('Agent协议三'), saveTo: { sourceId: source.id, relativePath: 'three.json' }, activate: true });
    await call('tm.decode', { resourceId: third.resourceId, hex: '32', apply: true });
    await controller.poll();
    assert.equal(controller.getSnapshot().externalChange, true);
    const beforeReload = methods.length;
    await controller.reloadChangedProtocol(); await controller.poll();
    assert.equal(controller.getSnapshot().protocol?.resourceId, third.resourceId);
    assert.equal(controller.getSnapshot().definitions[0].name, 'Agent协议三');
    assert.equal(controller.getSnapshot().dirty, false);
    assert.equal(Object.values(controller.getSnapshot().values)[0].rawValue, '50');
    assert.equal(methods.slice(beforeReload).includes('tm.protocol.open'), false, 'reload after an Agent switch must adopt the active document and preserve its live samples');
  } finally { controller.dispose(); await service.dispose(); await runtime.stop(); }
});
