import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { RuntimeManager } from '../packages/vtsuite-runtime-host/src/manager.js';
import { TelemetryService } from '../packages/vtsuite-telemetry/src/service.js';
import { TelemetryController } from '../packages/vtsuite-telemetry-ui/src/controller.js';
import type { LibraryController } from '../packages/vtsuite-library-ui/src/client.js';

test('single telemetry New creates an unsaved editor draft and registers its JSON only when saved', async t => {
  const root = path.resolve('.local/tests/tm-new-protocol-draft', randomUUID());
  await mkdir(root, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const catalog = createServices({ catalogPath: path.join(root, 'catalog.json') });
  const model = await catalog.catalog.create({ name: '协议新建草稿' }, signal);
  const directoryPath = path.join(root, '协议');
  await mkdir(directoryPath);
  const folder = await catalog.catalog.register({ modelId: model.id, path: directoryPath,
    category: '协议与配置', resourceKind: 'tm_protocol' }, signal);
  const manager = new RuntimeManager({
    executable: path.resolve(process.env.VTSUITE_TEST_RUNTIME ?? 'packages/vtsuite-all/runtime/vtsuite-runtime.exe'),
    stateDirectory: path.join(root, 'runtime'),
  });
  const service = new TelemetryService(manager, catalog);
  await service.initialize();
  const sources: any[] = [folder];
  const library = {
    getSnapshot: () => ({ selectedId: model.id, models: [model], sources }),
    subscribe: () => () => {},
    async refresh() { sources.splice(0, sources.length, ...(await catalog.catalog.load(signal)).sources as never[]); },
  } as unknown as LibraryController;
  const controller = new TelemetryController(library, async (operation, args) => {
    if (operation === 'api') return service.forModel(String(args.method), args as Record<string, any>, signal) as Promise<any>;
    if (operation === 'synchronize') return service.synchronize(args as Record<string, any>, signal) as Promise<any>;
    return service.status() as Promise<any>;
  });
  try {
    assert.equal(controller.beginNewProtocolDraft(), true);
    assert.equal(controller.getSnapshot().editor?.isNew, true);
    assert.equal(controller.getSnapshot().editor?.definitions.length, 0);
    assert.equal((await catalog.catalog.load(signal)).sources.some(source => source.type === 'file'), false,
      'opening the new editor creates no empty file or catalog registration');
    controller.operate({ kind: 'insert', index: 0, definition: {
      id: 'TM001', name: '待保存字段', dataType: 'UInt8', streamPosition: 0,
      streamBit: 7, bitWidth: 8, declaredLength: 1, subsystem: '合成',
    } });
    assert.equal((await catalog.catalog.load(signal)).sources.some(source => source.type === 'file'), false,
      'editing the draft still does not create the protocol file');
    await controller.save({ sourceId: folder.id, relativePath: '新建草稿.json' });
    const saved = await catalog.catalog.load(signal);
    const registered = saved.sources.find(source => source.type === 'file' && source.absolutePath === path.join(directoryPath, '新建草稿.json'));
    assert.equal(registered?.resourceKind, 'tm_protocol');
    assert.equal(registered?.modelId, model.id);
    assert.equal(JSON.parse(await readFile(registered!.absolutePath, 'utf8')).telemetry[0].id, 'TM001');
    assert.equal(controller.getSnapshot().protocol?.resourceId, resourceId(registered!.id, ''),
      'saving registers the protocol, opens it and leaves the user in its editor');
    assert.equal(controller.getSnapshot().editor?.isNew, undefined);
    assert.equal(controller.getSnapshot().editor?.definitions[0].id, 'TM001');
  } finally {
    controller.dispose();
    await service.dispose();
  }
});
