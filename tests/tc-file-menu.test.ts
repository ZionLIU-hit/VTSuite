import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createProtocolDraft } from '../packages/vtsuite-telecommand-ui/src/protocol-draft.js';
import { newProtocolModal, resourceMenuItems } from '../packages/vtsuite-telecommand-ui/src/resource-menus.js';
import { FileMenu } from '../packages/vtsuite-telecommand-ui/src/file-menu.js';
import type { TelecommandController, TcState } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import type { DirectoryPreview } from '../packages/vtsuite-telecommand-ui/src/vtc-catalog.js';

function fileMenu(state: Partial<TcState> = {}) {
  const noop = () => {};
  return renderToStaticMarkup(React.createElement(FileMenu, {
    controller: {} as TelecommandController, state: {modelId:'m', ...state} as TcState, model:{name:'Test'},
    onProtocol:noop, onCommands:noop, onBin:noop, onOpenInterface:noop, onHistory:noop
  }));
}

test('File groups imports, exports and library management into three separate flyouts', () => {
  const html = fileMenu();
  const submenus = [...html.matchAll(/<div class="vtc-submenu" role="menu" aria-label="([^"]+)" hidden="">(.*?)<\/div>/gs)];
  assert.deepEqual(submenus.map(m => m[1]), ['协议库管理','导入','导出']);
  const [management, imports, exports] = submenus.map(m => m[2]);
  for (const label of ['导入遥控协议…','导入遥控协议（XLSX）…','场景协议（XLSX）…','合并导入协议…','导入指令库…','导入 BIN…','导入记录与 B 令…']) {
    assert.ok(imports.includes('>' + label + '<'),label);
    assert.equal(html.split('>' + label + '<').length, 2);
  }
  assert.match(management, /复制协议库…/);
  assert.match(exports, /JSON.*XML.*DOCX/);
  assert.match(html, />接口与封装…</);
  assert.match(html, />注入格式管理…</);
  assert.doesNotMatch(imports, /注入格式管理/);
  assert.doesNotMatch(imports, /接口与封装/);
  assert.match(imports, /<button role="menuitem">场景协议（XLSX）…/);
  assert.match(fileMenu({busy:'loading'}), /<button role="menuitem" disabled="">场景协议（XLSX）…/);
  assert.doesNotMatch(html, /VTC 指令库|导入 VTC 整库/);
});

test('File and context menu add a protocol definition to the active library', () => {
  assert.match(fileMenu(), /<button[^>]+disabled=""[^>]+>新增协议…/);
  assert.match(fileMenu({protocolDraft:createProtocolDraft({resourceId:'draft', version:'1', commands:[]})}), /<button role="menuitem">新增协议…/);
  for (const context of ['protocol-empty', 'protocol-category'] as const)
    assert.ok(resourceMenuItems(context).find(item => item.id === 'command-new')?.label.includes('新增协议'));
  assert.deepEqual(newProtocolModal([{command_id:'tc_001'}, {command_id:'TC_003'}], '分类'), {
    kind:'command-new', name:'新协议', commandId:'TC_002', category:'分类'
  });
  assert.equal(newProtocolModal([]).category, '未分类');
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

test('creating a definition from send management switches to the protocol editor without saving the file',async () => {
  const {TelecommandController}=await import('../packages/vtsuite-telecommand-ui/src/controller.js');
  const {createProtocolDraft}=await import('../packages/vtsuite-telecommand-ui/src/protocol-draft.js');
  const library={subscribe:()=>()=>{},getSnapshot:()=>({selectedId:'demo'})};
  const calls:string[]=[];
  const tc=new TelecommandController(library as any,async op=>{calls.push(op);return {status:'OK'};});
  try {
    const protocolDraft=createProtocolDraft({commands:[],resourceId:'demo',version:'v1'});
    tc.patch({protocolDraft,protocol:{status:'OK',resourceId:'demo'},mode:'bin',page:'catalog'});
    await tc.createCommand({command_id:'TC_001',name:'Example',parameters:[]});
    const s=tc.getSnapshot();
    assert.equal(s.mode,'protocol');
    assert.equal(s.page,'edit');
    assert.equal(s.commandId,'TC_001');
    assert.equal(s.dirty,true);
    assert.deepEqual(calls,[]);
  } finally {await tc.dispose();}
});
