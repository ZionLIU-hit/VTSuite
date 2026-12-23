import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { EventTable } from '../packages/vtsuite-events/src/event-table.js';

test('event and send filters share six internal dividers for seven headers and keep grouped rows intact', () => {
  const children = React.createElement('tbody', {}, React.createElement('tr', {},
    React.createElement('td', { colSpan: 7 }, '测试细则')));
  for (const sendTable of [false, true]) {
    const html = renderToStaticMarkup(React.createElement(EventTable, { sendTable, children }));
    assert.equal(html.match(/role="separator"/g)?.length, 6);
    assert.equal(html.match(/aria-orientation="vertical"/g)?.length, 6);
    assert.match(html, /aria-label="调整时间列宽"/);
    assert.doesNotMatch(html, /aria-label="调整结果列宽"/);
    assert.ok(html.includes('aria-label="调整' + (sendTable ? '指令名称' : '名称') + '列宽"'));
    assert.match(html, /B 令显示表中原码/);
    assert.match(html, /<td colSpan="7">测试细则<\/td>/i);
    assert.doesNotMatch(html, /aria-sort/);
  }
});
