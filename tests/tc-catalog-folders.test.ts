import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { catalogSelection, catalogSources, catalogTree } from '../packages/vtsuite-telecommand-ui/src/catalog-folders.js';

test('catalog folds paths into unique navigation folders without BIN file leaves', () => {
  const tree = catalogTree([
    { path: 'D:/Bench/commands', count: 2 },
    { path: 'D:/Bench/commands/A/Day1', count: 5 },
    { path: 'd:\\bench\\commands\\a\\Day2', count: 3 },
    { path: 'D:/Bench/commands2', count: 1 },
    { path: 'D:/Bench/old', count: 0 },
  ], ['D:\\Bench\\commands', 'D:/Bench/commands/A']);
  assert.equal(tree.size, 2);
  const first = tree.get('d:/bench/commands')!;
  assert.equal(first.count, 10);
  assert.equal(first.children.size, 1);
  const a = first.children.get('d:/bench/commands/a')!;
  assert.equal(a.count, 8);
  assert.equal(a.children.size, 2);
  assert.equal(tree.get('d:/bench/commands2')?.count, 1);
});

test('explorer keeps loaded folders, scene templates and import actions in their respective trees', async () => {
  const result = await build({
    stdin: { contents: `
      import React from 'react';
      import { renderToStaticMarkup } from 'react-dom/server';
      import { Explorer } from './packages/vtsuite-telecommand-ui/src/explorer';
      import { BinCatalog } from './packages/vtsuite-telecommand-ui/src/bin-catalog';
      export function list(items = [], routes = []) {
        const controller = { catalogSnapshot: () => ({fresh:true, data:{items,total:items.length}}) };
        return renderToStaticMarkup(<BinCatalog controller={controller} state={{modelId:'m',page:'catalog'}}
          interfaces={{routes,choice:()=>undefined}}/>);
      }
      import { SceneWorkspace } from './packages/vtsuite-telecommand-ui/src/scene-workspace';
      export function render(folder, query, page) {
        const state = { modelId: 'm', page: 'catalog', commands: [], catalogFilter: { folder },
          catalogIndex: { total: 11, opened: 8, folders: [{ path: 'D:/commands/loaded', count: 8 }] } };
        const controller = { getSnapshot: () => state, subscribe: () => () => {}, scrollPositions: new Map() };
        if (query != null) {
          Object.assign(state, {page:'generate', commandQuery:query, collapsedCategories:[]});
          if (page) Object.assign(state, { page, selectedCommandIds: [], protocolDraft: {
            categories: ['模拟量'], commands: [{ command_id: 'X', name: '高度', category: '模拟量',
              metadata: { vtsuite_template_id: 'example' }, parameters: [] }],
          }});
          controller.scenes = new SceneWorkspace(controller);
          controller.scenes.patch('m', {dirty:true, baseName:'current.xlsx'}, 'obd');
        }
        const sources = ['D:/commands', 'D:/unloaded'].map(absolutePath => ({
          absolutePath, type: 'directory', modelId: 'm', resourceKind: 'command_library'
        }));
        const library = { getSnapshot: () => ({ sources }) };
        return renderToStaticMarkup(<Explorer controller={controller} library={library} active />);
      }`, resolveDir: process.cwd(), loader: 'tsx' },
    platform: 'node', format: 'esm', bundle: true, write: false, loader: { '.css': 'text' },
    define: { 'process.env.NODE_ENV': '"production"' },
    banner: { js: `import { createRequire } from 'node:module'; const require = createRequire(${JSON.stringify(import.meta.url)});` },
  });
  const { render, list } = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'));
  const table = list();
  assert.match(table, /搜索编号、名称或标签/);
  assert.match(table, /编辑指令/);
  assert.doesNotMatch(table, /指令属性/);
  assert.match(table, /调整内容列宽/);
  const existing = list([{ resourceId:'bin', name:'indexed.bin', path:'x', size:3,
    metadata:{ vtcNode:'VXWORK', sourceCommandId:'indexed', catalogHash:'a'.repeat(64), targetType:'standard',
      payloadSemantics:'command_payload', vtcControl:{node:'VXWORK', function_id:1, interface_id:2, unit_id:3} } }],
    [{ interfaceId:'prefix', interfaceName:'注入', revision:'r', standardEnvelope:'sunwise_control', targetType:'standard',
      enabled:true, wrapStandard:true, controlNode:'VXWORK', controlPrefixHex:'001104', host:'example.invalid', port:1234 }]);
  assert.match(existing, /原指令已带数据区/);
  assert.doesNotMatch(existing, /推荐|缺主控参数/);
  assert.equal(table.match(/<header>/g)?.length, 1);
  assert.doesNotMatch(table, /仅重复|本页查重|VTC 指令库|导入 BIN/);
  assert.match(table, /调整封装列宽/);
  // Six data columns have five interior separators. The checkbox and outer edge are fixed.
  assert.equal(table.match(/role="separator"/g)?.length, 5);
  assert.doesNotMatch(table, /调整操作列宽/);
  assert.doesNotMatch(table, /全部分类|筛选成品分类|<th>分类/);
  const base = render();
  assert.match(base, /指令工作集/);
  assert.doesNotMatch(base, /预设指令 ·/);
  assert.doesNotMatch(base, /vs-protocols/);
  for (const page of ['edit', 'generate']) {
    const grouped = render(undefined, '', page);
    assert.match(grouped, /data-category="模拟量"/);
    assert.match(grouped, />平铺<\/button>/);
  }
  const protocols = render(undefined, '');
  assert.match(protocols, /vtc-command-tree.*vtc-category-node vs-protocols.*aria-expanded="false".*场景模板/s);
  assert.equal(protocols.match(/aria-label="导入场景协议（XLSX）"/g)?.length, 1);
  assert.doesNotMatch(protocols, /模拟源|动力学|<small>XLSX<\/small>/);
  const scenes = render(undefined, 'XLSX');
  assert.match(scenes, /aria-expanded="true".*动力学.*模拟源 \*/s);
  assert.doesNotMatch(scenes.replace(/<[^>]+>/g,''), /\bXLSX\b/);
  assert.match(render(undefined, 'GNSS'), /模拟源.*current\.xlsx/s);
  assert.doesNotMatch(render(undefined, 'GNSS'), /动力学/);
  assert.doesNotMatch(render(undefined, 'nomatch'), /vs-protocols/);
  assert.match(base, /加载文件/);
  assert.match(base, /加载目录/);
  assert.match(base, /aria-pressed="true">全部已加载<small>8/);
  assert.doesNotMatch(base, /型号指令库|unloaded|<small>11/);
  assert.match(render('D:/commands/loaded'), /title="D:\/commands\/loaded" aria-pressed="true"/);
});

