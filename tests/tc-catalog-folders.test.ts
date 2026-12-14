import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { catalogTree } from '../packages/vtsuite-telecommand-ui/src/catalog-folders.js';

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

test('send explorer only shows loaded folders and keeps explicit load actions', async () => {
  const result = await build({
    stdin: { contents: `
      import React from 'react';
      import { renderToStaticMarkup } from 'react-dom/server';
      import { Explorer } from './packages/vtsuite-telecommand-ui/src/explorer';
      export function render(folder) {
        const state = { modelId: 'm', page: 'catalog', commands: [], catalogFilter: { folder },
          catalogIndex: { total: 11, opened: 8, folders: [{ path: 'D:/commands/loaded', count: 8 }] } };
        const controller = { getSnapshot: () => state, subscribe: () => () => {}, scrollPositions: new Map() };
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
  const { render } = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'));
  const base = render();
  assert.match(base, /指令工作集/);
  assert.match(base, /加载文件/);
  assert.match(base, /加载目录/);
  assert.match(base, /aria-pressed="true">全部已加载<small>8/);
  assert.doesNotMatch(base, /型号指令库|unloaded|<small>11/);
  assert.match(render('D:/commands/loaded'), /title="D:\/commands\/loaded" aria-pressed="true"/);
});
