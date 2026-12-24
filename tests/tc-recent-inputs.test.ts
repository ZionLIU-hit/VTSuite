import test from 'node:test';
import assert from 'node:assert/strict';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';

function fixture() {
  const records = new Map<string, Record<string, any>>(), writes: string[] = [];
  let selectedId = 'm1', sync = () => {}, delay: Promise<void> | undefined;
  const library = { getSnapshot: () => ({ selectedId }), subscribe: (fn: () => void) => { sync = fn; return () => {}; } };
  const c = new TelecommandController(library as any, async (_, args) => {
    const key = [args.modelId, args.protocolResourceId, args.commandId].join('/');
    switch (args.method) {
      case 'tc.protocol.snapshot':
        return { status: 'OK', version: '1', commands: ['A', 'B'].map(command_id => ({ command_id, name: command_id,
          parameters: [{ name: '模式', input_type: 'uint08', output_type: 'uint08' }, { name: '时间', input_type: 'uint16', output_type: 'uint16Inv', byte_order: 'little' }] })) };
      case 'tc.command.inputs.put':
        writes.push((args.values as Record<string, string>).时间);
        if (delay) { const wait = delay; delay = undefined; await wait; }
        records.set(key, { values: args.values, bindings: args.bindings });
        return { status: 'OK', bindings: args.bindings };
      case 'tc.command.inputs.get': return { status: 'OK', ...records.get(key) };
      case 'tc.command.inputs.clear': records.delete(key); break;
    }
    return { status: 'OK', version: '1' };
  });
  return { c, writes, records, model(id: string) { selectedId = id; sync(); },
    delayNext() { let release!: () => void; delay = new Promise<void>(done => { release = done; }); return release; },
    async open(id = 'p') { await c.openProtocol(id, true); await c.selectCommand('A', true, 'generate'); } };
}

test('immediate protocol, command and model switches store recent input under the previous owner', async t => {
  const { c, records, open, model } = fixture();
  t.after(() => c.dispose());
  await open();
  c.setValue('时间', '0x');
  await open('p2');
  assert.deepEqual(records.get('m1/p/A')?.values, { 时间: '0x' });
  assert.deepEqual(c.getSnapshot().values, {});
  c.setValue('时间', '12');
  await c.selectCommand('B', true, 'generate');
  c.setValue('时间', '23');
  model('m2');
  assert.deepEqual(records.get('m1/p2/B')?.values, { 时间: '23' });
  await open('p2');
  assert.deepEqual(c.getSnapshot().values, {});
  c.setValue('时间', '34');
  await c.closeProtocol();
  assert.deepEqual(records.get('m2/p2/A')?.values, { 时间: '34' });
  model('m1');
  await c.selectCommand('A', true, 'generate');
  assert.deepEqual(c.getSnapshot().values, { 时间: '12' });
  await open();
  assert.deepEqual(c.getSnapshot().values, { 时间: '0x' });
});

test('leaving generation flushes even before the input blur or autosave timer', async t => {
  const { c, records, open } = fixture();
  t.after(() => c.dispose());
  await open();
  c.setValue('时间', '42');
  c.patch({ page: 'edit' });
  assert.deepEqual(records.get('m1/p/A')?.values, { 时间: '42' });
  await c.closeProtocol();
  await open();
  assert.deepEqual(c.getSnapshot().values, { 时间: '42' });
  await c.clearValues();
  await c.closeProtocol();
  await open();
  assert.deepEqual(c.getSnapshot().values, {});
});

test('racing blur, retyping and immediate exit serialize writes and keep the last value', async () => {
  const { c, writes, records, delayNext, open } = fixture();
  await open();
  const release = delayNext();
  c.setValue('时间', '1');
  const blur = c.flushValues();
  c.setValue('时间', '12');
  const exit = c.dispose();
  release();
  await Promise.all([blur, exit]);
  assert.deepEqual(writes, ['1', '12']);
  assert.deepEqual(records.get('m1/p/A')?.values, { 时间: '12' });
});

test('clear waits for a pending save and cannot be undone by a late response', async t => {
  const { c, writes, records, delayNext, open } = fixture();
  t.after(() => c.dispose());
  await open();
  const release = delayNext();
  c.setValue('时间', '42');
  const blur = c.flushValues();
  const clear = c.clearValues();
  await new Promise(resolve => setImmediate(resolve));
  release();
  await Promise.all([blur, clear]);
  assert.deepEqual(writes, ['42']);
  assert.equal(records.has('m1/p/A'), false);
  assert.deepEqual(c.getSnapshot().values, {});
});
