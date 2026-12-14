import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rename, rm, symlink } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { Context } from '@deepseek-ai/cordis';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import * as plugin from '../packages/vtsuite-library/dist/index.js';
import { fixtures, docx } from './fixtures.js';

const signal = () => new AbortController().signal;
async function setup(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(path.join(tmpdir(), 'vtsuite-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const docs = path.join(root, '资料 空格,等号='); await fixtures(docs);
  const opened: string[] = [], revealed: string[] = [];
  const services = plugin.createServices({ catalogPath: path.join(root, 'state', 'catalog.json') }, {
    available: () => true, open: async p => { opened.push(p); }, reveal: async p => { revealed.push(p); },
  });
  const model = await services.catalog.create({ name: '天问二号', code: 'TW2' }, signal());
  const source = await services.catalog.register({ modelId: model.id, path: docs }, signal());
  return { root, docs, services, model, source, opened, revealed };
}
test('catalog survives reload; model IDs stable; source update/unregister preserve original files', async t => {
  const { root, docs, services, model, source } = await setup(t);
  const before = await readFile(path.join(docs, '姿态控制 技术说明.docx'));
  await services.catalog.updateModel({ modelId: model.id, name: '天问二号修订', code: 'TW-2' }, signal());
  const second = new plugin.CatalogService(services.catalog.filename);
  assert.equal((await second.load(signal())).models[0].id, model.id);
  assert.equal((await second.load(signal())).models[0].name, '天问二号修订');
  const replacement = path.join(root, 'replacement.txt'); await writeFile(replacement, '新路径');
  await services.catalog.updateSource({ sourceId: source.id, path: replacement, category: '测试', tags: ['A'] }, signal());
  const result = await services.search.search({ query: 'replacement' }, signal());
  assert.equal(result.results[0].absolutePath, replacement);
  await services.catalog.unregister(source.id, signal());
  assert.equal((await second.load(signal())).sources.length, 0);
  assert.deepEqual(await readFile(path.join(docs, '姿态控制 技术说明.docx')), before);
  assert.equal(await readFile(replacement, 'utf8'), '新路径');
});
test('independent catalog services serialize concurrent changes to one file', async t => {
  const { services, model } = await setup(t);
  const desktop = services.catalog, web = new plugin.CatalogService(desktop.filename);
  const before = await web.revision(signal());
  const [first, second] = await Promise.all([
    desktop.change(signal(), async data => {
      await new Promise(resolve => setTimeout(resolve, 150));
      data.models[0].description = 'Desktop edit';
      return data.models[0].id;
    }),
    web.create({ name: 'Created in Web' }, signal()),
  ]);
  assert.equal(first, model.id);
  assert.notEqual(await desktop.revision(signal()), before);
  assert.deepEqual((await desktop.load(signal())).models.map(item => item.id), [model.id, second.id]);
  assert.deepEqual((await web.load(signal())).models.map(item => item.description), ['Desktop edit', '']);
});
test('Windows catalog replacement retries while another process briefly holds a read handle', { skip: process.platform !== 'win32' }, async t => {
  const { services, model } = await setup(t);
  const reader = execFile('powershell.exe', ['-NoProfile', '-Command', [
    "$file = [IO.File]::Open($env:VTSUITE_TEST_CATALOG, 'Open', 'Read', 'Read')",
    "try { [Console]::WriteLine('open'); Start-Sleep -Milliseconds 300 } finally { $file.Dispose() }",
  ].join('\n')], { env: { ...process.env, VTSUITE_TEST_CATALOG: services.catalog.filename }, windowsHide: true });
  const closed = once(reader, 'close');
  try {
    const ready = await Promise.race([
      once(reader.stdout!, 'data').then(([line]) => String(line).trim()),
      closed.then(([code]) => `reader exited with ${code}`),
    ]);
    assert.equal(ready, 'open');
    await services.catalog.updateModel({ modelId: model.id, description: 'Saved during a competing read' }, signal());
    assert.equal((await services.catalog.load(signal())).models[0].description, 'Saved during a competing read');
  } finally { await closed; }
});
test('on-demand Chinese, English, spaces, metadata, model isolation, new files and renames', async t => {
  const { docs, services, model, source } = await setup(t);
  assert.equal((await services.search.search({ query: '姿态控制', modelId: model.id }, signal())).results.length, 1);
  assert.equal((await services.search.search({ query: 'English file' }, signal())).results[0].relativePath, '子目录/English file with spaces.md');
  const other = await services.catalog.create({ name: '另一个型号' }, signal());
  assert.equal((await services.search.search({ query: '姿态', modelId: other.id }, signal())).results.length, 0);
  await services.catalog.updateSource({ sourceId: source.id, tags: ['控制资料'] }, signal());
  assert.ok((await services.search.search({ query: '控制资料' }, signal())).results.length >= 6);
  await writeFile(path.join(docs, '新增资料.txt'), '新内容');
  const first = (await services.search.search({ query: '新增资料' }, signal())).results[0];
  assert.ok(first.resourceId);
  await rename(path.join(docs, '新增资料.txt'), path.join(docs, '改名资料.txt'));
  assert.equal((await services.search.search({ query: '新增资料' }, signal())).results.length, 0);
  assert.equal((await services.search.search({ query: '改名资料' }, signal())).results.length, 1);
  await assert.rejects(services.resolver.resolve(first.resourceId, signal()), { code: 'ENOENT' });
});
test('single file registration, fresh text reads and bounded pagination', async t => {
  const { docs, services, model } = await setup(t);
  const file = path.join(docs, '说明.txt');
  const s = await services.catalog.register({ modelId: model.id, path: file }, signal());
  const id = plugin.resourceId(s.id, '');
  const page1 = await services.reader.read(id, 0, 4, signal());
  assert.equal(page1.text, '这是一份'); assert.equal(page1.nextOffset, 4); assert.equal(page1.truncated, true);
  const page2 = await services.reader.read(id, page1.nextOffset, 32000, signal());
  assert.equal(page1.text + page2.text, '这是一份 UTF-8 测试资料。');
  await writeFile(file, '外部修改已生效');
  assert.equal((await services.reader.read(id, 0, 100, signal())).text, '外部修改已生效');
  for (const [name, content] of [['参数.xml', '<参数>一</参数>'], ['参数.csv', 'a,b\n1,2'], ['参数.yaml', 'value: 一']]) {
    await writeFile(path.join(docs, name), content);
    const r = (await services.search.search({ query: name }, signal())).results[0];
    assert.equal((await services.reader.read(r.resourceId, 0, 1000, signal())).text, content);
  }
});
test('actual DOCX, XLSX and selectable PDF extraction; changed DOCX is reread', async t => {
  const { docs, services } = await setup(t);
  const find = async (query: string) => (await services.search.search({ query }, signal())).results[0];
  const word = await find('.docx');
  assert.match((await services.reader.read(word.resourceId, 0, 1000, signal())).text, /三轴闭环控制/);
  await docx(path.join(docs, word.filename), 'Word 外部保存后的新正文，版本二。');
  assert.match((await services.reader.read(word.resourceId, 0, 1000, signal())).text, /版本二/);
  const xlsx = await find('.xlsx');
  const table = await services.reader.read(xlsx.resourceId, 0, 1000, signal());
  assert.match(table.text, /试验数据/); assert.match(table.text, /姿态精度/); assert.match(table.text, /0.2/);
  const pdf = await find('.pdf');
  assert.match((await services.reader.read(pdf.resourceId, 0, 1000, signal())).text, /Attitude control reference/);
});
test('traversal entry/depth/result/time limits return partial, not an empty success', async t => {
  const { services } = await setup(t);
  for (const limits of [
    { maxEntries: 1, maxDepth: 12, timeoutMs: 5000 },
    { maxEntries: 10000, maxDepth: 0, timeoutMs: 5000 },
    { maxEntries: 10000, maxDepth: 12, timeoutMs: 0 },
  ]) {
    const search = new plugin.ResourceSearchService(services.catalog, limits);
    const result = await search.search({ query: '' }, signal());
    assert.equal(result.status, 'PARTIAL_RESULT'); assert.ok(result.reasons.length);
  }
  assert.equal((await services.search.search({ query: '', limit: 1 }, signal())).status, 'PARTIAL_RESULT');
});
test('forged IDs, traversal, absolute paths and Windows junctions cannot leave registered scope', async t => {
  const { root, docs, services, source } = await setup(t);
  await assert.rejects(services.resolver.resolve('invalid', signal()), { status: 'INVALID_RESOURCE_ID' });
  for (const rel of ['../outside.txt', '/outside.txt', 'C:/outside.txt', 'nested/../../outside.txt', '说明.txt:ads']) {
    await assert.rejects(services.resolver.resolve(plugin.resourceId(source.id, rel), signal()), { status: 'OUTSIDE_REGISTERED_SCOPE' });
  }
  const outside = path.join(root, 'outside'); await mkdir(outside); await writeFile(path.join(outside, 'secret.txt'), 'outside');
  await symlink(outside, path.join(docs, 'junction'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await services.search.search({ query: 'secret' }, signal())).results.length, 0);
  await assert.rejects(services.reader.read(plugin.resourceId(source.id, 'junction/secret.txt'), 0, 100, signal()), { status: 'OUTSIDE_REGISTERED_SCOPE' });
  await assert.rejects(services.catalog.register({ modelId: source.modelId, path: path.join(docs, 'junction') }, signal()), { status: 'OUTSIDE_REGISTERED_SCOPE' });
});
test('missing sources are retained; deleted files, unsupported/binary files have clear failures', async t => {
  const { root, docs, services, source } = await setup(t);
  const r = (await services.search.search({ query: '.docx' }, signal())).results[0];
  await rm(r.absolutePath);
  await assert.rejects(services.reader.read(r.resourceId, 0, 100, signal()), { code: 'ENOENT' });
  await writeFile(path.join(docs, 'legacy.doc'), 'binary');
  await assert.rejects(services.reader.read(plugin.resourceId(source.id, 'legacy.doc'), 0, 100, signal()), { status: 'UNSUPPORTED_FORMAT' });
  await writeFile(path.join(docs, 'binary.txt'), Buffer.from([0, 1, 2]));
  await assert.rejects(services.reader.read(plugin.resourceId(source.id, 'binary.txt'), 0, 100, signal()), { status: 'UNSUPPORTED_FORMAT' });
  await rename(docs, path.join(root, 'moved'));
  const result = await services.search.search({ query: '' }, signal());
  assert.equal(result.status, 'PARTIAL_RESULT'); assert.equal(result.warnings[0].status, 'SOURCE_MISSING');
  assert.equal((await services.catalog.load(signal())).sources.length, 1);
});
test('native adapter receives verified paths; no desktop and executable opening are refused', async t => {
  const { docs, services, source, opened, revealed } = await setup(t);
  const r = (await services.search.search({ query: '.docx' }, signal())).results[0];
  assert.equal((await services.native.open(r.resourceId, signal())).status, 'OPEN_REQUEST_ACCEPTED');
  await services.native.locate(r.resourceId, true, signal());
  assert.deepEqual(opened, [r.absolutePath]); assert.deepEqual(revealed, [r.absolutePath]);
  const absent = new plugin.NativeFileService(services.resolver, { available: () => false, open: async () => assert.fail(), reveal: async () => assert.fail() });
  await assert.rejects(absent.open(r.resourceId, signal()), { status: 'UNSUPPORTED_HOST' });
  await writeFile(path.join(docs, 'blocked.exe'), 'not executable');
  await assert.rejects(services.native.open(plugin.resourceId(source.id, 'blocked.exe'), signal()), { status: 'UNSUPPORTED_FORMAT' });
});
test('BOM, GB18030 fallback and cancellation are observable', async t => {
  assert.equal(plugin.decodeText(Buffer.from([0xff,0xfe,0x2d,0x4e])).text, '中');
  assert.equal(plugin.decodeText(Buffer.from([0xfe,0xff,0x4e,0x2d])).text, '中');
  assert.equal(plugin.decodeText(Buffer.from([0xd6,0xd0,0xce,0xc4])).text, '中文');
  const { services } = await setup(t); const controller = new AbortController(); controller.abort();
  await assert.rejects(services.catalog.create({ name: '取消' }, controller.signal), { status: 'CANCELLED' });
  await assert.rejects(services.search.search({ query: '' }, controller.signal), { status: 'CANCELLED' });
  const word = (await services.search.search({ query: '.docx' }, signal())).results[0];
  const c = new AbortController(); const extraction = plugin.extractDocument(await readFile(word.absolutePath), 'docx', c.signal); c.abort();
  await assert.rejects(extraction, { status: 'CANCELLED' });
});
test('parallel catalog mutations persist; corrupt catalog is preserved', async t => {
  const { services } = await setup(t);
  await Promise.all(Array.from({ length: 15 }, (_, i) => services.catalog.create({ name: `并行 ${i}` }, signal())));
  assert.equal((await services.catalog.load(signal())).models.length, 16);
  await writeFile(services.catalog.filename, '{broken');
  await assert.rejects(services.catalog.create({ name: '不得覆盖' }, signal()), { status: 'CATALOG_INVALID' });
  assert.equal(await readFile(services.catalog.filename, 'utf8'), '{broken');
  assert.equal(plugin.errorResult(Object.assign(new Error('denied'), { code: 'EACCES' })).status, 'PERMISSION_DENIED');
});
test('real local file permission failure maps to PERMISSION_DENIED', { skip: process.platform !== 'win32' }, async t => {
  const { docs, services, source } = await setup(t);
  const file = path.join(docs, 'denied.txt'); await writeFile(file, 'restricted test fixture');
  const user = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
  const run = promisify(execFile);
  await run('icacls.exe', [file, '/deny', `${user}:(R)`], { windowsHide: true });
  try {
    const tools = plugin.createTools(services);
    const definition = tools.find(tool => tool.name === 'vtsuite_resource_read')!;
    // Execute its real schema/body and map an actual ACL error, without a mock FS.
    const value = await definition.execute({ resourceId: plugin.resourceId(source.id, 'denied.txt') }, { signal: signal() } as never);
    assert.equal((value as { status: string }).status, 'PERMISSION_DENIED');
  } finally { await run('icacls.exe', [file, '/remove:d', user], { windowsHide: true }); }
});
test('real DSH ToolRuntime dispatch, structured output, validation and plugin disposal', async t => {
  const { root } = await setup(t);
  const ctx = new Context();
  // Only prompt assembly is stubbed; dispatch/schema/lifecycle use the official runtime.
  ctx.provide('systemPrompt');
  ctx.set('systemPrompt', { tools: () => () => {} } as never);
  new ToolRuntime(ctx);
  const fork = ctx.plugin(plugin, { catalogPath: path.join(root, 'registry', 'catalog.json') });
  await fork.await();
  t.after(() => ctx.fiber.dispose());
  assert.ok(ctx.tools.get('vtsuite_model_create'));
  const call = (name: string, args: unknown) => ctx.tools.execute({ name, arguments: args, signal: signal(), callId: 'integration' as never });
  const result = await call('vtsuite_model_create', { name: '真实注册表型号' });
  assert.equal(result.isError, false);
  if (!result.isError) assert.equal((result.value as { status: string }).status, 'OK');
  assert.equal((await call('vtsuite_model_create', {})).isError, true);
  const invalid = await call('vtsuite_resource_read', { resourceId: 'bad' });
  if (!invalid.isError) assert.equal((invalid.value as { status: string }).status, 'INVALID_RESOURCE_ID');
  await fork.dispose();
  assert.equal(ctx.tools.get('vtsuite_model_create'), undefined);
});
test('UI session association preserves schema 1 catalogs and existing tools see the same model', async t => {
  const { services, model, source } = await setup(t);
  const before = await services.catalog.load(signal());
  assert.equal(before.schemaVersion, 1);
  assert.equal(before.models[0].agentSessionId, undefined);
  await services.catalog.bindSession(model.id, 'session-ui-persistence-test', signal());
  const reloaded = new plugin.CatalogService(services.catalog.filename);
  assert.equal((await reloaded.load(signal())).models[0].agentSessionId, 'session-ui-persistence-test');
  await services.catalog.updateModel({ modelId: model.id, code: 'TW2-UI' }, signal());
  assert.equal((await reloaded.load(signal())).models[0].agentSessionId, 'session-ui-persistence-test');
  const definition = plugin.createTools(services).find(tool => tool.name === 'vtsuite_model_list')!;
  const value = await definition.execute({}, { signal: signal() } as never) as { models: { modelId: string; sourceCount: number }[] };
  assert.equal(value.models[0].modelId, model.id);
  assert.equal(value.models[0].sourceCount, 1);
  await services.catalog.removeModel(model.id, signal());
  assert.equal((await reloaded.load(signal())).sources.some(s => s.id === source.id), false);
  assert.ok((await readFile(path.join(source.absolutePath, '姿态控制 技术说明.docx'))).length);
});
test('UI source actions resolve registered directories and retain executable restrictions for files', async t => {
  const { services, source, docs, model, opened, revealed } = await setup(t);
  await services.native.sourceAction(source.id, 'open', signal());
  await services.native.sourceAction(source.id, 'locate', signal());
  assert.deepEqual(opened, [docs]); assert.deepEqual(revealed, [docs]);
  await writeFile(path.join(docs, 'blocked.exe'), 'executable fixture');
  const blocked = await services.catalog.register({ modelId: model.id, path: path.join(docs, 'blocked.exe') }, signal());
  await assert.rejects(services.native.sourceAction(blocked.id, 'open', signal()), { status: 'UNSUPPORTED_FORMAT' });
  await services.catalog.unregister(source.id, signal());
  await assert.rejects(services.native.sourceAction(source.id, 'open', signal()), { status: 'NOT_FOUND' });
});

test('model and resource search combine unordered terms across fields before pagination', async t => {
  const { docs, services, model, source } = await setup(t);
  const tool = plugin.createTools(services).find(item => item.name === 'vtsuite_model_list')!;
  const found = await tool.execute({ query: 'tw2　天问' }, { signal: signal() } as never) as { models: { modelId: string }[] };
  assert.deepEqual(found.models.map(item => item.modelId), [model.id]);
  await services.catalog.updateSource({ sourceId: source.id, tags: ['试验产品'] }, signal());
  for (const name of ['Alpha1.bin', 'Alpha2.bin', 'Beta.bin']) await writeFile(path.join(docs, name), 'test');
  const query = ' 试验\t BIN  alpha ';
  const first = await services.search.search({ query, limit: 1 }, signal());
  assert.equal(first.nextOffset, 1);
  const last = await services.search.search({ query, offset: 1 }, signal());
  assert.equal(last.nextOffset, null);
  assert.deepEqual([...first.results, ...last.results].map(row => row.filename).sort(), ['Alpha1.bin', 'Alpha2.bin']);
  assert.equal((await services.search.search({ query: 'Alpha Beta' }, signal())).results.length, 0);
});
