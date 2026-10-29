import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tcFixture } from './tc-fixtures.js';

test('ordinary generation, artifact bytes and send prepare all use the validated empty optional input', async () => {
  const fixture = await tcFixture();
  try {
    const protocol = JSON.parse(await readFile(fixture.protocolPath, 'utf8'));
    const mode = protocol.commands[0].parameters[0];
    protocol.commands[0].parameters[0] = { ...mode, input_value: 77, output_value: 89, definition_default: '77', metadata: { definition_default: '77' }, required: false };
    const sourceBytes = Buffer.from(JSON.stringify(protocol)); await writeFile(fixture.protocolPath, sourceBytes);
    const input = { protocolResourceId: fixture.protocolResourceId, commandId: 'TC-DEMO', parameters: { Value: 513 }, targetType: 'standard' };
    await fixture.call('tc.protocol.open', input);
    const preview = await fixture.call('tc.command.preview', input);
    const generated = await fixture.call('tc.command.generate', input), artifact = (generated.artifacts as any[])[0];
    const artifactBytes = await fixture.call('tc.artifact.read', { artifactId: artifact.artifact_id });
    assert.equal(String(artifactBytes.hex).replaceAll(' ', ''), String(preview.hex).replaceAll(' ', ''));
    const interfaces = await fixture.call('tc.interface.update', { targetType: 'standard', configuration: { host: '127.0.0.1', port: 54322, mode: 'simulation', enabled: true, wrapStandard: false, maxDatagramBytes: 65507 } });
    assert.equal(interfaces.status, 'OK');
    const prepared = await fixture.call('tc.send.prepare', { ...input, requestId: randomUUID() });
    const request = prepared.request as Record<string, any>;
    assert.equal(prepared.status, 'PENDING_AUTH');
    assert.equal(request.hex.replaceAll(' ', ''), String(preview.hex).replaceAll(' ', ''));
    assert.equal(request.payloadHash, preview.payloadHash);
    assert.deepEqual(await readFile(fixture.protocolPath), sourceBytes, 'preview, generate and send prepare must not rewrite the protocol JSON');
    await assert.rejects(fixture.call('tc.command.preview', { ...input, parameters: {} }), (error: any) => error.code === 'PARAMETER_REQUIRED');
  } finally { await fixture.dispose(); }
});
