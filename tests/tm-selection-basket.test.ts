import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TelemetryController, refKey, type Definition } from '../packages/vtsuite-telemetry-ui/src/controller.js';
import { telemetrySearch } from '../packages/vtsuite-telemetry-ui/src/telemetry-search.js';
import { SelectionBasket } from '../packages/vtsuite-telemetry-ui/src/selection-basket.js';
import type { LibraryController } from '../packages/vtsuite-library-ui/src/client.js';

const key = (packetId: string, telemetryId = 'A') => refKey({ sourceId: 's', packetId, telemetryId });
const defs = [{ id: 'A', name: '温度', sourceId: 's', packetId: 'p1', unit: '℃' },
  { id: 'A', name: '温度', sourceId: 's', packetId: 'p2' },
  { id: 'B', name: '偏差', sourceId: 's', packetId: 'p2' }];
function setup() {
  let selectedId = 'm', emit = () => {};
  const library = { getSnapshot: () => ({ selectedId }), subscribe(listener: () => void) { emit = listener; return () => {}; } };
  const c = new TelemetryController(library as unknown as LibraryController, async () => ({ status: 'OK' }));
  c.patch({ definitions: defs, protocol: { status: 'OK', resourceId: 'p', version: 'v1' } });
  const results: Definition[][] = [], cancels: (boolean | undefined)[] = [];
  const request = { ids: [] as string[], max: 2, completed(rows: Definition[]) { results.push(rows); },
    cancelled(restore?: boolean) { cancels.push(restore); } };
  return { c, results, cancels, request, switchModel(id: string) { selectedId = id; emit(); } };
}

test('report selection extends only the shared basket catalog and omits existing bindings', t => {
  const { c, request, results } = setup(); t.after(() => c.dispose());
  const excluded = [{sourceId:'仪器一', packetId:'工程包', telemetryId:'A'}];
  const archived = [{sourceId:'旧档案', packetId:'状态包', telemetryId:'B', name:'温度参考'},
    {sourceId:'仪器二', packetId:'工程包', telemetryId:'A', name:'旧温度'}];
  const live = [{ id:'A', name:'温度', variableName:'TempMain', unit:'℃', packetBindings: [
    {sourceId:'仪器一', packetId:'工程包'}, {sourceId:'仪器二', packetId:'工程包'},
  ] }];
  c.patch({definitions: live});
  c.beginSelection({...request, comparison:{archived, excluded}});
  const pick = c.getSnapshot().selectionRequest!;
  assert.equal(pick.catalog.size, 2);
  assert.deepEqual([...pick.catalog.values()].filter(telemetrySearch('温度 工程 仪器二 ℃ main')).map(d => d.name), ['温度']);
  assert.equal(pick.catalog.has(refKey(excluded[0])), false);
  assert.deepEqual([...pick.archivedKeys!], [refKey(archived[0])]);
  assert.strictEqual(c.getSnapshot().definitions, live);
  c.addSelection([refKey(archived[1])]);
  c.finishSelection(refKey(archived[0]));
  assert.deepEqual(results[0].map(d => d.name), ['温度', '温度参考']);
  c.beginSelection(request);
  assert.equal(c.getSnapshot().selectionRequest!.catalog.has(refKey(archived[0])), false);
  assert.equal(c.getSnapshot().selectionRequest!.catalog.has(refKey(excluded[0])), true);
});

test('a report can select archive-only references with no loaded protocol', t => {
  const { c, request, results } = setup(); t.after(() => c.dispose());
  c.patch({definitions:[], protocol:undefined});
  const archived = [{telemetryId:'HISTORY', packetId:'状态', sourceId:'旧仪器'}];
  c.beginSelection({...request, comparison:{archived,excluded:[]}});
  const pick = c.getSnapshot().selectionRequest!;
  assert.equal(pick.message, '');
  assert.ok(telemetrySearch('状态 history 旧仪器')([...pick.catalog.values()][0]));
  c.finishSelection(refKey(archived[0]));
  assert.deepEqual(results[0][0].identity, archived[0]);
  assert.deepEqual(c.getSnapshot().definitions, []);
  assert.equal(c.getSnapshot().protocol, undefined);
});

test('basket retains exact packet identities across search and page switches and confirms a double click once', t => {
  const { c, request, results, cancels } = setup(); t.after(() => c.dispose());
  c.beginSelection(request);
  c.addSelection([key('p1'), key('p1')]);
  c.patch({ page: 'temporary', query: '温度' });
  c.addSelection([key('p2')]);
  c.finishSelection(key('p2', 'B'));
  assert.equal(results.length, 0);
  assert.match(c.getSnapshot().selectionRequest!.message!, /最多选择 2/);
  c.finishSelection(key('p2'));
  c.finishSelection(key('p2'));
  assert.equal(results.length, 1);
  assert.deepEqual(results[0].map(row => row.identity.packetId), ['p1', 'p2']);
  assert.equal(results[0][0].unit, '℃');
  assert.deepEqual(cancels, []);
});

