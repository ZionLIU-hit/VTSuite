import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { RuntimeManager } from '../packages/vtsuite-runtime-host/src/manager.js';
import { TelemetryService } from '../packages/vtsuite-telemetry/src/service.js';

function protocol(id: string, name: string) {
  return { schemaVersion: '2.0', protocolId: id, protocolName: id, telemetry: [{
    id, name, subsystem: 'Test', dataType: 'UInt8', streamPosition: 0, declaredLength: 1,
  }] };
}

async function readWholeDraft(service: TelemetryService, modelId: string,
  page: Record<string, any>, signal: AbortSignal) {
  const definitions = [...(page.definitions ?? [])];
  for (let offset = definitions.length; offset < Number(page.total);) {
    const part = await service.forModel('tm.protocol.importPage', {
      modelId, draftId: page.draftId, offset, limit: 200,
    }, signal);
    if (!part.definitions?.length) throw new Error('来源导入草稿分页不完整。');
    definitions.push(...part.definitions);
    offset = definitions.length;
  }
  return {
    ...page.protocol,
    telemetry: definitions.map(item => {
      const definition = { ...item };
      delete definition.identity;
      delete definition.index;
      return definition;
    }),
  };
}

test('protocol set import keeps per-source repair drafts and saves the complete set', async t => {
  const root = path.resolve('.local/tests/tm-import-set-source', randomUUID());
  await mkdir(root, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const library = createServices({ catalogPath: path.join(root, 'catalog.json') });
  const model = await library.catalog.create({ name: '协议集来源级修复' }, signal);
  const protocolDirectory = path.join(root, '协议与配置');
  await mkdir(protocolDirectory);
  const destination = await library.catalog.register({
    modelId: model.id, path: protocolDirectory, category: '协议与配置', resourceKind: 'tm_protocol',
  }, signal);
  const setPath = path.join(protocolDirectory, 'damaged.protocol-set.json');
  const originalSet = {
    documentType: 'vtm.protocol-set', schemaVersion: '1.0',
    protocolSetId: 'set-source-repair', protocolSetName: '同 ID 分源',
    sources: [
      { sourceId: 'sensor-a', groupName: '传感器 A', originalFilename: 'sensor-a.json',
        protocol: protocol('TM1', '') },
      { sourceId: 'sensor-b', groupName: '传感器 B', originalFilename: 'sensor-b.json',
        protocol: protocol('TM2', 'B 原始名称') },
    ],
  };
  await writeFile(setPath, JSON.stringify(originalSet, null, 2));
  const registered = await library.catalog.register({
    modelId: model.id, path: setPath, resourceKind: 'tm_protocol',
  }, signal);
  const service = new TelemetryService(new RuntimeManager({
    executable: path.resolve(process.env.VTSUITE_TEST_RUNTIME ?? 'packages/vtsuite-all/runtime/vtsuite-runtime.exe'),
    stateDirectory: path.join(root, 'runtime'),
  }), library);
  await service.initialize();
  const call = (method: string, args: Record<string, unknown> = {}) =>
    service.forModel('tm.' + method, { modelId: model.id, ...args }, signal) as Promise<Record<string, any>>;
  try {
    const start = await call('protocol.import', { resourceId: resourceId(registered.id, ''), limit: 20 });
    assert.equal(start.status, 'OK', JSON.stringify(start));
    assert.equal(start.protocolSetSourceId, 'sensor-a', 'select the source with an error by default');
    assert.ok(Number(start.errorTotal) > 0);
    assert.deepEqual((start.protocolSetSources as Record<string, any>[]).map(source => source.sourceId),
      ['sensor-a', 'sensor-b']);

    let sourceB = await call('protocol.importSource', {
      draftId: start.draftId, protocolSourceId: 'sensor-b', protocol: await readWholeDraft(service, model.id, start, signal),
    });
    assert.equal(sourceB.protocolSetSourceId, 'sensor-b');
    let draftB = await readWholeDraft(service, model.id, sourceB, signal);
    const reviewedB = await call('protocol.importValidate', {
      draftId: sourceB.draftId, protocol: draftB, confirmSource: true, confirmWarnings: true,
    });
    assert.equal(reviewedB.valid, true, JSON.stringify(reviewedB.issues));
    assert.equal(reviewedB.protocolSetAllSourcesReviewed, false);

    const sourceA = await call('protocol.importSource', {
      draftId: sourceB.draftId, protocolSourceId: 'sensor-a', protocol: draftB,
    });
    assert.equal(sourceA.protocolSetSourceId, 'sensor-a');
    const draftA = await readWholeDraft(service, model.id, sourceA, signal);
    assert.equal(draftA.telemetry[0].name, '');
    draftA.telemetry[0].name = '修复后的 A 名称';
    const reviewedA = await call('protocol.importValidate', {
      draftId: sourceA.draftId, protocol: draftA, confirmSource: true, confirmWarnings: true,
    });
    assert.equal(reviewedA.valid, true, JSON.stringify(reviewedA.issues));
    assert.equal(reviewedA.protocolSetAllSourcesReviewed, true);
    const saved = await call('protocol.importConfirm', {
      draftId: sourceA.draftId, protocol: draftA, saveTo: { sourceId: destination.id, relativePath: 'repaired.protocol-set.json' },
    });
    assert.equal(saved.status, 'OK', JSON.stringify(saved));
    assert.equal(saved.catalogResourceId, resourceId(saved.sourceId, ''));

    const stored = JSON.parse(await readFile(path.join(protocolDirectory, 'repaired.protocol-set.json'), 'utf8'));
    assert.deepEqual(stored.sources.map((source: Record<string, any>) => source.sourceId), ['sensor-a', 'sensor-b']);
    assert.deepEqual(stored.sources.map((source: Record<string, any>) => source.originalFilename), ['sensor-a.json', 'sensor-b.json']);
    assert.equal(stored.sources[0].protocol.telemetry[0].name, '修复后的 A 名称');
    assert.equal(stored.sources[1].protocol.telemetry[0].name, 'B 原始名称', 'untouched source protocol must be preserved');
    assert.deepEqual(JSON.parse(await readFile(setPath, 'utf8')), originalSet, 'the source set must remain untouched');
    const reopened = await call('protocol.open', { resourceId: saved.catalogResourceId, limit: 1 });
    assert.equal(reopened.status, 'OK');
    assert.equal(reopened.total, 2);
  } finally {
    await service.dispose();
  }
});
