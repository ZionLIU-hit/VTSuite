import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { WorkbenchHeader } from '../packages/vtsuite-library-ui/src/workbench-header.js';

test('all workbenches share title, full model tooltip, context and action order', () => {
  for (const [kind, title] of [
    ['telecommand','遥控'], ['telemetry','遥测'], ['monitoring','状态监视'],
    ['history','历史查询'], ['testing','测试细则'], ['running','运行监视'],
  ] as const) {
    const html = renderToStaticMarkup(React.createElement(WorkbenchHeader, {
      kind, model:'测试型号 · 01', context: React.createElement('span', null, '状态'),
      children: React.createElement('button', { 'aria-pressed': true }, '操作'),
    }));
    assert.ok(html.includes('data-feature="' + kind + '"'));
    assert.ok(html.includes('<h1>' + title + '</h1>'));
    assert.match(html, /<svg .*aria-hidden="true".*<h1>.*title="测试型号 · 01">测试型号 · 01<.*>状态<.*vt-workspace-actions.*aria-pressed="true">操作</);
  }
});

test('no model and no status still leave agent actions accessible', () => {
  const html = renderToStaticMarkup(React.createElement(WorkbenchHeader, {
    kind:'history', children: React.createElement('button', null, 'DSH Agent'),
  }));
  assert.match(html, /未选择型号.*<button>DSH Agent<\/button>/);
});
