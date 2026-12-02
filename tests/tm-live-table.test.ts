import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultHiddenColumns, definitionClipboard, displayCell, displayColumns, fitColumnWidths, liveRowStripe, liveTelemetryClipboard, pairedDisplayEnabled, resizeAdjacentWidths } from '../packages/vtsuite-telemetry-ui/src/table.js';
import { createSearchMatcher, telemetrySearch } from '../packages/vtsuite-telemetry-ui/src/telemetry-search.js';

const definition = { id: 'TM001', name: '温度', sourceSymbol: 'Temperature', unit: '℃', enumMapping: { '0': '关闭', '1': '开启' } };

test('telemetry search requires every whitespace-separated term across identity fields in any order', () => {
  const row = { ...definition, subsystem: '整星包' };
  assert.ok(telemetrySearch('  整星　TEMP\t tm001  温度 ')(row));
  assert.ok(telemetrySearch('001 temp')(row));
  assert.ok(telemetrySearch(' \t　 ')(row));
  assert.equal(telemetrySearch('TM001 压力')(row), false);
  assert.equal(telemetrySearch('温度 未分类')(row), false);
});

test('resource search applies every token across node fields and keeps logical row stripes stable', () => {
  const matches = createSearchMatcher('  Sensor-A  temp-02 ');
  assert.equal(matches(['Sensor-A', 'TEMP-02']), true);
  assert.equal(matches(['Sensor-A', 'TEMP-01']), false);
  assert.equal(createSearchMatcher(' \t　 ')(['anything']), true);
  assert.deepEqual([0, 1, 2, 3].map(liveRowStripe), [
    'vtm-row-even', 'vtm-row-alt', 'vtm-row-even', 'vtm-row-alt',
  ]);
  assert.equal(liveRowStripe(101), 'vtm-row-alt');
});

test('live table shows exact raw values, engineering values, enum text, logical codes, bytes and invalid state', () => {
  const value = {
    hasData: true, quality: 'VALID', rawValue: '18446744073709551615',
    engineeringValue: 0.30000000000000004, displayValue: '开启 (1)',
    rawHex: 'FFFFFFFFFFFFFFFF', sourceRawHex: '0102030405060708', unit: '℃',
  };
  assert.equal(displayCell(definition, value, 'rawValue', 0), '18446744073709551615');
  assert.equal(displayCell(definition, value, 'engineeringValue', 0), '0.30000000000000004');
  assert.equal(displayCell(definition, value, 'displayValue', 0), '开启 (1)');
  assert.equal(displayCell(definition, value, 'rawHex', 0), 'FFFFFFFFFFFFFFFF');
  assert.equal(displayCell(definition, value, 'sourceRawHex', 0), '0102030405060708');
  assert.equal(displayCell(definition, value, 'quality', 0), '有效');

  const invalid = { hasData: true, quality: 'PARSE_ERROR', rawValue: null, engineeringValue: null, displayValue: '', rawHex: '', sourceRawHex: '0102' };
  assert.equal(displayCell(definition, invalid, 'rawValue', 0), '');
  assert.equal(displayCell(definition, invalid, 'engineeringValue', 0), '');
  assert.equal(displayCell(definition, invalid, 'quality', 0), '解析错误');
  assert.equal(displayCell(definition, { hasData: false, quality: 'NO_DATA' }, 'quality', 0), '无数据');
  assert.equal(displayCell(definition, { hasData: false, quality: 'NO_DATA', rawValue: null }, 'rawValue', 0), '');
  assert.equal(displayCell(definition, { hasData: true, quality: 'VALID', rawValue: null }, 'rawValue', 0), '');
  assert.deepEqual(defaultHiddenColumns.includes('rawHex'), true);
  assert.equal(displayColumns.find(column => column.key === 'rawHex')?.label, '逻辑原码');
  assert.equal(displayColumns.find(column => column.key === 'sourceRawHex')?.label, '物理字节');
});

test('live telemetry clipboard includes exact values, decode codes, bytes and quality', () => {
  const row = { ...definition, identity: { sourceId: 'A', packetId: 'P1', telemetryId: 'TM001' } };
  const content = liveTelemetryClipboard([row], ['["A","P1","TM001"]'], {
    '["A","P1","TM001"]': {
      hasData: true, quality: 'VALID', rawValue: '18446744073709551615',
      engineeringValue: 3, displayValue: '开启 (1)', rawHex: 'FFFFFFFFFFFFFFFF', sourceRawHex: '01020304',
    },
  });
  assert.match(content, /遥测 ID\t原始值\t工程值\t状态 \/ 对查\t逻辑原码\t物理字节\t有效性/);
  assert.match(content, /18446744073709551615\t3\t开启 \(1\)\tFFFFFFFFFFFFFFFF\t01020304\t有效/);
  assert.equal(definitionClipboard([{ ...row, sourceSymbol: 'temperature_internal', name: '中文温度' }], 'variable'), '中文温度',
    '遵循 VTM 既有变量复制语义，复制显示名称。');
});

test('description does not repeat enum mappings already written as values and labels', () => {
  const row = {
    ...definition,
    description: '模式：0=关闭；1=开启',
    enumMapping: { '0': '关闭', '1': '开启', '2': '未知' },
  };
  assert.equal(displayCell(row, undefined, 'dataDescription', 0),
    '模式：0=关闭；1=开启；对查值：2=未知');
});

test('adjacent live columns keep their group width and matching paired widths on resize', () => {
  const selected = displayColumns.filter(column => !defaultHiddenColumns.includes(column.key));
  const fitted = fitColumnWidths(selected, {}, 1200, true);
  const fittedTotal = Object.values(fitted).reduce((sum, width) => sum + width, 0);
  assert.equal(fittedTotal, Math.floor((1200 - 16) / 2));
  assert.ok(selected.every(column => fitted[column.key] >= (column.minimumWidth ?? 48)));
  const minimumGroupWidth = selected.reduce((sum, column) => sum + (column.minimumWidth ?? 48), 0);
  assert.equal(pairedDisplayEnabled(true, minimumGroupWidth * 2 + 15, selected), false);
  assert.equal(pairedDisplayEnabled(true, minimumGroupWidth * 2 + 16, selected), true);
  assert.equal(pairedDisplayEnabled(true, 1600, selected, true), false, 'comparison panes stay single-column at any width');
  const resized = resizeAdjacentWidths(fitted, 'id', 'name', 28, fitted.id, fitted.name);
  assert.equal(resized.id, fitted.id + 28);
  assert.equal(resized.name, fitted.name - 28);
  assert.equal(Object.values(resized).reduce((sum, width) => sum + width, 0), fittedTotal);
  const clamped = resizeAdjacentWidths(fitted, 'id', 'name', 5000, fitted.id, fitted.name);
  assert.ok(clamped.name >= 50);
  assert.equal(clamped.id + clamped.name, fitted.id + fitted.name);
  assert.equal(resizeAdjacentWidths(fitted, 'id', 'name', -5000, fitted.id, fitted.name).id, 50);
  const compact = fitColumnWidths(selected, {}, 700, false);
  assert.equal(Object.values(compact).reduce((sum, width) => sum + width, 0), 700);
});
