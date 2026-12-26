import test from 'node:test';
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { listBinFolders, resolveBinDirectory } from '../packages/vtsuite-telecommand-ui/src/bin-directory.js';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import { uiResourceId } from '../packages/vtsuite-library-ui/src/remote.js';
import { decodeResourceId } from '../packages/vtsuite-library/src/search/resources.js';
import type { NativeModelScope } from '../packages/vtsuite-runtime-host/src/access.js';

async function setup(t: test.TestContext) {
  const top = await mkdtemp(path.join(os.tmpdir(), 'vt-subtree-'));
  t.after(() => rm(top, { recursive: true, force: true }));
  const root = path.join(top, '指令 A'), parent = path.join(root, 'B'), target = path.join(parent, 'C');
  for (const child of ['B/C/下级', 'B/C2', 'B/同级', '其他', '../指令 A2']) {
    const dir = path.join(root, child);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'sample.bin'), 'sample');
  }
  await writeFile(path.join(root, 'top.bin'), 'top');
  await writeFile(path.join(target, 'selected.bin'), 'selected');
  const source = { modelId: 'm', id: 'A', type: 'directory' as const, resourceKind: 'command_library' as const,
    displayName: 'A', absolutePath: root, category: '指令' };
  const scope: NativeModelScope = { modelId: 'm', sources: [source], actor: { kind: 'ui' } };
  return { root, parent, target, scope, source, signal: new AbortController().signal };
}

test('directory picker, manual path and model browser keep the exact nested BIN directory', async t => {
  const { signal, scope, target, root, parent, source } = await setup(t);
  const page = await listBinFolders(scope, source.id, 'B/C', signal);
  assert.deepEqual(page.children, ['下级']);
  for (const path of [page.path, target, target + '/']) {
    const result = await resolveBinDirectory(scope, path, signal);
    assert.deepEqual(decodeResourceId(result.resourceId), ['A', 'B/C']);
    assert.equal(result.resourceId, uiResourceId('A', 'B/C'));
  }
  await assert.rejects(resolveBinDirectory(scope, root + '2', signal), { code: 'RESOURCE_NOT_REGISTERED' });
  await assert.rejects(resolveBinDirectory(scope, path.join(target, 'selected.bin'), signal), { code: 'DIRECTORY_REQUIRED' });
  scope.sources.push({ ...source, id: 'nested', absolutePath: parent });
  assert.deepEqual(decodeResourceId((await resolveBinDirectory(scope, target, signal)).resourceId), ['nested', 'C']);
  scope.sources.push({ ...source, id: 'tm', absolutePath: target, resourceKind: 'tm_protocol' });
  await assert.rejects(resolveBinDirectory(scope, target, signal), { code: 'RESOURCE_NOT_REGISTERED' });
});

test('load keeps its folder focus, bulk binding and refresh scoped without reopening registered roots', async t => {
  const { signal, scope, target } = await setup(t);
  const calls: string[] = [];
  const library = { getSnapshot: () => ({ selectedId: 'm' }), subscribe: () => () => {},
    scanBinLibraries() { throw Error('unexpected scan'); } };
  const controller = new TelecommandController(library as any, async (op, args) => {
    if (op === 'resolve_path') {
      assert.equal(args.binDirectory, true);
      return resolveBinDirectory(scope, args.path, signal);
    }
    assert.equal(op, 'api');
    calls.push(String(args.method));
    if (args.method === 'tc.bin.workset.openDirectory') {
      assert.deepEqual(decodeResourceId(String(args.resourceId)), ['A', 'B/C']);
      return { status: 'OK', openedCount: 2 };
    }
    assert.equal(args.method, 'tc.bin.list');
    assert.equal(args.openedOnly, true);
    return { status: 'OK', total: 2, items: [] };
  });
  t.after(() => controller.dispose());
  await controller.ensureCatalogIndex('m', controller.getSnapshot().catalogRevision, { status: 'OK', folders: [], openedTotal: 0 });
  await controller.openBinDirectory(target, true);
  const folder = (await realpath(target)).split(path.sep).join('/');
  const state = controller.getSnapshot();
  assert.equal(state.error, '');
  assert.deepEqual(state.catalogFilter, { folder, openedOnly: true });
  assert.notEqual(state.catalogIndex?.revision, state.catalogRevision);
  assert.deepEqual(state.modal, { kind: 'bin-batch-interface', folder });
  controller.patch({ modal: null });
  await controller.refreshWorkset();
  assert.equal(controller.getSnapshot().error, '');
  assert.equal(controller.getSnapshot().catalogFilter?.folder, folder);
  assert.deepEqual(calls, ['tc.bin.workset.openDirectory', 'tc.bin.list']);
});

test('model browser never opens BINs on refresh and transmits only the selected subtree on explicit load', async t => {
  const { source } = await setup(t);
  const result = await build({
    stdin: { contents: "export { LibraryController } from './packages/vtsuite-library-ui/src/client';", resolveDir: process.cwd() },
    bundle: true, write: false, platform: 'node', format: 'esm', loader: { '.css': 'text' },
    define: { 'process.env.NODE_ENV': '"production"', 'window.innerWidth': '1280' },
    plugins: [{ name: 'no-desktop', setup(builder) {
      builder.onResolve({ filter: /^@deepseek-ai\// }, args => ({ path: args.path, namespace: 'stub' }));
      builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'module.exports={}' }));
    } }],
  });
  const { LibraryController } = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'));
  const calls: [string, string][] = [];
  const unavailable = { ...source, id: 'legacy', absolutePath: path.join(source.absolutePath, '旧细则'), exists: false };
  const controller = new LibraryController(async (op: string, args: Record<string, string>) => {
    calls.push([op, args.resourceId]);
    if (op === 'snapshot') return { status: 'OK', activeModelId: 'm', models: [{ id: 'm' }],
      backendInstanceId: 'host', windows: [], sources: [{ ...source, exists: true }, unavailable] };
    return { status: 'OK', openedCount: 2 };
  });
  t.after(() => controller.dispose());
  await controller.refreshResources('m');
  await controller.refreshResources('m');
  assert.deepEqual(calls.map(([op]) => op), ['snapshot', 'snapshot']);
  assert.equal(controller.getSnapshot().sources[1], unavailable);
  assert.equal(controller.getSnapshot().error, '');
  controller.connectionChanged(false);
  await controller.refreshResources('m');
  assert.equal(calls.length, 2);
  await controller.connectionChanged(true);
  assert.deepEqual(calls.map(([op]) => op), ['snapshot', 'snapshot', 'snapshot']);
  assert.equal(controller.getSnapshot().error, '');
  calls.length = 0;
  await controller.loadBinDirectory(source, 'B/C');
  assert.deepEqual(calls, [['bin_workset_open', uiResourceId('A', 'B/C')], ['snapshot', undefined]]);
});
