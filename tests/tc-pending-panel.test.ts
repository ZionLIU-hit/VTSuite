import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { pendingBin } from '../packages/vtsuite-telecommand-ui/src/pending.js';

// Render with the same CSS-as-text loader as the DSH bundle, using only demo assets.
const result = await build({
  stdin: { contents: `
    import React from 'react';
    import { renderToStaticMarkup } from 'react-dom/server';
    import { PendingPanel } from './packages/vtsuite-telecommand-ui/src/pending-panel';
    import { SimpleModal } from './packages/vtsuite-telecommand-ui/src/simple-modals';
    import { BinCatalog } from './packages/vtsuite-telecommand-ui/src/bin-catalog';
    export function render(state, routes = []) {
      const controller = {getSnapshot: () => state, subscribe: () => () => {}};
      if (state.modal?.kind === 'send') return renderToStaticMarkup(<SimpleModal controller={controller}
        library={{getSnapshot: () => ({models: []})}}/>);
      return renderToStaticMarkup(<><BinCatalog state={state} controller={controller}/>
        <PendingPanel state={state} controller={controller} testing={{}} interfaces={{routes}}/></>);
    }`, resolveDir: process.cwd(), loader: 'tsx' },
  platform: 'node', format: 'esm', banner: { js: `import { createRequire } from 'node:module'; const require = createRequire(${JSON.stringify(import.meta.url)});` }, write: false, bundle: true,
  loader: { '.css': 'text' }, define: { 'process.env.NODE_ENV': '"production"' },
});
const { render } = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'));
test('staging and immediate send have distinct controls and transfer identifies its destination', () => {
  const row = pendingBin('m', 'asset', { status: 'OK', file: { name:'demo', size: 12 }, metadata: { targetType:'standard', payloadSemantics:'command_payload', sourceCommandId:'C1' }, payloadHash:'hash', resourceId:'asset' });
  const state = { page: 'catalog', modelId:'m', pending: [row], currentPending: row.key, binSettings: {} };
  const base = render(state);
  assert.match(base,/加入待发区/);
  assert.equal(base.match(/反解指令/g)?.length, 2);
  assert.doesNotMatch(base, /查看内容|vtc-pending-detail|<tr[^>]* draggable=/);
  assert.match(base, /vtc-drag-grip/);
  assert.match(base,/双击发送本行/);
  const empty = render({ ...state, pending: [], catalogFilter: { openedOnly: true } });
  assert.match(empty,/工作集/);
  assert.match(empty,/点击 ＋ 或拖入指令/);
  assert.doesNotMatch(empty,/已打开|双击或拖入/);
  assert.match(base,/立即发送第 1 条/);
  assert.match(base,/C1/);
  assert.match(base,/全部转入测试细则/);
  assert.doesNotMatch(base,/复核发送|确认本次发送/);
  for (const status of ['STATE_UNCERTAIN','PENDING_AUTH']) {
    const after = render({ ...state, pending:[{ ...row, result: status }] });
    if (status === 'STATE_UNCERTAIN') assert.match(after, /待核实/);
    assert.match(after, /<button[^>]*disabled[^>]*>立即发送第 1 条/);
  }
  const dialog = render({ ...state, modal: { kind:'pending-transfer', keys:[row.key], destination:{name:'离线草稿',stepCount:2} } });
  assert.match(dialog,/追加到「离线草稿」/);
  assert.match(dialog,/从第 3 步开始/);
  assert.match(dialog,/转入 1 步/);
});

test('each pending icon follows its own route and result, independent of the current row', () => {
  const row = pendingBin('m', 'asset', { status: 'OK', file: { name: 'demo', size: 12 },
    metadata: { targetType: 'standard', payloadSemantics: 'command_payload', sourceCommandId: 'A1' },
    payloadHash: 'hash', resourceId: 'asset' });
  const route = { targetType: 'dynamics', interfaceId: 'a', revision: '2', enabled: true, host: 'localhost', port: 1 };
  const bound = { ...row, interfaceId: route.interfaceId, interfaceRevision: route.revision };
  const rows = [bound, { ...bound, key: 'other', interfaceRevision: '1' }, { ...bound, key: 'done', result: 'LOCAL_UDP_WRITTEN' }];
  const state = { page: 'catalog', modelId: 'm', pending: rows, currentPending: 'other', binSettings: {} };
  const icons = (html: string) => html.match(/<button[^>]+vtc-pending-send[^>]*>/g) ?? [];
  const list = icons(render(state, [route]));
  assert.equal(list.length, 3);
  assert.doesNotMatch(list[2], /disabled/);
  assert.doesNotMatch(render(state, [route]), /本机已写入|已发送|LOCAL_UDP_WRITTEN/);
  assert.match(list[0], /立即发送第 1 条 · demo/);
  assert.doesNotMatch(list[0], /disabled/);
  assert.match(list[1], /disabled/);
  assert.match(list[1], /立即发送第 2 条 · demo/);
  for (const disabled of [render(state), render({ ...state, pending: [row] }, [route]), render(state, [{ ...route, enabled: false }]),
    render({ ...state, busy: 'busy' }, [route]), render({ ...state, binSettingsDirty: true }, [route])]) {
    assert.ok(icons(disabled).every(button => button.includes('disabled')));
  }
});

test('a manual request has one explicit confirmation while external reviews retain acknowledgement and denial', () => {
  const request = { modelId: 'm', requestId: 'id', state: 'PENDING_AUTH', target: { mode: 'simulation', host: 'localhost', port: 1234 } };
  const manual = render({ modal: { kind: 'send', request, routeReview: true } });
  assert.match(manual, /核对并发送/);
  assert.match(manual, /取消<\/button>/);
  assert.match(manual, /localhost:1234/);
  assert.doesNotMatch(manual, /拒绝发送|checkbox|确认本次发送/);
  const external = render({ modal: { kind: 'send', request, checked: false } });
  assert.match(external, /拒绝发送/);
  assert.match(external, /已核对本次具体发送/);
  assert.match(external, /disabled[^>]*>确认本次发送/);
  assert.doesNotMatch(external, /核对并发送/);
});
