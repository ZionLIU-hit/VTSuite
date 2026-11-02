import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { RuntimeManager } from '../packages/vtsuite-runtime-host/src/manager.js';
import { TelemetryService } from '../packages/vtsuite-telemetry/src/service.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
const execute = promisify(execFile);
const runtime = path.resolve(process.env.VTSUITE_TEST_RUNTIME ?? 'packages/vtsuite-all/runtime/vtsuite-runtime.exe');
async function fixture() {
  const root = path.resolve('.local/tests/tm-word-remap', randomUUID()); await mkdir(root, { recursive: true });
  const signal = new AbortController().signal, library = createServices({ catalogPath: path.join(root, 'catalog.json') });
  const model = await library.catalog.create({ name: '合成Word映射回归' }, signal);
  await library.catalog.change(signal, c => { c.models.find(m => m.id === model.id)!.rootPath = root; });
  const source = await library.catalog.register({ modelId: model.id, path: root, resourceKind: 'tm_protocol', category: '协议与配置' }, signal);
  const manager = new RuntimeManager({ executable: runtime, stateDirectory: path.join(root, 'runtime') });
  const service = new TelemetryService(manager, library); await service.initialize();
  return { root, source, call: (method: string, args: Record<string, unknown> = {}) => service.forModel('tm.' + method, { ...args, modelId: model.id }, signal), async dispose() { await service.dispose(); await manager.stop(); } };
}
const desktopFields = [
  { id: 'TM001', name: '电压_Agent确认', sourceSymbol: 'Voltage', unit: 'V', dataType: 'UInt8', streamPosition: 0, declaredLength: 1, bitWidth: 8, bitNumbering: 'LSB0' },
  { id: 'TM002', name: '工作状态', sourceSymbol: 'Mode', unit: '', dataType: 'UInt8', streamPosition: 1, streamBit: 7, declaredLength: 1, bitWidth: 8, bitNumbering: 'LSB0', endianness: 'BigEndian', conversion: { scale: 1, bias: 0 }, enumMapping: { '7': '正常运行' } },
];
const document = (telemetry: any[]) => ({ protocolId: 'word-remap-regression', protocolName: 'Desktop验收协议', schemaVersion: '2.0', telemetry });
const semantics = (result: any) => Object.fromEntries(result.items.map((item: any) => [item.telemetryId, { raw: item.rawValue === null ? null : String(item.rawValue), engineering: item.engineeringValue === null ? null : String(item.engineeringValue), display: item.displayValue, quality: item.quality, unit: item.unit }]));
async function roundTripRemapping(fields: any[], hex: string) {
  const f = await fixture();
  try {
    const original = await f.call('protocol.create', { protocol: document(fields), saveTo: { sourceId: f.source.id, relativePath: 'original.json' } });
    const baseline = await f.call('decode', { resourceId: original.resourceId, hex });
    await f.call('protocol.export', { resourceId: original.resourceId, saveTo: { sourceId: f.source.id, relativePath: 'protocol.docx' } });
    await execute(path.join(path.dirname(runtime), 'python/python.exe'), ['-c', 'from docx import Document\nfrom docx.shared import Inches\nimport sys\np=sys.argv[1]\nd=Document(p)\nfor t in d.tables:\n t.add_column(Inches(1))\n t.rows[0].cells[-1].text="备用名称"\n for r in t.rows[1:]: r.cells[-1].text="映射名称_"+r.cells[1].text\nd.save(p)', path.join(f.root, 'protocol.docx')]);
    const imported = await f.call('protocol.import', { resourceId: resourceId(f.source.id, 'protocol.docx') });
    const table = await f.call('protocol.importTablePage', { draftId: imported.draftId });
    const mapping = table.table.header_mapping, tableIndex = table.table.table_index;
    const same = await f.call('protocol.importRemap', { draftId: imported.draftId, tableIndex, fieldToColumn: mapping });
    assert.equal(same.valid, true, JSON.stringify(same.issues));
    const changed = await f.call('protocol.importRemap', { draftId: imported.draftId, tableIndex, fieldToColumn: { ...mapping, name: table.table.headers.length - 1 } });
    assert.equal(changed.valid, true, JSON.stringify(changed.issues));
    const valid = await f.call('protocol.importValidate', { draftId: imported.draftId }); assert.equal(valid.valid, true, JSON.stringify(valid.issues));
    const saved = await f.call('protocol.importConfirm', { draftId: imported.draftId, saveTo: { sourceId: f.source.id, relativePath: 'restored.json' } });
    const restored = await f.call('decode', { resourceId: saved.resourceId, hex });
    console.log(JSON.stringify({ hex, baseline: semantics(baseline), afterRemapping: semantics(restored) }));
    assert.deepEqual(semantics(restored), semantics(baseline), 'same mapping and name-only mapping must retain wire/conversion/enum decode semantics');
    const formal = JSON.parse(await readFile(path.join(f.root, 'restored.json'), 'utf8'));
    assert.ok(formal.telemetry.every((d: any) => d.name === '映射名称_' + d.id));
    assert.ok(formal.telemetry.every((d: any) => d.conversion?.scale !== null), 'configured identity must not turn into unconfigured null');
  } finally { await f.dispose(); }
}
test('actual Desktop-shaped identity and enum definitions retain HEX 6307 semantics after Word original/name-only remapping', async () => roundTripRemapping(desktopFields, '6307'));
test('Word remapping preserves 3-bit MSB0 enum and Linear formula semantics', async () => roundTripRemapping([
  ...desktopFields,
  { id: 'BIT3', name: '独立三位域', dataType: 'UInt8', streamPosition: 2, streamBit: 3, declaredLength: 1, bitWidth: 3, bitNumbering: 'MSB0', semanticType: 'BitField', enumMapping: { '5': '位域五' } },
  { id: 'LIN', name: '线性换算', dataType: 'UInt8', streamPosition: 3, declaredLength: 1, conversion: { formula: { type: 'Linear', parameters: { k: 4, b: 5 }, dependencies: ['raw'] } } },
], '6307D602'));
test('explicitly unconfigured scale does not return a fabricated identity engineering value', async () => {
  const f = await fixture();
  try {
    const created = await f.call('protocol.create', { protocol: document([{ ...desktopFields[0], conversion: { scale: null, bias: 0 } }]), saveTo: { sourceId: f.source.id, relativePath: 'unconfigured.json' } });
    const decoded = await f.call('decode', { resourceId: created.resourceId, hex: '63' });
    assert.equal(decoded.items[0].rawValue, '99');assert.equal(decoded.items[0].engineeringValue, null);assert.equal(decoded.items[0].displayValue, '');
  } finally { await f.dispose(); }
});
