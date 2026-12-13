import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CommandShelf } from '../packages/vtsuite-testing-ui/src/command-shelf.js';
import { readTelemetryDrop, telemetryCatalog, telemetryDragType } from '../packages/vtsuite-testing-ui/src/resource-focus.js';
import { telemetryAtom, telemetryIdentity } from '../packages/vtsuite-testing-ui/src/model.js';

const definitions = [
  { id: 'TM1', name: '工作模式', packetBindings: [{ sourceId: 'left', packetId: 'A' }, { sourceId: 'right', packetId: 'B' }] },
  { identity: { sourceId: 'right', packetId: 'A', telemetryId: 'TM1' }, name: '电流' },
  { telemetryId: 'TM2', name: '电压' },
];

test('shelf indexes all source/packet identities, including same-name and unpacketized telemetry', () => {
  const rows = telemetryCatalog(definitions);
  assert.equal(rows.length, 4);
  assert.equal(new Set(rows.map(item => item.key)).size, 4);
  assert.equal(rows.filter(item => item.search.includes('工作模式')).length, 2);
  assert.equal(rows.filter(item => item.search.includes('tm1')).length, 3);
  assert.equal(rows[2].detail, 'right · A');
  assert.equal(rows[3].id, 'TM2');
});

test('drop re-resolves the current model and exact packet and rejects stale, ambiguous and malformed data', () => {
  const key = telemetryCatalog(definitions)[1].key;
  const data = { getData: (type: string) => type === telemetryDragType
    ? JSON.stringify({ key, modelId: 'active', name: 'untrusted' }) : '' };
  const valid = readTelemetryDrop(data, definitions, 'active');
  assert.ok(valid);
  assert.equal(valid.name, '工作模式');
  assert.deepEqual(telemetryIdentity(telemetryAtom(valid)), { sourceId: 'right', packetId: 'B', telemetryId: 'TM1' });
  assert.equal(readTelemetryDrop(data, definitions, 'other'), undefined);
  assert.equal(readTelemetryDrop(data, definitions.slice(1), 'active'), undefined);
  assert.equal(readTelemetryDrop(data, definitions.concat(definitions), 'active'), undefined);
  assert.equal(readTelemetryDrop({ getData: () => '{' }, definitions, 'active'), undefined);
});

test('telemetry shelf limits mounting to 80 rows, retains a single multiselect entry and offers command tabs', () => {
  const html = renderToStaticMarkup(React.createElement(CommandShelf, {
    modelId: 'active', resources: { protocols: [], bins: [], firmware: [] }, telemetry: true, ready: true, busy: false,
    definitions: Array.from({ length: 300 }, (_, i) => ({ telemetryId: 'TM_' + i })),
    chooseLibrary() {}, insert() {}, insertTelemetry() {}, close() {}, browse() {},
  }));
  assert.match(html, /搜索遥测/);
  assert.match(html, /协议指令/);
  assert.match(html, /加载更多/);
  assert.equal(html.match(/>多选</g)?.length, 1);
  assert.equal(html.match(/draggable="true"/g)?.length, 80);
  assert.doesNotMatch(html, /TM_80/);
});

test('empty and unregistered shelves never send an insertion to an earlier condition', () => {
  const shelf = (rows: typeof definitions) => renderToStaticMarkup(React.createElement(CommandShelf, {
    modelId: 'active', resources: { protocols: [], bins: [], firmware: [] }, telemetry: true, ready: false, busy: false,
    definitions: rows, chooseLibrary() {}, insert() {}, insertTelemetry() { assert.fail(); }, close() {}, browse() {},
  }));
  assert.match(shelf([]), /请先在遥测中加载协议/);
  const html = shelf(definitions);
  assert.match(html, /disabled="">多选/);
  assert.match(html, /aria-disabled="true" draggable="true"/);
});

test('duplicate packet names preserve separate identities without exposing internal UUIDs', () => {
  const sourceId = 'bb3a645a-5424-4835-86d4-1b18256fbe50';
  const rows = telemetryCatalog([{ id: 'TM_0', packetBindings: [
    { sourceId, packetId: 'e872394d-e3c1-45be-b054-d1f97f3e0573' },
    { sourceId, packetId: '1b80f695-162d-4099-8cba-9324087df7da' },
  ] }]);
  assert.deepEqual(rows.map(row => row.detail), ['来源 1 · 分包 1', '来源 1 · 分包 2']);
});
