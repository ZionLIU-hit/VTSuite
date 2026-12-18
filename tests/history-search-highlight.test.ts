import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { VariableList } from '../packages/vtsuite-history/src/variable-list.js';

test('history variable browser highlights only the current page and keeps selection on an empty query', () => {
  const rows = Array.from({ length: 6000 }, (_, index) => ({
    key: String(index), value: index, id: 'TM' + index, name: '电源温度', detail: '电池组 ' + index, search: [],
  }));
  const selected = new Set(['5999']);
  const render = (query: string) => renderToStaticMarkup(React.createElement(VariableList<number>, {
    label: '变量', empty: '空', rows, selected, query, limit: 100,
    onQuery() {}, onToggle() {}, onAccept() {},
  }));
  const broad = render('tm 温度 电池');
  assert.equal(broad.match(/role="option"/g)?.length, 120);
  assert.equal(broad.match(/<mark\b/g)?.length, 360);
  assert.match(broad, /aria-label="清空搜索"/);
  const last = render('tm5999');
  assert.match(last, /aria-selected="true"/);
  assert.match(last, /<mark[^>]*>TM5999<\/mark>/);
  const cleared = render('');
  assert.doesNotMatch(cleared, /<mark\b|aria-label="清空搜索"/);
  assert.equal(cleared.match(/role="option"/g)?.length, 120);
  assert.deepEqual([...selected], ['5999']);
});
