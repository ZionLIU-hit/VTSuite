import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CommandDrawer, drawerProtocol, drawerProtocols } from '../packages/vtsuite-testing-ui/src/command-drawer.js';
import { commandKey } from '../packages/vtsuite-testing-ui/src/command-choices.js';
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
  assert.match(html, />协议<.*>BIN<.*3100 条.*刷新指令库.*收起指令库.*搜索指令.*乙协议.*最近使用.*本细则已用.*指令79.*加载更多/s);
  assert.doesNotMatch(html, /<select/);
  assert.match(html, /aria-haspopup="listbox"/);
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
  assert.match(html, /aria-pressed="true">BIN.*BZ2001 转太阳定向.*vt-drawer-insert/s);
  assert.doesNotMatch(html, /vt-command-file|<select/);
});

test('drawer quick groups resolve only visible keys and directories render before ungrouped rows', () => {
  const catalog = { rows: catalogRows([{ protocol: protocols[1], commands: [
    { id: 'A', label: '启动', category: '硬件/控制' }, { id: 'B', label: '停止', category: '硬件/控制' },
    { id: 'C', label: '模式', category: '软件' }, { id: 'D', label: '日志' },
  ] }]) };
  const html = renderToStaticMarkup(React.createElement(CommandDrawer, {
    modelId: 'demo', protocol: protocols[1], selectProtocol() {}, insert() {}, close() {}, busy: false,
    recentKeys: [commandKey('a', 'D'), commandKey('b', 'A')], usedKeys: [commandKey('b', 'A'), commandKey('b', 'B')],
    resources: { protocols, bins: [], catalog, firmware: [] },
  }));
  assert.match(html, /最近使用<small>1.*本细则已用<small>2.*vt-drawer-crumbs.*全部/s);
  assert.match(html, /vt-drawer-folder.*硬件.*控制.*<small>2.*日志/s);
  assert.match(html, /vt-drawer-folder.*软件.*<small>1.*日志/s);
  assert.equal(html.match(/draggable="true"/g)?.length, 1);
  assert.doesNotMatch(html, /插入 启动/);
});
