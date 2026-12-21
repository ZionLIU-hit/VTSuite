import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { EventsService } from '../packages/vtsuite-events/src/index.js';
import { TelecommandService } from '../packages/vtsuite-telecommand/src/service.js';
import { tcFixture } from './tc-fixtures.js';

test('host persists the selected EB90 layout and previews complete bytes through a runtime restart, without dispatch', async t => {
  const fixture = await tcFixture();
  const signal = new AbortController().signal;
  const library = createServices({ catalogPath: path.join(fixture.root, 'catalog.json') });
  const model = await library.catalog.create({ name: '封装检查' }, signal);
  await library.catalog.change(signal, data => { data.models.find(item => item.id === model.id)!.rootPath = fixture.resources; });
  // New models have no implicit destination. Seed the legacy loopback
  // interface exercised by this restart test before asking for its settings.
  const dir = path.join(fixture.resources, '.vtsuite');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'communications.json'), JSON.stringify({
    schemaVersion: 1, revision: randomUUID(),
    standard: { targetType: 'standard', host: '127.0.0.1', port: 50006, mode: 'simulation', enabled: true,
      wrapStandard: false, standardPrefixEncoding: 'hex', standardPrefix: 'EB65EB65' },
    dynamics: { targetType: 'dynamics', enabled: false, deleted: true },
  }));
  const file = path.join(fixture.resources, 'sample.bin');
  await writeFile(file, Buffer.from([1, 2, 3]));
  const binary = await library.catalog.register({ modelId: model.id, path: file, resourceKind: 'command_library', category: '协议与配置' }, signal);
  const service = new TelecommandService(fixture.manager, library, new EventsService(fixture.manager, library));
  t.after(async () => { await service.dispose(); await fixture.dispose(); });
  await service.initialize();
  const call = (method: string, args: Record<string, unknown> = {}) => service.forModel(method, { modelId: model.id, ...args }, signal);
  const id = resourceId(binary.id, '');
  const prepare = async () => {
    const list = await call('tc.interface.list');
    const rows = list.interfaces as { configuration: { interfaceId: string; legacyTarget?: string } }[];
    const standard = rows.find(row => row.configuration.legacyTarget === 'standard')!.configuration;
    return call('tc.send.prepare', { resourceId: id, requestId: randomUUID(),
      interfaceId: standard.interfaceId, interfaceRevision: list.revision });
  };
  for (const [standardEnvelope, expected] of [
    ['zlq_eb90', 'EB90EB901B0000000000000001000000010000005315200000001104010203B6030000'],
    ['dms_eb90', 'EB90EB901B000000AA0001000000010000000000531520000000110401020360040000'],
  ]) {
    const current = await call('tc.interface.describe', { targetType: 'standard' });
    const configuration = { ...current.configuration as Record<string, unknown>, wrapStandard: true, standardEnvelope };
    const saved = await call('tc.interface.update', { targetType: 'standard', configuration, expectedRevision: current.revision });
    assert.equal(saved.status, 'OK');
    await fixture.manager.restart();
    const result = await prepare();
    assert.equal(result.status, 'PENDING_AUTH');
    const request = result.request as Record<string, unknown>;
    assert.equal((request.target as Record<string, unknown>).standardEnvelope, standardEnvelope);
    assert.equal(String(request.commandHex).replaceAll(' ', ''), '010203');
    assert.equal(String(request.hex).replaceAll(' ', ''), expected);
    const aborted = await call('tc.command.abort', { requestId: request.requestId });
    assert.equal(aborted.status, 'OK');
    assert.equal((aborted.request as Record<string, unknown>).state, 'CANCELLED');
  }
});
