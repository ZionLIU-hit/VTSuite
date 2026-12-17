import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CommandDrawer, drawerProtocol, drawerProtocols } from '../packages/vtsuite-testing-ui/src/command-drawer.js';
import { catalogRows, commandStep } from '../packages/vtsuite-testing-ui/src/command-shelf.js';

const protocols = [{ id: 'a', label: '甲协议' }, { id: 'b', label: '乙协议' }];
const commands = Array.from({ length: 3100 }, (_, i) => ({ id: 'BZ' + i, label: '指令' + i, category: '星上' }));

test('a detached editor can browse registered protocols without a local TC selection', () => {
  const files = drawerProtocols({ protocols, loadedProtocols: [] });
  assert.deepEqual(files, protocols);
  assert.equal(drawerProtocol(files, [], '', false), undefined);
  assert.equal(drawerProtocol(files, [], '', true)?.id, 'a');
  assert.equal(drawerProtocol(files, [], 'b', true)?.id, 'b');
  assert.equal(drawerProtocol(files, [files[1]], '', true)?.id, 'b');
  assert.equal(drawerProtocol(files, [files[1]], 'a', true)?.id, 'a');
  assert.deepEqual(drawerProtocols({ protocols, loadedProtocols: [files[0]] }), protocols);
});

test('the side panel exposes protocol and BIN insertion with a bounded first page', () => {
  const catalog = { rows: catalogRows([{ protocol: protocols[1], commands }]) };
  const html = renderToStaticMarkup(React.createElement(CommandDrawer, {
    modelId: 'demo', protocol: protocols[1], selectProtocol() {}, insert() {}, close() {}, busy: false,
    resources: { protocols, bins: [], catalog, firmware: [] },
  }));
  assert.match(html, /<aside.+协议与指令待选区/);
  assert.match(html, /协议指令.*BIN 指令.*甲协议.*乙协议.*搜索指令.*指令79.*加载更多/s);
  assert.equal(html.match(/draggable="true"/g)?.length, 80);
  assert.doesNotMatch(html, /指令80|<dialog/);
  const step = commandStep({ modelId: 'demo', kind: 'command', resourceId: 'b',
    commandId: 'BZ79', name: 'ignored' }, { protocols, bins: [] }, commands);
  assert.equal(step.payload?.protocol_resource_id, 'b');
  assert.equal(step.payload?.command_id, 'BZ79');
});

test('an editor with only BIN files opens its BIN list directly', () => {
  const html = renderToStaticMarkup(React.createElement(CommandDrawer, {
    modelId: 'demo', selectProtocol() {}, insert() {}, close() {}, busy: false,
    resources: { protocols: [], bins: [{ id: '1', label: 'BZ2001 转太阳定向' }], firmware: [] },
  }));
  assert.match(html, /按目录.*按分类.*BZ2001 转太阳定向.*插入/s);
});
