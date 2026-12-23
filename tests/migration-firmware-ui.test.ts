import test from 'node:test';
import { build } from 'esbuild';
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

test('cross-source firmware replacement survives late polling, same-byte files, and failed replacements', async () => {
  const originalWindow = (globalThis as any).window;
  (globalThis as any).window = { innerWidth: 1280 };
  let release: (result: any) => void = () => {};
  let polls = 0;
  const selected = (resourceId: string) => ({status:'OK', selected:true, resourceId, version:'same-sha', parseState:'PARSED'});
  const library = { subscribe: () => () => {}, getSnapshot: () => ({ selectedId: 'model-a' }) };
  const controller = new TelecommandController(library as any, async (operation, args) => {
    if (operation === 'api' && args.method === 'tc.firmware.status') {
      polls++;
      if (polls === 1) return new Promise<any>(resolve => { release = resolve; });
      if (polls === 2) throw Error('offline');
      return selected('third.out');
    }
    if (args.firmwareResourceId === 'bad.out') return {status:'FIRMWARE_PARSE_FAILED', message:'解析失败'};
    return selected(String(args.firmwareResourceId));
  });
  try {
    controller.patch({firmwareId:'first.out', firmwareInfo:selected('first.out'), symbols:[{name:'first'}]});
    const late = controller.refreshFirmwareStatus();
    await controller.selectFirmware('second.out');
    release(selected('first.out'));
    await late;
    assert.equal(controller.getSnapshot().firmwareId, 'second.out');
    assert.deepEqual(controller.getSnapshot().symbols, []);
    controller.patch({symbols:[{name:'second'}]});
    await controller.selectFirmware('bad.out');
    assert.match(controller.getSnapshot().error, /解析失败/);
    await controller.refreshFirmwareStatus();
    assert.equal(controller.getSnapshot().firmwareInfo?.resourceId, 'second.out');
    assert.deepEqual(controller.getSnapshot().symbols, [{name:'second'}]);
    await controller.refreshFirmwareStatus();
    assert.equal(controller.getSnapshot().firmwareId, 'third.out');
    assert.deepEqual(controller.getSnapshot().symbols, []);
    assert.equal(controller.getSnapshot().firmwareParseRevision, 2);
    await controller.refreshFirmwareStatus();
    assert.equal(controller.getSnapshot().firmwareParseRevision, 2);
  } finally {
    await controller.dispose();
    if (originalWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = originalWindow;
  }
});

test('firmware picker shows one current image and other registered paths as replacement sources', async () => {
  const result = await build({
    stdin: { contents: `
      import React from 'react';
      import { renderToStaticMarkup } from 'react-dom/server';
      import { RegisteredResourcePicker } from './packages/vtsuite-telecommand-ui/src/registered-resource-picker';
      import { uiResourceId } from './packages/vtsuite-library-ui/src/remote';
      const sources = ['first', 'second'].map(id => ({
        id, modelId: 'm', type: 'file', absolutePath: 'D:/build/' + id + '/a.out',
      }));
      const library = { getSnapshot: () => ({ sources }) };
      export function render(current) {
        const candidates = sources.map(({id,absolutePath}) => ({
          resourceId: uiResourceId(id), name: id + ' / a.out', path: absolutePath,
        }));
        const state = { modelId:'m', firmwareId: uiResourceId(current),
          modal: { kind:'resource',resourceType:'firmware',action:'open',candidates } };
        const controller = { getSnapshot: () => state, subscribe: () => () => {} };
        return renderToStaticMarkup(<RegisteredResourcePicker controller={controller} library={library}/>);
      }`, resolveDir: process.cwd(), loader: 'tsx' },
    platform: 'node', format: 'esm', bundle: true, write: false, loader: { '.css':'text' },
    define: { 'process.env.NODE_ENV': '"production"' },
    banner: { js: `import { createRequire } from 'node:module'; const require = createRequire(${JSON.stringify(import.meta.url)});` },
  });
  const { render } = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'));
  for (const current of ['first', 'second']) {
    const other = current === 'first' ? 'second' : 'first';
    const [active, candidates] = render(current).split('可替换来源');
    assert.ok(active.includes(current + ' / a.out'));
    assert.ok(!candidates.includes(current + ' / a.out'));
    assert.ok(candidates.includes(other + ' / a.out'));
    assert.ok(candidates.includes('替换当前固件'));
  }
});
