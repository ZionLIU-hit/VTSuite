import assert from 'node:assert/strict';
import test from 'node:test';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import { createProtocolDraft } from '../packages/vtsuite-telecommand-ui/src/protocol-draft.js';
import { lookupPatch } from '../packages/vtsuite-telecommand-ui/src/zlq-header-editor-model.js';
import { formatHeaderHex, headerNumber, headerOptions, parseHeaderHex } from '../packages/vtsuite-telecommand-ui/src/zlq-header.js';

test('header HEX entry and existing decimal persistence use separate number conventions', () => {
  assert.equal(parseHeaderHex('84', 8), 132);
  assert.equal(headerNumber({ packet_role: 'service_type' }, '84'), 84);
  assert.equal(headerNumber({ packet_role: 'destination_address' }, '综2'), 0x0418);
  assert.equal(headerNumber({ packet_role: 'destination_address' }, '图导（0420）'), 0x0420);
  assert.equal(parseHeaderHex('0x04 18', 16), 1048);
  assert.equal(parseHeaderHex('fe', 8), 254);
  assert.equal(formatHeaderHex('132', 8), '84');
  assert.equal(formatHeaderHex('84', 8), '54');
  assert.equal(formatHeaderHex('0x418', 16), '0418');
  assert.equal(formatHeaderHex(parseHeaderHex('FFEEDDCCBB', 40), 40), 'FFEEDDCCBB');
  for (const invalid of ['0x', '', '-1', 'xyz', '100', '1.5']) assert.equal(parseHeaderHex(invalid, 8), undefined);
});

test('changing a business lookup only propagates the choices to ZLQ in a detached library snapshot', async () => {
  const original = (globalThis as any).window;
  (globalThis as any).window = { innerWidth: 1280 };
  const library = { subscribe: () => () => {}, getSnapshot: () => ({ selectedId: 'test' }) };
  const controller = new TelecommandController(library as any, async () => ({ status: 'OK' }));
  try {
    const commands = ['A', 'B', 'C', 'D'].map((id, index) => ({
      command_id: id, name: id, packet_format: id === 'C' ? 'tw2' : 'zlq', binary_passthrough: id === 'D',
      parameters: [
        { name: 'type', packet_role: 'service_type', initial_value: index + 1 },
        { name: 'dst', packet_role: 'destination_address', initial_value: 0x0404 },
      ],
    }));
    const draft = createProtocolDraft({ resourceId: 'r', version: '1', commands });
    controller.patch({ protocolDraft: draft, protocol: { status: 'OK', resourceId: 'r' },
      commandId: 'A', definition: commands[0], fieldCount: 2 });
    const choices = [{ label: 'custom', value: 0xfe }];
    controller.editField(0, lookupPatch(commands[0].parameters[0], choices));
    controller.editField(1, lookupPatch(commands[0].parameters[1], []));
    const snapshot = controller.snapshotForExport();
    assert.deepEqual([...snapshot.changed].sort(), ['A', 'B']);
    assert.deepEqual(headerOptions(snapshot.commands[0].parameters[1]), []);
    assert.deepEqual(headerOptions(snapshot.commands[1].parameters[0]), choices);
    assert.equal(snapshot.commands[1].parameters[0].initial_value, 2);
    assert.deepEqual(snapshot.commands[1].parameters[1], commands[1].parameters[1]);
    assert.deepEqual(snapshot.commands.slice(2), commands.slice(2));
    assert.deepEqual(draft.commands, commands);
    assert.equal(draft.changed.size, 0);
  } finally {
    await controller.dispose();
    if (original === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = original;
  }
});
