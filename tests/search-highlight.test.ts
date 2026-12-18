import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ClearSearch, createSearchHighlight } from '../packages/vtsuite-library-ui/src/search-highlight.js';

test('highlights literal terms, longest first, without changing text or leaking lastIndex across cells', () => {
  const highlight = createSearchHighlight('gn GNC 启控 [1]+ .');
  const html = (s: string) => renderToStaticMarkup(React.createElement('span', null, highlight(s)));
  assert.equal(html('GNC启控[1]+.<>'), '<span><mark>GNC</mark><mark>启控</mark><mark>[1]+</mark><mark>.</mark>&lt;&gt;</span>');
  assert.equal(highlight('out'), 'out');
  assert.equal(html('gncgnc'), '<span><mark>gnc</mark><mark>gnc</mark></span>');
  assert.equal(createSearchHighlight('   ')(0), '0');
  assert.equal(highlight(undefined), '');
});

test('clear button is absent when empty and never submits a surrounding form', () => {
  const render = (value: string) => renderToStaticMarkup(React.createElement(ClearSearch, { value, onClear() {} }));
  assert.equal(render(''), '');
  assert.match(render('  '), /type="button".*aria-label="清空搜索"/);
});
