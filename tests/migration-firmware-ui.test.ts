import test from 'node:test';
import assert from 'node:assert/strict';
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