test('initial bindings and unambiguous legacy IDs round trip, removing and clearing never leak the table selection', t => {
  const { c, request, results } = setup(); t.after(() => c.dispose());
  c.beginSelection({ ...request, ids: ['A','B'], initial: [{ identity: { sourceId: 's', packetId: 'p1', telemetryId: 'A' } }] });
  assert.deepEqual(c.getSnapshot().selectionRequest!.keys, [key('p1'), key('p2', 'B')]);
  c.removeSelection([key('p1')]);
  assert.deepEqual(c.getSnapshot().selectionRequest!.keys, [key('p2', 'B')]);
  c.select(key('p2'), false);
  c.removeSelection();
  c.finishSelection();
  assert.equal(results.length, 0);
  c.cancelSelection();
  c.beginSelection({ ...request, ids: ['A'], allowEmpty: true });
  assert.deepEqual(c.getSnapshot().selectionRequest!.keys, []);
  assert.match(c.getSnapshot().selectionRequest!.message!, /多个绑定/);
  c.finishSelection();
  assert.deepEqual(results, [[]]);
});

test('cancel, protocol replacement, model switch and disposal cannot submit or revive an old request', t => {
  const { c, request, results, cancels, switchModel } = setup(); t.after(() => c.dispose());
  c.beginSelection(request);
  c.cancelSelection();
  c.beginSelection(request);
  c.patch({ protocol: { status: 'OK', resourceId: 'p', version: 'v2' } });
  c.beginSelection(request);
  switchModel('');
  switchModel('m');
  assert.equal(c.getSnapshot().selectionRequest, undefined);
  c.finishSelection();
  c.beginSelection(request);
  c.dispose();
  assert.deepEqual(cancels, [undefined, undefined, false, false]);
  assert.deepEqual(results, []);
});

test('floating selection basket exposes chip identity and remove, clear and completion controls', () => {
  const html = renderToStaticMarkup(createElement(SelectionBasket, { items: [{key: '1', name: '温度', id: 'TM001'}],
    limit: 3, onClear() {}, onRemove() {}, onCancel() {}, onComplete() {} }));
  assert.match(html, /正在选择遥测 · 1 项.*温度.*TM001.*移除 TM001.*移除.*清空.*取消.*完成并返回/s);
});

test('empty, single and overflowing selections keep one scrollable list before the controls', () => {
  for (const count of [0, 1, 14]) {
    const items = Array.from({ length: count }, (_, i) => ({ key: String(i), name: '温度', id: 'TM' + i }));
    const html = renderToStaticMarkup(createElement(SelectionBasket, { items, limit: 30,
      onClear() {}, onRemove() {}, onCancel() {}, onComplete() {} }));
    assert.match(html, /class="vtm-basket-list".*class="vtm-basket-controls"/s);
    assert.equal(html.includes('尚未添加遥测'), !count);
    assert.equal(html.match(/class="vtm-basket-chip"/g)?.length ?? 0, count);
  }
});

test('the same telemetry ID resolves the selected source and packet titles during browse and completion', t => {
  const { c, request, results } = setup(); t.after(() => c.dispose());
  c.patch({ protocol: { status: 'OK', resourceId: 'p', version: 'v1', setMetadata: { sources: [
    { sourceId: 's', groupName: '主机', protocol: { telemetryModel: { packets: [
      { id: 'p1', name: '快包' }, { id: 'p2', name: '慢包' },
    ] } } },
    { sourceId: 'other', groupName: '备机', protocol: { telemetryModel: { packets: [{ id: 'p1', name: '其他包' }] } } },
  ] } } });
  c.beginSelection(request);
  c.addSelection([key('p1'), key('p2')]);
  c.finishSelection();
  assert.deepEqual(results[0].map(d => [d.sourceName, d.packetName, d.identity.packetId]), [
    ['主机', '快包', 'p1'], ['主机', '慢包', 'p2'],
  ]);
});

test('history pending uses the shared basket without losing its source picker and excess items', () => {
  const html = renderToStaticMarkup(createElement(SelectionBasket, {
    title: '待加入历史查询', className: 'vh-pending', completeLabel: '确认', cancelLabel: '关闭', limit: 0,
    items: Array.from({ length: 105 }, (_, i) => ({ key: String(i), name: '温度', id: 'TM' + i, detail: '快包' })),
    message: '超过上限', onClear() {}, onRemove() {}, onCancel() {}, onComplete() {},
  }, createElement('select', { 'aria-label': '事件录制' })));
  assert.match(html,/vtm-selection-basket vh-pending.*待加入历史查询 · 105 项.*温度 · TM0 · 快包.*事件录制.*超过上限.*关闭.*<button type="button">确认/s);
  assert.equal(html.match(/class="vtm-basket-chip"/g)?.length, 105);
});
