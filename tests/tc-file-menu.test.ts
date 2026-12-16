import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FileMenu } from '../packages/vtsuite-telecommand-ui/src/file-menu.js';
import type { TelecommandController, TcState } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import type { DirectoryPreview } from '../packages/vtsuite-telecommand-ui/src/vtc-catalog.js';

test('File separates protocol, commands directory and BIN imports, keeping interface settings separate', () => {
  const noop = () => {};
  const html = renderToStaticMarkup(React.createElement(FileMenu, {
    controller: {} as TelecommandController, state: {modelId:'m'} as TcState, model:{name:'Test'},
    onProtocol:noop, onCommands:noop, onBin:noop, onOpenInterface:noop, onHistory:noop
  }));
  for (const label of ['导入遥控协议…','导入指令库…','导入 BIN…','导入记录与 B 令…','接口设置…'])
    assert.ok(html.includes('>' + label + '<'),label);
  assert.doesNotMatch(html, /VTC 指令库|导入 VTC 整库/);
});

test('folder picker previews only commands and ignores cancellation or switching model', async () => {
  const built = await build({
    stdin: { contents: `
      import React from 'react';
      import { renderToStaticMarkup } from 'react-dom/server';
      import { VtcCatalog } from './packages/vtsuite-telecommand-ui/src/vtc-catalog';
      export { pickCommandDirectory } from './packages/vtsuite-telecommand-ui/src/vtc-catalog';
      export const render = (controller,directory) => renderToStaticMarkup(
        <VtcCatalog controller={controller} directory={directory} model="m" close={() => {}}/>);
    `, resolveDir:process.cwd(), loader:'tsx' },
    platform:'node', format:'esm', bundle:true, write:false, loader:{'.css':'text'},
    define:{'process.env.NODE_ENV':'"production"'},
    banner:{ js:`import { createRequire } from 'node:module'; const require = createRequire(${JSON.stringify(import.meta.url)});` },
  });
  const {pickCommandDirectory,render} = await import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].contents).toString('base64'));
  const state = {modelId:'m'}, requests:unknown[] = [], previews:DirectoryPreview[] = [];
  const info = {id:'directory', count:0, bins:4, fields:0, bCount:0, bWorkbook:false, special:false};
  const controller = {
    work: (_label:string, fn:(model:string) => Promise<void>) => fn('m'),
    getSnapshot: () => state,
    request: async (...args: unknown[]) => { requests.push(args); return {preview:info}; },
  };
  const path = 'sample/commands', show = (preview:DirectoryPreview) => previews.push(preview);
  await pickCommandDirectory(controller, async () => null, show);
  await pickCommandDirectory(controller, async () => { state.modelId='n'; return path; }, show);
  assert.equal(requests.length,0);
  assert.equal(previews.length,0);
  state.modelId='m';
  await pickCommandDirectory(controller, async () => path, show);
  assert.deepEqual(requests,[['vtc_catalog',{action:'pick_commands',path},'m']]);
  assert.deepEqual(previews,[{path,info}]);
  const html = render(controller,previews[0]);
  assert.match(html,/导入指令库.*sample\/commands.*4 个 BIN.*导入并加载/s);
  assert.doesNotMatch(html,/协议|接口|XLSX|VTC/);
  assert.match(render(controller),/导入 B 令 XLSX/);
});
