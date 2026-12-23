import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServices, createTools } from '../packages/vtsuite-library/src/tools/index.js';
import { groupRegisteredFiles } from '../packages/vtsuite-library-ui/src/registered-directory.js';
import { listRegisteredDirectoryChildren } from '../packages/vtsuite-library-ui/src/directory-browser.js';
import { UnavailableSources } from '../packages/vtsuite-library-ui/src/unavailable-sources.js';
import type { UiSource } from '../packages/vtsuite-library-ui/src/remote.js';

test('a deleted publication directory and BIN can be repaired or unregistered without browsing the deleted path', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vt-missing-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const services = createServices({ catalogPath: path.join(root, 'catalog.json') });
  const { catalog } = services;
  const { id: modelId } = await catalog.create({ name: 'model' }, signal);
  const commands = path.join(root, '指令');
  const legacy = path.join(commands, '细则_20261212-113000_ABCDEF12');
  const bin = path.join(legacy, 'R1_001_demo.bin');
  const kept = path.join(commands, '正常.bin');
  await mkdir(legacy, { recursive: true });
  await writeFile(bin, 'original');
  await writeFile(kept, 'kept');
  const register = (file: string) => catalog.register({
    modelId, path: file, category: '指令', resourceKind: 'command_library', displayName: path.basename(file),
  }, signal);
  const parent = await register(commands), folder = await register(legacy);
  const file = await register(bin), sibling = await register(kept);
  const tools = createTools(services);
  const call = (name: string, args: Record<string, string>) =>
    tools.find(tool => tool.name === 'vtsuite_' + name)!.execute(args, { signal } as never);
  const snapshot = async () => {
    const result = await call('source_list', { modelId }) as { sources: UiSource[] };
    const tree = groupRegisteredFiles(result.sources);
    const html = renderToStaticMarkup(React.createElement(UnavailableSources, {
      sources: tree.topLevel, busy: false, edit() {}, unregister() {}, unregisterAll() {}, menu() {},
    }));
    return { tree, html };
  };
  assert.equal((await snapshot()).html, '');
  const offline = path.join(root, 'offline');
  await rename(legacy, offline);
  const page = await listRegisteredDirectoryChildren({
    source: parent, registeredSources: (await catalog.load(signal)).sources, signal,
  });
  assert.deepEqual(page.children.map(row => row.registeredSourceId), [sibling.id]);
  const missing = await snapshot();
  assert.deepEqual(missing.tree.children.get(parent.id)?.map(row => row.id), [sibling.id]);
  assert.match(missing.html, /^<details[^>]*><summary>不可访问的登记 <span>2<\/span><\/summary>/);
  assert.doesNotMatch(missing.html, /<details[^>]*\bopen\b/);
  assert.match(missing.html, /取消所有登记（2）/);
  assert.equal((missing.html.match(/>取消登记</g) ?? []).length, 2);
  for (const target of [folder, file]) {
    assert.ok(missing.html.includes('修改登记 ' + target.absolutePath));
    assert.ok(missing.html.includes('取消登记 ' + target.absolutePath));
  }
  assert.ok(!missing.html.includes(sibling.absolutePath));
  await rename(offline, legacy);
  const back = await snapshot();
  assert.equal(back.html, '');
  assert.equal(back.tree.children.get(folder.id)?.[0].id, file.id);
  await rename(legacy, offline);
  await call('source_unregister', { sourceId: folder.id });
  const remaining = await snapshot();
  assert.ok(!remaining.html.includes('取消登记 ' + legacy + '"'));
  assert.ok(remaining.html.includes('取消登记 ' + bin));
  await call('source_unregister', { sourceId: file.id });
  assert.equal((await snapshot()).html, '');
  assert.deepEqual((await services.search.search({ modelId, query: '' }, signal)).warnings, []);
  assert.deepEqual((await catalog.load(signal)).sources.map(row => row.id).sort(), [parent.id, sibling.id].sort());
  assert.equal(await readFile(kept, 'utf8'), 'kept');
  assert.equal(await readFile(path.join(offline, path.basename(bin)), 'utf8'), 'original');
});