import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import { binCodeSource, displayBinName } from '../packages/vtsuite-telecommand-ui/src/bin-identity.js';
import { pendingBin } from '../packages/vtsuite-telecommand-ui/src/pending.js';

test('visible page and shared BIN selection reuse one workset request with model and revision boundaries', async t => {
  let id = 'first', notify = () => {};
  const library = { getSnapshot: () => ({ selectedId: id }), refresh: async () => {},
    subscribe: (fn: () => void) => { notify = fn; return () => {}; } };
  const calls: any[] = [];
  let revision = 0;
  const c = new TelecommandController(library as any, async (op, args) => {
    if (op === 'synchronize') return { status: 'OK', revision, sourceRevision: 's' };
    assert.equal(args.method, 'tc.bin.list');
    assert.equal(args.openedOnly, true);
    calls.push(args);
    return { status: 'OK', total: 1, items: [{ name: 'a.bin', size: 10, resourceId: id, metadata: {}, state: 'OPENED' }] };
  });
  t.after(() => c.dispose());
  const page = c.catalogPage(id);
  assert.equal(c.catalogPage(id), page);
  await Promise.all([page, c.synchronizeResources()]);
  assert.equal(calls.length, 1);
  assert.equal(c.getSnapshot().bins[0].file.name, 'a.bin');
  assert.equal(c.getSnapshot().binTotal, 1);
  await c.catalogPage(id);
  assert.equal(calls.length, 1);
  revision++;
  await c.synchronizeResources();
  assert.equal(calls.length, 2);
  await c.catalogPage(id, 'a', 0, 'YKE', true, 'D:/commands');
  assert.equal(calls[2].folder, 'D:/commands');
  c.catalogChanged();
  await c.catalogPage(id, 'a', 0, 'YKE', true, 'D:/commands');
  assert.equal(calls.length, 4);
  id = 'second'; notify();
  await c.catalogPage(id);
  assert.equal(calls.at(-1).modelId, 'second');
  id = 'first'; notify();
  await c.catalogPage(id);
  assert.equal(calls.length, 6);
});

