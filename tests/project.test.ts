import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, realpath, symlink } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServices, createTools } from '../packages/vtsuite-library/src/tools/index.js';
import { CatalogService } from '../packages/vtsuite-library/src/catalog/catalog.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import * as libraryPlugin from '../packages/vtsuite-library/dist/index.js';
import { Context } from '@deepseek-ai/cordis';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
const signal = () => new AbortController().signal;
const exec = promisify(execFile);
async function setup(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(path.join(tmpdir(), 'vtsuite-project-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const services = createServices({ catalogPath: path.join(root, 'catalog.json') }, { available: () => true, open: async () => {}, reveal: async () => {} });
  let count = 0;
  services.project.runtime = { createWorkspace: async () => ({ workspaceId: `workspace-${++count}` }), sessionWorkspace: async id => id === 'native-session' ? 'workspace-1' : undefined };
  return { root, services };
}
test('new Chinese/spaced model root creates six sources, preserves existing data, and survives reload', async t => {
  const { root, services } = await setup(t);
  const modelRoot = path.join(root, '天问二号 工程');
  await mkdir(path.join(modelRoot, '工程资料'), { recursive: true });
  await writeFile(path.join(modelRoot, '工程资料', '已有资料.txt'), '不可覆盖');
  const result = await services.project.initialize({ name: '天问二号', rootPath: modelRoot }, signal());
  assert.equal(result.rootPath, await realpath(modelRoot));
  assert.equal(result.workspaceId, 'workspace-1');
  for (const name of ['协议','工程资料','代码','数据','数据/database','指令','测试细则']) assert.ok((await stat(path.join(modelRoot, name))).isDirectory());
  assert.equal(await readFile(path.join(modelRoot, '工程资料', '已有资料.txt'), 'utf8'), '不可覆盖');
  const reloaded = await new CatalogService(services.catalog.filename).load(signal());
  assert.equal(reloaded.models[0].id, result.modelId);
  assert.equal(reloaded.sources.length, 6);
  await assert.rejects(stat(path.join(modelRoot, '.git')), { code: 'ENOENT' });
  await assert.rejects(services.project.initialize({ name: '另一个型号', rootPath: path.join(modelRoot, '.') }, signal()), { status: 'ROOT_IN_USE' });
  if (process.platform === 'win32') {
    const alias = path.join(root, '主目录别名'); await symlink(modelRoot, alias, 'junction');
    await assert.rejects(services.project.initialize({ name: '真实路径重复', rootPath: alias }, signal()), { status: 'ROOT_IN_USE' });
  }
  assert.equal((await services.catalog.load(signal())).models.length, 1);
});
test('legacy model root setup preserves ids, outside sources and all old session references', async t => {
  const { root, services } = await setup(t);
  const model = await services.catalog.create({ name: '旧型号' }, signal());
  const file = path.join(root, '目录外文件.txt'); await writeFile(file, '外部资料');
  await services.catalog.register({ modelId: model.id, path: file }, signal());
  await services.catalog.bindSession(model.id, 'old-session', signal());
  await services.project.initialize({ modelId: model.id, rootPath: path.join(root, '新主目录') }, signal());
  await services.catalog.bindSession(model.id, 'new-session', signal());
  const data = await services.catalog.load(signal());
  assert.equal(data.sources.length, 7);
  assert.equal(data.models[0].id, model.id);
  assert.deepEqual(data.models[0].agentSessionIds, ['old-session', 'new-session']);
  assert.equal((await services.project.modelForSession('old-session', signal()))?.id, model.id);
});
test('Git initialization is optional, reuses root repo and refuses a nested repo', async t => {
  const { root, services } = await setup(t);
  const modelRoot = path.join(root, 'git 中文');
  const first = await services.project.initialize({ name: 'Git型号', rootPath: modelRoot, initializeGit: true }, signal());
  assert.ok((await stat(path.join(modelRoot, '.git'))).isDirectory());
  assert.match(first.gitStatus, /已初始化/);
  const again = await services.project.initialize({ modelId: first.modelId, rootPath: modelRoot, initializeGit: true }, signal());
  assert.match(again.gitStatus, /直接复用/);
  const parent = path.join(root, '已有仓库'); await mkdir(parent);
  await exec('git', ['-C', parent, 'init'], { windowsHide: true });
  await assert.rejects(services.project.initialize({ name: '嵌套', rootPath: path.join(parent, '子工程'), initializeGit: true }, signal()), { status: 'NESTED_GIT' });
  await assert.rejects(stat(path.join(parent, '子工程', '.git')), { code: 'ENOENT' });
});
test('invalid paths and occupied child files fail without catalog registration or overwriting files', async t => {
  const { root, services } = await setup(t);
  await assert.rejects(services.project.initialize({ name: '错', rootPath: 'relative' }, signal()), { status: 'INVALID_ARGUMENT' });
  const modelRoot = path.join(root, '冲突'); await mkdir(modelRoot); await writeFile(path.join(modelRoot, '协议'), '保留');
  await assert.rejects(services.project.initialize({ name: '错', rootPath: modelRoot }, signal()));
  assert.equal(await readFile(path.join(modelRoot, '协议'), 'utf8'), '保留');
  assert.equal((await services.catalog.load(signal())).models.length, 0);
});
test('real Agent identity enforces scope for model/source/resource operations while ordinary DSH remains unscoped', async t => {
  const { root, services } = await setup(t);
  const one = await services.project.initialize({ name: '甲', rootPath: path.join(root, '甲') }, signal());
  const two = await services.project.initialize({ name: '乙', rootPath: path.join(root, '乙') }, signal());
  const file = path.join(two.rootPath, '工程资料', '秘密.txt'); await writeFile(file, '乙资料');
  const other = (await services.catalog.load(signal())).sources.find(s => s.modelId === two.modelId && s.category === '工程资料')!;
  const tools = createTools(services);
  assert.equal(tools.length, 11);
  const resourceReadTool = tools.find(tool => tool.name === 'vtsuite_resource_read')!;
  const resourceSearchTool = tools.find(tool => tool.name === 'vtsuite_resource_search')!;
  const resourceLocateTool = tools.find(tool => tool.name === 'vtsuite_resource_locate')!;
  assert.match((resourceReadTool.parameters as any).properties.resourceId.description, /当前型号上下文.*已知时直接使用/);
  assert.match(resourceReadTool.description, /文件名.*正文.*不需先调用 resource_locate/);
  assert.match(resourceSearchTool.description, /结果已包含文件名、路径和 resourceId.*不必另调 resource_locate/);
  assert.match(resourceLocateTool.description, /仅在用户需要这些位置元数据时调用/);
  assert.match((resourceLocateTool.parameters as any).properties.revealInExplorer.description, /默认 false.*不执行界面定位/);
  const argsByName: Record<string, object> = {
    resource_search: { query: '' }, resource_read: { resourceId: 'known-resource' },
    model_create: { name: 'new model' }, source_register: { modelId: one.modelId, path: 'C:\\known.txt' },
    source_update: { sourceId: other.id, path: 'C:\\known.txt' }, source_unregister: { sourceId: other.id },
    resource_open: { resourceId: 'known-resource' }, resource_locate: { resourceId: 'known-resource' },
  };
  const concurrency = (name: string, args: object = argsByName[name] ?? {}) => tools.find(tool => tool.name === `vtsuite_${name}`)!.isConcurrencySafe?.(args);
  for (const name of ['model_list', 'source_list', 'resource_search', 'resource_read']) assert.equal(concurrency(name), true, `${name} is a read-only catalog tool`);
  for (const name of ['model_create', 'source_register', 'source_update', 'source_unregister', 'resource_open']) assert.notEqual(concurrency(name), true, `${name} must not overlap other work`);
  assert.equal(concurrency('resource_locate'), true, 'metadata-only locate is read-only');
  assert.notEqual(concurrency('resource_locate', { ...argsByName.resource_locate, revealInExplorer: true }), true, 'opening Explorer has a UI side effect');
  const run = async (name: string, args: object, agent = true) => tools.find(t => t.name === `vtsuite_${name}`)!.execute(args, { signal: signal(), ...(agent ? { agent: { id: 'native-session' } } : {}) } as never) as Promise<Record<string, any>>;
  const list = await run('source_list', {}); assert.equal(list.sources.length, 6); assert.ok(list.sources.every((s: any) => s.modelId === one.modelId));
  for (const name of ['source_list','resource_search']) assert.equal((await run(name, { query: '', modelId: two.modelId })).status, 'MODEL_SCOPE_DENIED');
  for (const name of ['resource_read','resource_open','resource_locate']) assert.equal((await run(name, { resourceId: resourceId(other.id, '秘密.txt'), revealInExplorer: true })).status, 'MODEL_SCOPE_DENIED');
  assert.equal((await run('resource_search', { query: '', sourceId: other.id })).status, 'MODEL_SCOPE_DENIED');
  assert.equal((await run('source_unregister', { sourceId: other.id })).status, 'MODEL_SCOPE_DENIED');
  const ownDirectory = (await run('source_list', {})).sources.find((s: {type: string}) => s.type === 'directory');
  await writeFile(path.join(ownDirectory.absolutePath, 'direct-resource.txt'), '直接按已知 resourceId 读取');
  const directRead = await run('resource_read', { resourceId: resourceId(ownDirectory.id, 'direct-resource.txt') });
  assert.equal(directRead.filename, 'direct-resource.txt'); assert.equal(directRead.text, '直接按已知 resourceId 读取');
  await writeFile(path.join(ownDirectory.absolutePath, 'read-unique-one.txt'), '工程记录');
  const unique = await run('resource_search', { sourceId: ownDirectory.id, query: 'read-unique', readUnique: true });
  assert.equal(unique.results[0].filename, 'read-unique-one.txt'); assert.equal(unique.preview.text, '工程记录');
  await writeFile(path.join(ownDirectory.absolutePath, 'read-unique-two.txt'), '另一份记录');
  const multiple = await run('resource_search', { sourceId: ownDirectory.id, query: 'read-unique', readUnique: true });
  assert.equal(multiple.results.length, 2);
  assert.equal(multiple.preview, undefined);
  assert.equal((await run('source_list', {}, false)).sources.length, 12);
  assert.equal((await run('model_list', {})).models.length, 1);
});
test('on-demand search pagination returns more than 50 files without duplicates', async t => {
  const { root, services } = await setup(t);
  const model = await services.project.initialize({ name: '分页', rootPath: path.join(root, '分页') }, signal());
  for (let i = 0; i < 75; i++) await writeFile(path.join(model.rootPath, '工程资料', `测试-${String(i).padStart(3,'0')}.txt`), String(i));
  const first = await services.search.search({ query: '测试-', modelId: model.modelId, limit: 50 }, signal());
  assert.equal(first.results.length, 50); assert.equal(first.nextOffset, 50);
  const next = await services.search.search({ query: '测试-', modelId: model.modelId, limit: 50, offset: first.nextOffset! }, signal());
  assert.equal(next.results.length, 25); assert.equal(next.nextOffset, null);
  assert.equal(new Set([...first.results, ...next.results].map(r => r.resourceId)).size, 75);
});
test('a real Windows directory write denial prevents initialization and catalog writes', { skip: process.platform !== 'win32' }, async t => {
  const { root, services } = await setup(t);
  const modelRoot = path.join(root, '禁止写入的目录'); await mkdir(modelRoot);
  const user = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
  await exec('icacls.exe', [modelRoot, '/deny', `${user}:(W)`], { windowsHide: true });
  try {
    await assert.rejects(services.project.initialize({ name: '不能创建', rootPath: modelRoot }, signal()), error => ['EACCES','EPERM'].includes((error as NodeJS.ErrnoException).code ?? ''));
    assert.equal((await services.catalog.load(signal())).models.length, 0);
  } finally { await exec('icacls.exe', [modelRoot, '/remove:d', user], { windowsHide: true }); }
});
test('a bound Agent receives the current resource identity and the installed shortcuts', async t => {
  const { root, services } = await setup(t);
  const model = await services.catalog.create({ name: '本机型号' }, signal());
  const file = path.join(root, 'sample.txt');
  await writeFile(file, 'known');
  const source = await services.catalog.register({ modelId: model.id, path: file }, signal());
  await services.catalog.bindSession(model.id, 'model-agent', signal());
  const ctx = new Context(); t.after(async () => { await ctx.fiber.dispose(); });
  ctx.provide('tools');
  ctx.set('tools', { register: () => () => {} } as never);
  new SystemPrompt(ctx, {});
  ctx.systemPrompt.tools(() => ({ schemas: [
    { name: 'vtsuite_tm_live_snapshot', description: 'live telemetry', parameters: { type: 'object', properties: {} } },
    { name: 'vtsuite_resource_read', description: 'read resource', parameters: { type: 'object', properties: {} } },
  ] }));
  const fork = ctx.plugin(libraryPlugin, { catalogPath: services.catalog.filename }); await fork.await();
  const assembly = await ctx.systemPrompt.assemble({ agent: { id: 'model-agent' } } as never);
  const context = JSON.parse(assembly.contexts.find(c => c.name === 'vtsuite:model')!.text);
  assert.equal(context.sources[0].resourceId, resourceId(source.id, ''));
  const routing = assembly.sections.find(c => c.name === 'vtsuite:tool-routing')!.text;
  assert.ok(!routing.includes(model.id), 'dynamic model and source identities stay in the runtime context');
  assert.ok(!assembly.contexts.some(c => c.name === 'vtsuite:tool-routing'));
  assert.match(routing, /vtsuite_tm_live_snapshot/);
  assert.match(routing, /文件名只用 vtsuite_resource_read/);
  assert.doesNotMatch(routing, /vtsuite_resource_locate/);
  assert.doesNotMatch(routing, /vtsuite_history_investigate/);
  assert.deepEqual(assembly.tools.map(tool => tool.name).sort(), ['vtsuite_resource_read', 'vtsuite_tm_live_snapshot']);
  const unbound = await ctx.systemPrompt.assemble({ agent: { id: 'unbound-chat' } } as never);
  assert.ok(!unbound.sections.some(c => c.name === 'vtsuite:tool-routing'));
});
test('an unreadable VTSuite catalog does not break native DSH prompt assembly', async t => {
  const { services } = await setup(t);
  await writeFile(services.catalog.filename, '{invalid');
  const ctx = new Context(); t.after(async () => { await ctx.fiber.dispose(); });
  ctx.provide('tools'); ctx.set('tools', { register: () => () => {} } as never);
  new SystemPrompt(ctx, {});
  const fork = ctx.plugin(libraryPlugin, { catalogPath: services.catalog.filename }); await fork.await();
  const assembly = await ctx.systemPrompt.assemble({ agent: { id: 'plain-native-session' } } as never);
  assert.ok(assembly.sections.some(section => section.name === 'harness:identity'));
  assert.ok(assembly.contexts.some(context => context.name === 'vtsuite:catalog-error' && context.text.includes('CATALOG_INVALID')));
  assert.equal(await readFile(services.catalog.filename, 'utf8'), '{invalid');
});
test('an existing DSH Workspace title does not prevent a same-name model using a different root', async t => {
  const { root, services } = await setup(t);
  const ctx = new Context(); t.after(async () => { await ctx.fiber.dispose(); });
  ctx.provide('tools'); ctx.set('tools', { register: () => () => {} } as never);
  const workspaces = [{ id: 'existing-workspace', title: '天问二号', sessionIds: [] }];
  let renameCalls = 0;
  ctx.provide('workspaceRegistry'); ctx.set('workspaceRegistry', { list: () => workspaces } as never);
  ctx.provide('workspaceController'); ctx.set('workspaceController', {
    create: async () => { workspaces.push({ id: 'new-workspace', title: '新主文件夹', sessionIds: [] }); return { created: true, workspace: { workspaceId: 'new-workspace', title: '新主文件夹' } }; },
    rename: async () => { renameCalls++; throw new Error('duplicate native title'); },
  } as never);
  const fork = ctx.plugin(libraryPlugin, { catalogPath: services.catalog.filename }); await fork.await();
  const live = ctx.get('vtsuiteLibrary') as ReturnType<typeof createServices>;
  const model = await live.project.initialize({ name: '天问二号', rootPath: path.join(root, '新主文件夹') }, signal());
  assert.equal(model.workspaceId, 'new-workspace'); assert.equal(renameCalls, 0);
  assert.equal((await services.catalog.load(signal())).models.length, 1);
});
