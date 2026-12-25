import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { EventRow, RunSendRows } from '../packages/vtsuite-events/src/event-rows.js';
import { changeChecked, selectableRows } from '../packages/vtsuite-events/src/event-selection.js';
import { EventTable } from '../packages/vtsuite-events/src/event-table.js';
import { eventGroups, mergeEventPage } from '../packages/vtsuite-events/src/presentation.js';
import { groupRunSends } from '../packages/vtsuite-events/src/run-sends.js';
import type { VTSuiteEvent } from '../packages/vtsuite-events/src/types.js';

function send(seq: number, changes: Partial<VTSuiteEvent> = {}): VTSuiteEvent {
  return {
    eventId: String(seq), seq, modelId: 'M', timestampUtc: '2026-12-20T01:00:0' + seq + '.000Z',
    type: 'tc.send.udpWritten', status: 'LOCAL_UDP_WRITTEN', severity: 'info', source: 'tc',
    summary: '本机已写入', details: { commandName: '切换模式' }, ...changes,
  };
}
const shown = (events: VTSuiteEvent[]) =>
  selectableRows(groupRunSends(eventGroups(events), 'business').rows, new Set(), 'M');

test('Ctrl toggles individual events and Shift extends over loaded pages in either display direction', () => {
  const page = [send(4), send(5), send(6)];
  const a = changeChecked(new Map(), shown(page), '6');
  const b = changeChecked(a, shown(page), '4');
  assert.deepEqual([...a.keys()], ['6']);
  assert.deepEqual([...b.keys()], ['6', '4']);
  const merged = mergeEventPage(page, [send(1), send(2), send(3), send(4)], 0);
  const visible = shown(merged);
  const c = changeChecked(b, visible, '2', '4');
  assert.deepEqual([...c.keys()], ['6', '4', '3', '2']);
  const d = changeChecked(c, visible, '6', '2');
  assert.deepEqual([...d.keys()].sort(), ['2', '3', '4', '5', '6']);
  assert.deepEqual([...changeChecked(d, visible, '3').keys()].sort(), ['2', '4', '5', '6']);
});

test('range and select-all use only eligible rows of the current filter, retaining hidden choices', () => {
  const events = [send(1), send(2, { modelId: 'other' }), send(3, { type: 'tc.send.failed', status: 'LOCAL_SEND_FAILED' }),
    send(4, { type: 'system.diagnostic' }),
    send(6, { type: 'tm.verdict.alarm', status: 'ALARM', timestampUtc: send(0).timestampUtc })];
  const visible = shown(events);
  assert.deepEqual(shown([send(5, { timestampUtc: '' })]), []);
  assert.deepEqual(visible.map(e => e.seq), [1, 6]);
  const hidden = new Map([['7', send(7)]]);
  const chosen = changeChecked(hidden, visible, '6', '7');
  assert.deepEqual([...chosen.keys()], ['7', '6']);
  assert.equal(changeChecked(chosen, visible, '3'), chosen);
  const all = changeChecked(chosen, visible);
  assert.deepEqual([...all.keys()], ['7', '6', '1']);
  assert.deepEqual(changeChecked(all, visible), hidden);
});

for (const category of ['business', 'send']) test(`${category}: a folded run indicates checked children, but only expanded command rows participate in a range`, () => {
  const events = [send(1), send(2, { runId: 'R' }), send(3, { runId: 'R' })];
  const { rows, runs } = groupRunSends(eventGroups(events), category);
  assert.equal(rows.length, 2);
  assert.deepEqual(selectableRows(rows, new Set(), 'M').map(e => e.seq), [1]);
  const visible = selectableRows(rows, new Set(['R']), 'M');
  assert.deepEqual(visible.map(e => e.seq), [3, 2, 1]);
  const selection = {
    checked: changeChecked(new Map(), visible, '2'), check() {},
    visibleIds: new Set(visible.map(event => event.eventId)),
  };
  const batch = [...runs.values()][0];
  const html = (expanded: boolean) => renderToStaticMarkup(React.createElement(RunSendRows,
    { batch, selection, expanded, onSelect() {}, onHistory() {} }));
  const folded = html(false);
  assert.match(folded, /aria-expanded="false"/);
  assert.doesNotMatch(folded, /data-run-command|切换模式/);
  assert.match(folded, /已选 1 条发令/);
  assert.doesNotMatch(folded, /type="checkbox"/);
  const opened = html(true);
  assert.equal(opened.match(/data-run-command="true"/g)?.length, 2);
  assert.equal(opened.match(/<td\b/g)?.length, 24);
  assert.equal(opened.match(/type="checkbox"/g)?.length, 2);
  assert.equal(opened.match(/data-checked="true"/g)?.length, 1);
  assert.equal(opened.match(/class="vte-history"/g)?.length, 2);
});

test('the checkbox column preserves detail selection, individual history and the six resize handles', () => {
  const row = React.createElement(EventRow, { event: send(1), selected: false, checked: true, flagged: false,
    onSelect() {}, onCheck() {}, onHistory() {} });
  const html = renderToStaticMarkup(React.createElement(EventTable, {
    sendTable: false, children: React.createElement('tbody', {}, row),
    selection: React.createElement('input', { type: 'checkbox' }),
  }));
  assert.equal(html.match(/<th\b/g)?.length, 8);
  assert.equal(html.match(/<td\b/g)?.length, 8);
  assert.equal(html.match(/role="separator"/g)?.length, 6);
  assert.equal(html.match(/type="checkbox"/g)?.length, 2);
  assert.match(html, /aria-selected="false" data-checked="true"/);
  assert.match(html, /选择 切换模式/);
  assert.match(html, /查历史 · 切换模式（前后各 5 秒）/);
});