test('BIN label shortens generated hashes only for display and unbound node commands are rejected', async t => {
  const name = 'artifact_04c3af813eff88a90633618f_standard.bin';
  assert.equal(displayBinName(name), 'artifact_04c3af81…_standard.bin');
  assert.equal(displayBinName('TC001_通道1_1234.BIN'), 'TC001_通道1_1234.BIN');
  assert.equal(displayBinName('artifact_04c3af813eff88a90633618f'), 'artifact_04c3af813eff88a90633618f');
  const metadata = { payloadSemantics: 'command_payload', targetType: 'standard' };
  const info = { resourceId: 'file', file: { name, size: 4 }, payloadHash: 'sha', metadata };
  assert.equal(pendingBin('m', 'file', info as any).name, name);
  const special = { ...metadata, vtcNode: 'VXWORKC' };
  assert.throws(() => pendingBin('m', 'file', { ...info, metadata: special } as any), /主控索引绑定无效/);
  let requested = false;
  const library = { getSnapshot: () => ({ selectedId: 'm' }), subscribe: () => () => {} };
  const c = new TelecommandController(library as any, async () => { requested = true; throw Error('unexpected request'); });
  t.after(() => c.dispose());
  await c.sendCatalogBin('m', { ...info.file, resourceId: 'file', metadata: special },
    { targetType: 'standard', enabled: true, host: '127.0.0.1', port: 50006, revision: '1' });
  assert.equal(requested, false);
  assert.match(c.getSnapshot().error, /主控索引绑定无效/);
});

test('workset caches separate resolved and in-flight folder requests without leaking failures or stale revisions', async t => {
  const library = { getSnapshot: () => ({ selectedId: 'm' }), subscribe: () => () => {} };
  let calls = 0;
  const c = new TelecommandController(library as any, async (_op, args) => {
    calls++;
    if (args.folder === 'D:/bad') throw Error('read failed');
    return { status: 'OK', total: 1, items: [{resourceId: args.folder}] };
  });
  t.after(() => c.dispose());
  const page = (folder: string) => c.catalogPage('m', '', 0, '*', false, 'D:/' + folder);
  const a = page('A');
  const b = page('B');
  assert.equal(page('A'), a);
  await Promise.all([a, b]);
  assert.equal(page('B'), b);
  assert.equal(calls, 2);
  await assert.rejects(page('bad'));
  await assert.rejects(page('bad'));
  assert.equal(calls, 4);
  c.catalogChanged();
  assert.notEqual(page('A'), a);
  assert.notEqual(page('B'), b);
  const first = page('0');
  for (let i = 1; i <= 12; i++) await page(String(i));
  assert.notEqual(page('0'), first);
});

test('number labels distinguish B workbook codes, shortened VTC IDs and stored metadata', () => {
  assert.match(binCodeSource({vtcNode:'VXWORK', sourceCommandId:'SW_XLSX_MENU_0013', bNumber:'13', commandCode:'13'}), /B 令表编号 · 13/);
  assert.match(binCodeSource({vtcNode:'VXWORK', sourceCommandId:'SW_RESOURCE_AABBCCDD', commandCode:'SW_AABBCCDD'}), /SW_RESOURCE_AABBCCDD.*缩写/);
  assert.match(binCodeSource({commandCode:'CASE-01', sourceCommandId:'T1', sourceProtocolResourceId:'p', vtcNode:'VXWORK'}), /来源协议 · T1/);
  assert.match(binCodeSource({commandCode:'YKE01'}), /指令属性.*YKE01/);
  assert.match(binCodeSource({sourceCommandId:'TC01'}), /源指令 ID.*TC01/);
  assert.match(binCodeSource({}), /未设置/);
});

test('master batches retain a single selectable root and resolve physical folders without pulling siblings', () => {
  const root = 'D:/指令', master = root + '/主控导出', a = root + '/VTC-SW-0123456789AB', b = root + '/VTC-SW-0123456789CD';
  const leaf = '/器上指令/总线令', station = '/前置站指令';
  const rows = [{ path: master + leaf, count: 2, sourceFolders: [a + leaf, b + leaf] },
    { path: master + station, count: 1, sourceFolders: [b + station] }];
  const tree = catalogTree(rows, [a, b]);
  assert.equal(tree.size, 1);
  assert.equal(tree.get(master.toLowerCase())?.count, 3);
  assert.equal(tree.get(master.toLowerCase())?.children.size, 2);
  assert.equal(catalogSelection(rows, a), master);
  assert.equal(catalogSelection(rows, b + station), master + station);
  assert.deepEqual(catalogSources(rows, master), [a,b]);
  assert.deepEqual(catalogSources(rows, master + station), [b + station]);
  assert.deepEqual(catalogSources(rows, root), [root]);
});
