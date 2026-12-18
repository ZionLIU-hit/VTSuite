import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { appendSampleBatches, refKey } from '../packages/vtsuite-telemetry-ui/src/controller.js';
import { LivePlotLabels, livePlotState, livePlotCopyText } from '../packages/vtsuite-telemetry-ui/src/live-plot-labels.js';
import { formatCalloutValue } from '../packages/vtsuite-telemetry-ui/src/plot-callout.js';
import { formatReceiveTime } from '../packages/vtsuite-history/src/controller.js';
import { defaultPlotSettings, exportVtmPlotTemplate, importVtmPlotTemplate } from '../packages/vtsuite-telemetry-ui/src/plot-model.js';

const sample = { time: 50, timeNs: '1700000000123456789', batchSequence: '1', quality: {}, sourceChannels: {}, values: {}, rawValues: {} };
const target = { seriesKey: 'speed', sample };
const noop = () => {};
function render(paired?: string[], pairedIds?: string[]) {
  return renderToStaticMarkup(React.createElement(LivePlotLabels, {
    selected: target, menu: { left: 120, top: 70, target }, samples: [sample], width: 520, height: 340,
    clearSelection: noop, setMenu: noop, error: noop,
    resolve: hit => ({
      name: '着陆速度', telemetryId: 'TM001', x: 80, y: 120, color: '#0070c0',
      unit: 'm/s', timeText: formatReceiveTime(hit.sample.timeNs, 3), valueText: '0.123457',
      valueTruncated: true, fullValueText: '0.12345678', paired, pairedIds,
    }),
  }));
}

test('live selected callout uses the historical leader, heading, receive time, value and pin menu', () => {
  const html = render();
  assert.match(html, /data-sample-leader="speed"/);
  assert.match(html, /vh-callout-name[^>]+>着陆速度/);
  assert.match(html, /vh-callout-id[^>]+>TM001/);
  assert.match(html, /vh-callout-time">[^<]+\.123</);
  assert.match(html, /精确值：0.12345678/);
  assert.match(html, /vh-callout-unit">m\/s/);
  assert.match(html, /固定数据标签/);
  assert.match(html, /复制时间和值/);
  assert.equal(formatCalloutValue('18446744073709551615', 20, true).display, '18446744073709551615');
});

test('live XY and XYZ labels show independent readings without a spurious common unit', () => {
  for (const paired of [['1', '2.25'], ['1', '2.25', '3.1415926535']]) {
    const html = render(paired);
    assert.equal(html.match(/class="vh-callout-paired-row"/g)?.length, paired.length);
    assert.match(html, /<span>Y<\/span><strong title="2.25">2.25/);
    if (paired.length === 3) assert.match(html, /<span>Z<\/span><strong title="3.1415926535">3.141593/);
    assert.doesNotMatch(html, /vh-callout-unit/);
  }
});

test('custom live curve, axis and trajectory labels survive VTM template export and reopening', () => {
  const refs = ['X', 'Y', 'Z'].map(telemetryId => ({ sourceId: 'source', packetId: 'packet', telemetryId }));
  for (const type of ['time', 'step', 'xy', 'xyz'] as const) {
    const settings = defaultPlotSettings(type, refs);
    const index = type === 'xy' ? 1 : 0;
    settings.series[index]!.label = '飞行速度';
    settings.axes.x.label = '飞行时间';
    const file = exportVtmPlotTemplate('试验', [{ id: 'p', settings }], { rows: 1, columns: 1 });
    const result = importVtmPlotTemplate(file, refs).panels[0]!.settings;
    assert.equal(result.series[index]!.label, '飞行速度');
    assert.equal(result.axes.x.label, '飞行时间');
  }
});

test('live labels look up exact raw values from each batch, including zero, falling back to engineering only without raw', () => {
  const identity = { sourceId: 'source', packetId: 'packet', telemetryId: 'BZ3027' };
  const key = refKey(identity);
  const definition = { enumMapping: { 0: '未加电', 1: '已加电', 2: '待命', '9223372036854775807': '极值' } };
  const { samples } = appendSampleBatches([], [0, 1, null, undefined, 10, '9223372036854775807'].map((rawValue, i) => ({
    timestampNs: String(i + 1), samples: [{ identity, rawValue, engineeringValue: 2, quality: 'VALID' }],
  })));
  assert.deepEqual(samples.map(point => livePlotState(point, key, definition)),
    ['0（未加电）', '1（已加电）', '2（待命）', '2（待命）', undefined, '9223372036854775807（极值）']);
  assert.equal(livePlotState(samples[0]!, key, {}), undefined);
  assert.equal(samples[0]!.values[key], 2);
  assert.equal(samples[0]!.rawValues[key], '0');
});

test('live XY and XYZ labels and clipboard include each telemetry ID and its own state', () => {
  for (const length of [2, 3]) {
    const paired = ['0（未加电）', '2.25', '3（正常）'].slice(0, length);
    const pairedIds = ['BZ3027', 'BZ3037', 'BZ3047'].slice(0, length);
    const html = render(paired, pairedIds);
    const text = livePlotCopyText({ name: '飞行', timeText: '03:30', x: 1, y: 2, color: '#fc0',
      valueText: '', fullValueText: '', valueTruncated: false, paired, pairedIds });
    paired.forEach((value, index) => {
      assert.ok(html.includes('XYZ'[index] + ' · ' + pairedIds[index]));
      assert.ok(html.includes(value));
      assert.ok(text.includes('XYZ'[index] + ' ' + pairedIds[index] + ': ' + value));
    });
  }
});
