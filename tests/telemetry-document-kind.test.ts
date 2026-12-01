import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TelemetryDocumentKinds, classifyTelemetryDocument } from '../packages/vtsuite-library/src/telemetry-document-kind.js';

const protocol = (protocolName = '设备遥测') => ({
  documentType: 'vtm.telemetry-protocol',
  schemaVersion: '2.0',
  protocolName,
  telemetry: [],
});

const protocolSet = () => ({
  documentType: 'vtm.protocol-set',
  schemaVersion: '1.0',
  protocolSetId: 'set-1',
  protocolSetName: '试验协议集',
  sources: [{ sourceId: 'src-1', groupName: '设备遥测', originalFilename: 'device.json', protocol: protocol() }],
});

test('telemetry document kind comes from a complete supported document shape', () => {
  assert.equal(classifyTelemetryDocument(protocol()).kind, 'protocol');
  assert.equal(classifyTelemetryDocument(protocolSet()).kind, 'set');
  assert.equal(classifyTelemetryDocument({ documentType: 'vtm.protocol-set', sources: [] }).valid, false);
  assert.match(classifyTelemetryDocument({ ...protocol(), schemaVersion: '9.0' }).reason ?? '', /schemaVersion/);
  assert.match(classifyTelemetryDocument({ ...protocolSet(), sources: [{ ...protocolSet().sources[0], sourceId: ' ' }] }).reason ?? '', /sourceId/);
  assert.match(classifyTelemetryDocument({ ...protocolSet(), sources: [{ ...protocolSet().sources[0], protocol: protocolSet() }] }).reason ?? '', /不能嵌套/);
});

test('cached file classification follows a changed file and explicit invalidation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vtsuite-tm-kind-'));
  const file = path.join(root, 'protocol.json');
  const kinds = new TelemetryDocumentKinds();
  try {
    await writeFile(file, JSON.stringify(protocol()));
    assert.equal(await kinds.read(file), 'protocol');
    const misleadingName = path.join(root, 'looks-like-a-set.protocol-set.json');
    await writeFile(misleadingName, JSON.stringify(protocol()));
    assert.equal(await kinds.read(misleadingName), 'protocol', '文件名不能覆盖文档实际类型');
    const mislabeledJson = path.join(root, 'protocol.xml');
    await writeFile(mislabeledJson, JSON.stringify(protocol()));
    assert.equal(await kinds.read(mislabeledJson), 'protocol', '扩展名不能覆盖文档实际类型');
    await writeFile(file, JSON.stringify(protocolSet()));
    const future = new Date(Date.now() + 2000);
    await utimes(file, future, future);
    assert.equal(await kinds.read(file), 'set');
    kinds.invalidate(file);
    assert.equal((await kinds.inspect(file))?.name, '试验协议集');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
