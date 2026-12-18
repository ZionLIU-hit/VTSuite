import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ParameterList, type useTable } from '../packages/vtsuite-telecommand-ui/src/special-tables.js';

test('the parameter library marks matched text only in settled rows, keeping raw input intact', () => {
  const table: ReturnType<typeof useTable> = {
    rows: [{ row: 1, name: '姿态增益', code: 'P[1]', type: 'float32', little: false,
      symbol: 'Kp', variable: '', group: '飞控', description: '', unit: '', initial: '', options: [] }],
    info: null, total: 1, query: '姿态 p[1] kp 飞控', offset: 0, error: '', pending: false,
    search() {}, setOffset() {},
  };
  const render = (patch: Partial<typeof table>) => renderToStaticMarkup(React.createElement(ParameterList, {
    table: { ...table, ...patch },
  }));
  const markup = render({});
  assert.match(markup, /value="姿态 p\[1\] kp 飞控"/);
  assert.match(markup, /aria-label="清空搜索"/);
  assert.deepEqual(Array.from(markup.matchAll(/<mark class="vt-search-hit">([^<]+)<\/mark>/g), hit => hit[1]),
    ['P[1]', '姿态', 'Kp', '飞控']);
  assert.doesNotMatch(render({ pending: true }), /<mark/);
  assert.doesNotMatch(render({ query: '' }), /<mark|清空搜索/);
});
