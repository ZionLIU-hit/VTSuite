import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { OptionSearch } from '../packages/vtsuite-telemetry-ui/src/option-search.js';
import { IssuePanel } from '../packages/vtsuite-telemetry-ui/src/issue-panel.js';

test('telemetry option search previews visible matches without touching native choices', () => {
  const render = (value: string) => renderToStaticMarkup(createElement(OptionSearch, {
    label: '公式变量搜索', placeholder: '按 ID 或名称筛选', count: 6000,
    first: { id: 'TM123', name: '母线电压', sourceSymbol: 'v_bus' }, value, onChange() {},
  }));
  const active = render('tm1 电压');
  assert.match(active, /<mark[^>]*>TM1<\/mark>23/);
  assert.match(active, /母线<mark[^>]*>电压<\/mark>/);
  assert.match(active, /清空公式变量搜索/);
  assert.doesNotMatch(render(''), /<mark|清空公式变量搜索|vtm-search-preview/);
});

test('diagnostic search marks only matched text and escapes user-provided messages', () => {
  const html = renderToStaticMarkup(createElement(IssuePanel, {
    issues: [{ id: 'TM003', name: 'A', message: '无效 <data> [0]' }], severity: 'all', query: 'tm003 [0]',
    errorTotal: 1, warningTotal: 0, issueTotal: 1, matchedTotal: 1, offset: 0,
    onSeverity() {}, onQuery() {}, onNext() {}, onLocate() {},
  }));
  assert.match(html, /<mark[^>]*>TM003<\/mark>/);
  assert.match(html, /&lt;data&gt; <mark[^>]*>\[0\]<\/mark>/);
  assert.match(html, /清空诊断搜索/);
});
