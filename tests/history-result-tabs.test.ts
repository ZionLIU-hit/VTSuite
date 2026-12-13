import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { historyTabKey, type HistoryQueryTab } from '../packages/vtsuite-history/src/controller.js';
import { HistoryResultTabs, splitHistoryResultTabs } from '../packages/vtsuite-history/src/history-result-tabs.js';

function result(id: string, queryId = id): HistoryQueryTab {
  return { queryId, ...(id === queryId ? {} : { localTabId: id }),
    title: `一段很长而且必须完整保留的历史查询结果 ${id}`, fromNs: '0', toNs: '1000000000',
    columns: [], sourceIds: [], rows: [], pages: [], pageIndex: 0, pageSize: 100, hasMore: false,
    warnings: [], diagnostics: [], sampling: 'raw', valueMode: 'engineering', plotType: 'time', view: 'table',
    loading: false, loadingPlot: false, error: '', selectedCells: [] };
}

test('result tabs shrink before overflowing and promote the selected tab without reordering query state', () => {
  const tabs = ['a', 'b', 'c', 'd'].map(id => result(id));
  const wide = splitHistoryResultTabs(tabs, 'a', 550);
  assert.deepEqual(wide.visible.map(historyTabKey), ['d', 'c', 'b', 'a']);
  assert.deepEqual(wide.hidden, []);

  const narrow = splitHistoryResultTabs(tabs, 'd', 320);
  assert.deepEqual(narrow.visible.map(historyTabKey), ['d', 'c']);
  assert.deepEqual(narrow.hidden.map(historyTabKey), ['b', 'a']);

  const promoted = splitHistoryResultTabs(tabs, 'a', 320);
  assert.deepEqual(promoted.visible.map(historyTabKey), ['d', 'a']);
  assert.deepEqual(promoted.hidden.map(historyTabKey), ['c', 'b']);
  assert.deepEqual(tabs.map(historyTabKey), ['a', 'b', 'c', 'd']);

  const closedHidden = splitHistoryResultTabs(tabs.filter(tab => historyTabKey(tab) !== 'c'), 'a', 320);
  assert.deepEqual(closedHidden.visible.map(historyTabKey), ['d', 'a']);
  assert.deepEqual(closedHidden.hidden.map(historyTabKey), ['b']);
});

test('very narrow result strips keep the active local tab even when it shares a native query handle', () => {
  const original = result('query');
  const borrowed = result('borrowed-plot', 'query');
  const tabs = [original, borrowed, ...Array.from({ length: 20 }, (_, index) => result(`q-${index}`))];
  for (const width of [0, 60, 180]) {
    const { visible, hidden } = splitHistoryResultTabs(tabs, 'borrowed-plot', width);
    assert.deepEqual(visible, [borrowed]);
    assert.equal(hidden.length, tabs.length - 1);
    assert.ok(hidden.includes(original));
  }
});

test('tab and overflow close controls have the full accessible description and stable local identity', () => {
  const original = result('query');
  const borrowed = result('borrowed-plot', 'query');
  const html = renderToStaticMarkup(React.createElement(HistoryResultTabs, {
    tabs: [original, borrowed], pane: 'left', activeTabId: 'query', onActivate() {}, onClose() {},
    onMove() {}, onFloat() {}, onRename() {}, onDetails() {},
  }));
  assert.match(html, /role="tab" data-history-tab-id="query" aria-selected="true" aria-haspopup="menu" tabindex="0" aria-label="一段很长而且必须完整保留的历史查询结果 query"/);
  assert.match(html, /<\/button><button type="button" class="vh-result-tab-close" data-history-close-tab-id="query" aria-label="关闭结果：一段很长而且必须完整保留的历史查询结果 query"/);
  assert.match(html, /<summary aria-label="更多历史查询结果（1）"/);
  assert.match(html, /<li data-history-overflow-tab-id="borrowed-plot"/);
  assert.match(html, /data-history-close-tab-id="borrowed-plot" aria-label="关闭结果：一段很长而且必须完整保留的历史查询结果 borrowed-plot"/);
});
