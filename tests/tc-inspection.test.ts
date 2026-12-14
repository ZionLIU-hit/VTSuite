import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import { createProtocolDraft } from '../packages/vtsuite-telecommand-ui/src/protocol-draft.js';
import { InspectionPanel } from '../packages/vtsuite-telecommand-ui/src/decode-view.js';
import { compileInjection, injectionName, injectionField } from '../packages/vtsuite-telecommand-ui/src/parameter-table.js';
import { compileReplacement, replacementName } from '../packages/vtsuite-telecommand-ui/src/telemetry-replacement.js';

const items = [{ field: { name: '工作状态', type: 'uint8', little: false, row: 1, code: '0012', options: [{ value: '1', label: '开' }],
  variable: '', group: '', symbol: '', description: '', unit: '', initial: '' }, value: '1' }];
const rows = [{ address: '80001234', length: '4', offset: '-1' }, { address: '80001238', length: '2', offset: '' }];
const packet = { status: 'OK', protocolResourceId: 'p', protocolVersion: 'v1', commandId: 'C', targetType: 'standard',
  totalBytes: 3, payloadHash: 'original', hex: '00 12 01' };
function fixture(special?: Record<string, unknown>) {
  const library = { getSnapshot: () => ({ selectedId: 'M', sources: [] }), subscribe: () => () => {} };
  const calls: Record<string, any>[] = [];
  const injection = special?.kind === 'parameter_injection', replacement = special?.kind === 'telemetry_replacement';
  const definition = { command_id: 'C', name: '示例', target_type: 'standard',
    metadata: { parameter_injection: injection, telemetry_replacement: replacement },
    parameters: injection ? [injectionField()] : [{ name: replacement ? replacementName : 'n' }] };
  const parameters = injection ? { [injectionName]: compileInjection(items).hex } :
    replacement ? { [replacementName]: compileReplacement(rows).hex } : { n: 3 };
  const decoded = { status: 'UNIQUE_MATCH', matches: [{ command_id: 'C', parameters, special, businessRows: [{ name: 'n', value: 3 }] }] };
  const file = { resourceId: 'bin', payloadHash: 'original', status: 'OK', file: { name: '原始.bin', size: 3 },
    metadata: { payloadSemantics: 'command_payload', targetType: 'standard' } };
  const preview = { ...packet };
  const c = new TelecommandController(library as any, async (operation, args: any) => {
    assert.equal(operation, 'api');
    calls.push(args);
    switch (args.method) {
      case 'tc.protocol.open': return { status: 'OK', resourceId: 'p', version: 'v1' };
      case 'tc.protocol.snapshot': return { status: 'OK', commands: [definition], version: 'v1' };
      case 'tc.bin.verify': return { ...file };
      case 'tc.bin.read': return packet;
      case 'tc.bin.decode': return { ...file, decoded };
      case 'tc.command.preview': return preview;
      case 'tc.command.inputs.get': return { status: 'OK', values: { n: 9 } };
      case 'tc.command.decode': return { status: 'OK', decoded, protocolVersion: 'v1' };
      default: throw Error('Unexpected action ' + args.method);
    }
  });
  const protocol = { status: 'OK', resourceId: 'p', version: 'v1' };
  c.patch({ protocol, protocolDraft: createProtocolDraft({ ...protocol, commands: [definition as any] }) });
  const render = () => renderToStaticMarkup(createElement(InspectionPanel, { controller: c, state: c.getSnapshot() }));
  return { c, calls, parameters, file, preview, decoded, render };
}

test('catalogue and pending BIN share the inspector, with a transient copy and no writes', async t => {
  const { c, calls, render } = fixture(); t.after(() => c.dispose());
  await c.inspectCommand({ resourceId: 'bin' });
  assert.equal(c.getSnapshot().modal?.kind, 'inspection');
  assert.match(render(), /指令工作集 · 原始.bin/);
  assert.match(render(), /data-origin="catalog"/);
  c.patch({ modal: null });
  await c.enqueueBins(['bin']);
  await c.inspectCommand({ pendingKey: c.getSnapshot().currentPending });
  assert.equal(c.getSnapshot().modal?.kind, 'inspection');
  assert.match(render(), /待发区 · 原始.bin/);
  assert.match(render(), /data-origin="pending"/);
  assert.match(render(), /重新编辑/);
  await c.reeditDecoded();
  assert.equal(c.getSnapshot().page, 'generate', c.getSnapshot().error);
  assert.equal(c.getSnapshot().values.n, 3);
  c.setValue('n', 5);
  assert.equal(c.getSnapshot().values.n, 5);
  assert.equal(c.getSnapshot().valuesByCommand.C.n, 9);
  assert.equal(c.getSnapshot().pending[0].hash, 'original');
  assert.ok(!calls.some(a => /send|generate|inputs.set/.test(a.method)));
});

