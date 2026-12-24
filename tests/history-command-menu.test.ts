import assert from 'node:assert/strict';
import test from 'node:test';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {CommandMenu} from '../packages/vtsuite-history/src/history-command-menu.js';

const markers = [
  {timeNs:'1000000000', name:'供电切换开始'},
  {timeNs:'2000000000', name:'供电切换完成'},
];

test('history without command markers reserves no menu space', () => {
  assert.equal(renderToStaticMarkup(createElement(CommandMenu, {markers:[]})), '');
});

test('history shows only the command count until the result menu opens', () => {
  const html = renderToStaticMarkup(createElement(CommandMenu, {markers}));
  assert.match(html, />发令 2 条</);
  assert.match(html, /aria-expanded="false"/);
  assert.doesNotMatch(html, /供电切换|role="dialog"|关闭记录定位/);
});

test('pending history selection keeps a distinct label and dismiss control', () => {
  const html = renderToStaticMarkup(createElement(CommandMenu, {markers, pending:true, onDismiss() {}}));
  assert.match(html, />待查发令 2 条</);
  assert.match(html, /aria-label="关闭记录定位"/);
});
