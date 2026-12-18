import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CommandBrowser, commandGroups } from '../packages/vtsuite-testing-ui/src/command-shelf.js';
import { readTelemetryDrop, telemetryCatalog, telemetryDragType } from '../packages/vtsuite-testing-ui/src/resource-focus.js';
import { telemetryAtom, telemetryIdentity } from '../packages/vtsuite-testing-ui/src/model.js';

const definitions = [
  { id: 'TM1', name: '工作模式', packetBindings: [{ sourceId: 'left', packetId: 'A' }, { sourceId: 'right', packetId: 'B' }] },
  { identity: { sourceId: 'right', packetId: 'A', telemetryId: 'TM1' }, name: '电流' },
  { telemetryId: 'TM2', name: '电压' },
];

test('telemetry catalog indexes all source/packet identities, including same-name and unpacketized telemetry', () => {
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

test('insert browser lists by command category, limits rows and keeps drag insertion without a telemetry shelf', () => {
  const rows = Array.from({ length: 300 }, (_, i) => ({ id: 'TC' + i, label: '指令_' + i, protocolResourceId: 'tc', category: '分包一' }));
  assert.deepEqual(commandGroups(rows, 'category', '  分包一   tc299 指令  ', '').found.map(x => x.row.id), ['TC299']);
  assert.equal(commandGroups(rows, 'category', 'tc299 分包二', '').total, 0);
  const html = renderToStaticMarkup(React.createElement(CommandBrowser, {
    modelId: 'active', resources: { protocols: [], bins: [], firmware: [], catalog: { rows } }, insert() {}, close() {},
  }));
  assert.match(html, /搜索指令/);
  assert.match(html, /分包一/);
  assert.match(html, /加载更多/);
  assert.equal(html.match(/draggable="true"/g)?.length, 80);
  assert.doesNotMatch(html, /指令_80|遥测/);
});

test('BIN browser separates folders with matching names and supports querying metadata', () => {
  const rows = [
    { id: 'a', label: 'TC001 开机', path: 'D:\\A\\test\\TC001.bin', category: '开关' },
    { id: 'b', label: 'TC001 开机', path: 'D:/B/test/TC001.bin', category: '开关' },
    { id: 'c', label: 'A.bin' },
  ];
  const result = commandGroups(rows, 'folder', 'tc001', 'D:/A/test');
  assert.equal(result.groups.length, 2);
  assert.deepEqual(result.found.map(item => item.row.id), ['a']);
  assert.deepEqual(commandGroups(rows, 'category', '开关', '').groups, [['开关', 2]]);
  assert.deepEqual(commandGroups(rows, 'category', '', '未分类').found.map(item => item.row.id), ['c']);
});

test('duplicate packet names preserve separate identities without exposing internal UUIDs', () => {
  const sourceId = 'bb3a645a-5424-4835-86d4-1b18256fbe50';
  const rows = telemetryCatalog([{ id: 'TM_0', packetBindings: [
    { sourceId, packetId: 'e872394d-e3c1-45be-b054-d1f97f3e0573' },
    { sourceId, packetId: '1b80f695-162d-4099-8cba-9324087df7da' },
  ] }]);
  assert.deepEqual(rows.map(row => row.detail), ['来源 1 · 分包 1', '来源 1 · 分包 2']);
});