test('generated pending item keeps its snapshot, original values and source hash across re-edit', async t => {
  const { c, calls, parameters, render } = fixture({ kind: 'parameter_injection', source: 'snapshot', verified: true, items, tableRevision: 'old' });
  t.after(() => c.dispose());
  await c.selectCommand('C');
  c.patch({ values: parameters, specialSnapshot: { items, revision: 'old' }, preview: packet });
  c.enqueueGenerated();
  const key = c.getSnapshot().currentPending;
  await c.previewPending(key);
  assert.match(render(), /工作状态/);
  assert.match(render(), /1（开）/);
  assert.deepEqual(calls.find(item => item.method === 'tc.command.decode')?.specialSnapshot.items, items);
  await c.reeditDecoded();
  assert.equal(c.getSnapshot().reedit?.hash, 'original', c.getSnapshot().error);
  assert.deepEqual(c.getSnapshot().specialSnapshot, { revision: 'old', items, restoreHash: 'original' });
  await c.generate();
  assert.equal(c.getSnapshot().modal?.filename, '示例_副本.bin');
  assert.deepEqual(c.getSnapshot().modal?.args.specialSnapshot.items, items);
  c.patch({ modal: null });
  const original = structuredClone(c.getSnapshot().pending[0]);
  c.setValue(injectionName, '001203');
  assert.deepEqual(c.getSnapshot().pending[0], original);
  c.editQueue(key, 'clear');
  assert.equal(c.getSnapshot().decoded, undefined);
  assert.equal(c.getSnapshot().inspectedPending, undefined);
});

test('replacement inspector expands automatic offsets and restores row editing', async t => {
  const { c, render } = fixture({ kind: 'telemetry_replacement', source: 'payload', verified: true, rows });
  t.after(() => c.dispose());
  await c.previewBin('bin');
  assert.match(render(), /包 4 偏移/);
  assert.match(render(), /80001238<\/td><td>2<\/td><td>3/);
  await c.reeditDecoded();
  assert.deepEqual(c.getSnapshot().specialSnapshot?.rows, rows);
});

test('ambiguous, invalid or unverified matches cannot be confirmed or loaded', async t => {
  for (const status of ['AMBIGUOUS', 'CHECKSUM_FAILED', 'UNIQUE_MATCH']) {
    const { c, decoded, render } = fixture(status === 'UNIQUE_MATCH' ? { kind: 'parameter_injection', verified: false, issue: '缺少参数表' } : undefined);
    t.after(() => c.dispose());
    decoded.status = status;
    if (status === 'AMBIGUOUS') decoded.matches.push({ ...decoded.matches[0], command_id: 'D' });
    await c.previewBin('bin');
    assert.doesNotMatch(render(), /重新编辑<\/button>|复制解析结果/);
    await c.reeditDecoded();
    assert.equal(c.getSnapshot().page, 'catalog');
    assert.ok(c.getSnapshot().error);
  }
});

test('changed file, changed protocol and divergent preview all block re-editing', async t => {
  for (const changed of ['file', 'version', 'bytes']) {
    const { c, file, preview } = fixture();
    t.after(() => c.dispose());
    await c.previewBin('bin');
    if (changed === 'file') file.payloadHash = 'different';
    if (changed === 'version') preview.protocolVersion = 'v2';
    if (changed === 'bytes') preview.payloadHash = 'different';
    await c.reeditDecoded();
    assert.equal(c.getSnapshot().page, 'catalog');
    assert.ok(c.getSnapshot().error);
  }
});

test('memory blocks, dynamic cells and dump fields retain decoded values for the copy', async t => {
  const cases = [
    { generator_type: 'memory_write', parameters: { __vtc_memory_blocks: [{ address: '00102030', data: '1234abcd' }] }, text: /1234abcd/ },
    { generator_type: 'memory_write', parameters: { __vtc_memory_cells: [{ 字段一: 8, 字段二: '00001000' }] }, text: /字段二/ },
    { generator_type: 'memory_dump', parameters: { n: 3 }, text: /内存下卸/ },
  ];
  for (const { generator_type, parameters, text } of cases) {
    const { c, decoded, render } = fixture();
    t.after(() => c.dispose());
    Object.assign(decoded.matches[0], { generator_type, parameters });
    Object.assign(c.getSnapshot().protocolDraft!.commands[0], { generator_type });
    await c.previewBin('bin');
    assert.match(render(), text);
    await c.reeditDecoded();
    assert.equal(c.getSnapshot().definition?.generator_type, generator_type);
    assert.deepEqual(c.getSnapshot().values, parameters);
    assert.notEqual(c.getSnapshot().values, parameters);
  }
});

test('opening a protocol in the inspector stays on the same BIN and never sends it', async t => {
  const { c, calls, render } = fixture(); t.after(() => c.dispose());
  c.patch({ page: 'catalog', protocol: undefined, protocolDraft: undefined });
  await c.inspectCommand({ resourceId: 'bin' });
  assert.match(render(), /原始 HEX/);
  assert.equal(c.getSnapshot().decoded, undefined);
  await c.inspectWithProtocol('p');
  const s = c.getSnapshot();
  assert.equal(s.modal?.kind, 'inspection', s.error);
  assert.equal(s.page, 'catalog');
  assert.equal(s.binId, 'bin');
  assert.match(render(), /重新编辑/);
  assert.equal(calls.filter(a => a.method === 'tc.bin.decode').length, 1);
  assert.ok(!calls.some(a => /send|generate|inputs.set/.test(a.method)));
});
