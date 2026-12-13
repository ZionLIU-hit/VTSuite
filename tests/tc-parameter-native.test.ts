import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { newZlqCommand } from '../packages/vtsuite-telecommand-ui/src/packet-format.js';
import { injectionName, isParameterInjection } from '../packages/vtsuite-telecommand-ui/src/parameter-table.js';
import { tcFixture } from './tc-fixtures.js';

test('ZLQ 参数注入通过原生内核生成，奇数补偶与 CK1 CK2 按参考字节核对', async t => {
  const f = await tcFixture();
  t.after(() => f.dispose());
  const template = await f.call('tc.protocol.template', { generatorType: 'normal', packetFormat: 'zlq' });
  const command = newZlqCommand(template.definition as Record<string, any>, 'parameter_injection');
  await writeFile(f.protocolPath, JSON.stringify({ commands: [command] }));
  const q = { protocolResourceId: f.protocolResourceId, commandId: (template.definition as any).command_id };
  await f.call('tc.protocol.open', q);
  const stored = await f.call('tc.command.describe', q);
  assert.equal(isParameterInjection(stored.definition as Record<string, any>), true);
  const input = { ...q, parameters: { [injectionName]: '00120100120000C03F1234EB90146F' } };
  const preview = await f.call('tc.command.preview', input);
  assert.equal(preview.checksumValid, true);
  assert.equal(String(preview.hex).replaceAll(' ', ''), '1B18C000001B3084030000000000040400120100120000C03F1234EB90146FAA9D7D');
  await assert.rejects(f.call('tc.command.preview', { ...q, parameters: {} }));
});
