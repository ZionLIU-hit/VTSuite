import test from 'node:test';
import assert from 'node:assert/strict';
import { currentFirmware, firmwareLabel } from '../packages/vtsuite-telecommand-ui/src/firmware-label.js';
import { uiResourceId } from '../packages/vtsuite-library-ui/src/remote.js';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';

test('firmware reparse calls Native with forceReparse and advances the workspace invalidation revision', async () => {
  const originalWindow = (globalThis as any).window;
  (globalThis as any).window = { innerWidth: 1280 };
  let selectArgs: Record<string, any> | undefined;
  const library = { subscribe: () => () => {}, getSnapshot: () => ({ selectedId: 'model-a' }) };
  const controller = new TelecommandController(library as any, async (operation, args) => {
    if (operation === 'api' && args.method === 'tc.firmware.select') {
      selectArgs = args;
      return { status: 'OK', resourceId: 'firmware-a', version: 'full-sha', parseState: 'PARSED', symbolCount: 1, firmware: { architecture: 'SPARC', endianness: 'big', sha256: 'full-sha', symbol_count: 1 } } as any;
    }
    return { status: 'OK' } as any;
  });
  try {
    controller.patch({ firmwareId: 'firmware-a', firmwareParseRevision: 4, symbols: [{ qualified_name: 'old-symbol' }] });
    await controller.selectFirmware('firmware-a', true);
    assert.equal(selectArgs?.firmwareResourceId, 'firmware-a');
    assert.equal(selectArgs?.forceReparse, true);
    const state = controller.getSnapshot();
    assert.equal(state.firmwareParseRevision, 5);
    assert.deepEqual(state.symbols, []);
    assert.equal(state.firmwareInfo?.firmware?.architecture, 'SPARC');
    assert.equal(state.firmwareInfo?.firmware?.endianness, 'big');
  } finally {
    await controller.dispose();
    if (originalWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = originalWindow;
  }
});

test('firmware label uses the current model registration even for identical a.out filenames', () => {
  const source = { id: 's', sourceId: 's', modelId: 'A', type: 'file' as const, displayName: '飞控 03 版', absolutePath: 'D:\\flight\\03\\a.out' };
  const state = { modelId: 'A', firmwareId: uiResourceId('s'), firmwareInfo: { status: 'OK', firmware: { file_name: 'a.out', original_file_path: '/old/a.out' } } };
  const sources = [{ ...source, modelId: 'B', displayName: '其他型号' }, { ...source, id: 's2', sourceId: 's2', displayName: '备机' }, source];
  assert.deepEqual(currentFirmware(sources, state), { name: '飞控 03 版', title: '飞控 03 版\nD:\\flight\\03\\a.out' });
  assert.equal(currentFirmware(sources, { ...state, firmwareId: uiResourceId('s2') })?.name, '备机');
  assert.equal(currentFirmware(sources, { ...state, firmwareId: '' }), undefined);
  assert.equal(currentFirmware([], state)?.name, 'old / a.out');
  assert.equal(firmwareLabel(source.absolutePath, 'a.out'), '03 / a.out');
  assert.equal(firmwareLabel('/联试版本/固件库/a.out'), '联试版本 / 固件库 / a.out');
  assert.equal(firmwareLabel('/fw/control.elf'), 'control.elf');
});
