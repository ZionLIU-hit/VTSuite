import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TelemetryDocumentKinds } from '../packages/vtsuite-library/src/telemetry-document-kind.js';
import type { LibraryController } from '../packages/vtsuite-library-ui/src/client.js';
import { TelemetryController } from '../packages/vtsuite-telemetry-ui/src/controller.js';
import { formatFromFilename, protocolFilename, replaceSourceConversion, sourceFormula } from '../packages/vtsuite-telemetry-ui/src/protocol-exchange.js';
import { displayCell, definitionClipboard } from '../packages/vtsuite-telemetry-ui/src/table.js';

test('telemetry workbook and legacy XLS open as import sources', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vt-tm-xlsx-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const kinds = new TelemetryDocumentKinds();
  for (const filename of ['协议.XLSX', '协议.xls']) {
    const file = path.join(root, filename);
    await writeFile(file, Buffer.from([80, 75]));
    assert.equal(await kinds.read(file), 'external');
  }
});

test('protocol paths preserve directories, base names and the chosen XML dialect', () => {
  assert.equal(protocolFilename('目录.xlsx/设备.2026.json', 'xlsx'), '目录.xlsx/设备.2026.xlsx');
  assert.equal(protocolFilename('设备.xlsx', 'xml'), '设备.xml');
  assert.equal(protocolFilename('设备', 'telemetryProtocol'), '设备.xml');
  assert.equal(formatFromFilename('设备.XML', 'telemetryProtocol'), 'telemetryProtocol');
  assert.equal(formatFromFilename('设备.XML', 'json'), 'xml');
  assert.equal(formatFromFilename('设备.XLSX', 'xml'), 'xlsx');
});

test('imported direct and multiplier functions are visible without adding a second expression', () => {
  for (const sourceFunction of ['Func007', 'Func0007', 'func007']) {
    const field = { sourceFunction, sourceCoefficient: '57.29578', conversion: { scale: 57.29578 } };
    assert.equal(displayCell(field, undefined, 'formula', 0), 'raw × 57.29578');
    assert.equal(definitionClipboard([field], 'formula'), 'raw × 57.29578');
    assert.equal(sourceFormula(field), sourceFunction);
    assert.deepEqual(field.conversion, { scale: 57.29578 });
    assert.equal(displayCell({ ...field, sourceCoefficient: '100/65535', conversion: { scale: 100/65535 } },
      undefined, 'formula', 0), 'raw × (100/65535)');
    const changed = replaceSourceConversion(field, { ...field, conversion: { scale: 2 } });
    assert.equal(displayCell(changed, undefined, 'formula', 0), 'raw × 2');
  }
  for (const sourceFunction of ['Func004', 'Func0004']) {
    assert.equal(displayCell({ sourceFunction }, undefined, 'formula', 0), sourceFunction + ' · 双精度直读');
  }
});

test('unknown codes display as unresolved while storage keeps the original spelling and coefficient', async () => {
  const lib = { getSnapshot: () => ({ selectedId: 'test' }), subscribe: () => () => {} } as unknown as LibraryController;
  const row = { id: 'T1', name: '开关', availability: 'conversion_unresolved', enabled: false,
    satelliteAttributes: { TmFuncName: '旧公式', TmFuncOrder: ['x'], DisplayAttributes: { precision: '2' } },
    sourceFunction: 'func15', sourceCoefficient: '1,2', displayType: '十进制', normalRange: '0~1', enumMapping: { '0': '未加电' } };
  const methods: unknown[] = [];
  const controller = new TelemetryController(lib, async (op, args) => {
    methods.push(args.method ?? op);
    return { status: 'OK', draftId: 'draft-1', sourceName: '设备.xlsx', definitions: [row] };
  });
  try {
    await controller.pickImportProtocol();
    assert.deepEqual(controller.importProtocol().telemetry[0], row);
    assert.equal(displayCell(row, undefined, 'formula', 0), 'func15（无法解析）');
    assert.equal(definitionClipboard([row], 'formula'), 'func15（无法解析）');
    assert.equal(sourceFormula({ ...row, availability: 'available' }), 'func15');
    assert.equal(replaceSourceConversion(row, { ...row, unit: 'V' }).sourceCoefficient, '1,2');
    const edited = replaceSourceConversion(row, { ...row, conversion: { scale: 2 } });
    assert.equal(edited.sourceFunction, undefined);
    assert.deepEqual(edited.satelliteAttributes, { DisplayAttributes: { precision: '2' } });
    assert.equal(row.satelliteAttributes.TmFuncName, '旧公式');
    assert.equal(edited.availability, 'available');
    assert.equal(edited.enabled, false);
    await controller.save({ sourceId: 'abc', relativePath: 'wrong.xlsx' });
    assert.match(controller.getSnapshot().error, /\.json/);
    assert.ok(!methods.includes('tm.protocol.importConfirm'));
  } finally { controller.dispose(); }
});
