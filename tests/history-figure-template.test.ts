import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { bindVariable, type AxisBinding } from '../packages/vtsuite-history/src/history-axis-bindings.js';
import { historyCurveVisibility, historyFigureFromVtmTemplate, historyFigureVtmTemplate, rebindHistoryXY } from '../packages/vtsuite-history/src/history-figures.js';
import { historyPlotInsets, HistoryPlot, type HistoricalPlotData } from '../packages/vtsuite-history/src/history-plot.js';
import { defaultPlotSettings, restorePlotSettings } from '../packages/vtsuite-telemetry-ui/src/plot-model.js';

const fixturePath = fileURLToPath(new URL('./fixtures/history-template-nondefault.vtplot', import.meta.url));
const columns = [
  { id: 'col-time', telemetryId: 'TIME', name: 'Time', unit: 's', referenceSourceId: 'SRC-A', packetId: 'PKT-A' },
  { id: 'col-alt', telemetryId: 'ALT', name: 'Altitude', unit: 'm', referenceSourceId: 'SRC-A', packetId: 'PKT-A' },
  { id: 'col-err', telemetryId: 'ERR', name: 'Error', unit: '%', referenceSourceId: 'SRC-B', packetId: 'PKT-B' },
  { id: 'col-x', telemetryId: 'X', name: 'East', unit: 'm', referenceSourceId: 'SRC-A', packetId: 'PKT-A' },
  { id: 'col-y', telemetryId: 'Y', name: 'North', unit: 'm', referenceSourceId: 'SRC-A', packetId: 'PKT-A' },
  { id: 'col-z', telemetryId: 'Z', name: 'Altitude', unit: 'm', referenceSourceId: 'SRC-A', packetId: 'PKT-A' },
];

test('history figure keeps nondefault VTM plot settings and exact pairing tolerance through export/import', async () => {
  const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
  const figure = historyFigureFromVtmTemplate(fixture, columns);
  assert.equal(figure.panels[0]!.toleranceNs, '1250000');
  assert.equal(figure.panels[1]!.toleranceNs, '2000000');
  assert.equal(figure.panels[0]!.seriesValueModes, true);
  assert.equal(figure.panels[0]!.settings!.series[1]!.valueMode, 'decoded');
  assert.equal(figure.panels[0]!.settings!.series[2]!.valueMode, 'raw');
  assert.equal(figure.panels[1]!.settings!.view3d.azimuth, 132);
  assert.deepEqual(figure.panels[0]!.settings!.referenceLines.map(line => line.id), ['xy-x-marker', 'xy-limit']);

  const exported = historyFigureVtmTemplate(figure, columns, 'raw', 'roundtrip');
  const restored = historyFigureFromVtmTemplate(JSON.parse(JSON.stringify(exported)), columns);
  assert.equal(exported.compiledSpec.panels[0]!.toleranceNs, '1250000');
  assert.equal(exported.compiledSpec.panels[1]!.toleranceNs, '2000000');
  assert.deepEqual(restored.panels.map(panel => panel.settings), figure.panels.map(panel => panel.settings));
  assert.deepEqual(restored.panels.map(panel => panel.seriesValueModes), [true, true]);
});

test('history renderer applies template axes, per-series mode, line style, visibility, legend, and guides', async () => {
  const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
  const figure = historyFigureFromVtmTemplate(fixture, columns);
  const panel = figure.panels[0]!;
  const data: HistoricalPlotData = { fromNs: '0', toNs: '100', series: [
    { variableId: 'col-alt', name: 'Altitude', points: [{ receiveNs: '1', axisValues: {
      x: { value: 4, raw: '2', engineering: '4' }, y: { value: 15, raw: '5', engineering: '15' },
    } }] },
    { variableId: 'col-err', name: 'Error', points: [{ receiveNs: '1', axisValues: {
      x: { value: 4, raw: '2', engineering: '4' }, y: { value: 60, raw: '80', engineering: '60' },
    } }] },
  ] };
  const markup = renderToStaticMarkup(React.createElement(HistoryPlot, {
    data, mode: 'xy', valueMode: 'engineering', width: 800, height: 400, showControls: false,
    axes: { xId: 'col-time', yId: 'col-alt' }, axisOptions: columns.map(column => ({ variableId: column.id,
      name: column.name, unit: column.unit, reference: { sourceId: column.referenceSourceId!,
        packetId: column.packetId!, telemetryId: column.telemetryId! } })),
    plotSettings: panel.settings!, useSeriesValueModes: panel.seriesValueModes,
    useExplicitPlotSettings: true,
  }));

  const xyPath = markup.match(/data-series-id="col-alt" d="M([\d.]+),([\d.]+)"/)?.slice(1).map(Number);
  const xyInsets = historyPlotInsets('xy', 800, 400, { leftRange: [-5, 30], rightRange: [0, 100], rightTitle: true });
  const expectedX = xyInsets.left + (2 / 12) * (800 - xyInsets.left - xyInsets.right);
  const expectedY = xyInsets.top + (1 - (15 + 5) / 35) * (400 - xyInsets.top - xyInsets.bottom);
  assert.ok(xyPath && Math.abs(xyPath[0]! - expectedX) < 1e-9 && Math.abs(xyPath[1]! - expectedY) < 1e-9,
    'template raw X and decoded Y modes should map the sample to the configured manual ranges and XY plot area');
  assert.match(markup, /data-series-id="col-alt"[^>]*stroke="#e53935" stroke-width="3\.5" stroke-dasharray="7 3 1 3"/);
  assert.match(markup, /data-series-id="col-err" d=""/,
    'the hidden template series should stay hidden in the rendered plot');
  assert.match(markup, /data-reference-line-id="xy-x-marker"/);
  assert.match(markup, /data-reference-line-id="xy-limit"/);
  assert.match(markup, /style="left:52%;right:auto;top:8%;width:39%;height:44%;max-height:44%"/);
  assert.match(markup, /Elapsed seconds/);
  assert.match(markup, /Altitude m/);
  assert.match(markup, /Error %/);

  const xyzPanel = figure.panels[1]!;
  const xyzData: HistoricalPlotData = { series: [{ variableId: 'col-z', name: 'Position', points: [{ receiveNs: '1', axisValues: {
    x: { value: 2, raw: '1', engineering: '2' }, y: { value: 4, raw: '3', engineering: '4' },
    z: { value: 6, raw: '5', engineering: '6' },
  } }] }] };
  const xyzProps = { data: xyzData, mode: 'xyz' as const, width: 800, height: 400, showControls: false,
    axes: { xId: 'col-x', yId: 'col-y', zId: 'col-z' }, axisOptions: columns.map(column => ({ variableId: column.id,
      name: column.name, unit: column.unit, reference: { sourceId: column.referenceSourceId!,
        packetId: column.packetId!, telemetryId: column.telemetryId! } })),
    plotSettings: xyzPanel.settings!, useSeriesValueModes: xyzPanel.seriesValueModes, useExplicitPlotSettings: true };
  const xyzMarkup = renderToStaticMarkup(React.createElement(HistoryPlot, xyzProps));
  const xyzPath = xyzMarkup.match(/data-series-id="col-z" d="([^"]*)"/)?.[1];
  assert.ok(xyzPath?.startsWith('M'), 'template axis value modes and manual ranges should produce a 3D trajectory');
  assert.match(xyzMarkup, /data-series-id="col-z"[^>]*stroke="#5e35b1" stroke-width="4\.25" stroke-dasharray="8 4"/);
  assert.match(xyzMarkup, /data-reference-line-id="xyz-z-plane"/);
  const crossModeSettings = structuredClone(xyzPanel.settings!);
  crossModeSettings.referenceLines.push(
    { id: 'old-time-guide', axis: 'x', value: 2, timeNs: '2000000000', label: 'Old time guide' },
    { id: 'old-relative-time', axis: 'x', value: 3, plotType: 'time', label: 'Old relative time' },
    { id: 'old-left-guide', axis: 'left', value: 4, label: 'Old Y threshold' },
  );
  const crossModeMarkup = renderToStaticMarkup(React.createElement(HistoryPlot, { ...xyzProps, plotSettings: crossModeSettings }));
  assert.match(crossModeMarkup, /data-reference-line-id="xyz-z-plane"/);
  assert.doesNotMatch(crossModeMarkup, /data-reference-line-id="old-/);
  assert.match(xyzMarkup, /East/);
  assert.match(xyzMarkup, /North/);
  assert.match(xyzMarkup, /Altitude/);
  const rotatedSettings = structuredClone(xyzPanel.settings!);
  rotatedSettings.view3d.azimuth = 30;
  const rotatedMarkup = renderToStaticMarkup(React.createElement(HistoryPlot, { ...xyzProps, plotSettings: rotatedSettings }));
  assert.notEqual(rotatedMarkup.match(/data-series-id="col-z" d="([^"]*)"/)?.[1], xyzPath,
    'the imported 3D camera should change the initial render without waiting for an effect');

  const timeSettings = defaultPlotSettings('time', [{ sourceId: 'SRC-A', packetId: 'PKT-A', telemetryId: 'TIME' }]);
  timeSettings.axes.x = { automatic: false, min: 2, max: 10, label: 'VTM elapsed seconds' };
  timeSettings.referenceLines = [{ id: 'time-marker', axis: 'x', value: 3, label: 'three seconds' }];
  const timeMarkup = renderToStaticMarkup(React.createElement(HistoryPlot, {
    data: { fromNs: '0', toNs: '6000000000', series: [{ variableId: 'col-time', name: 'Time', points: [
      { receiveNs: '3000000000', raw: '3', engineering: '3' },
    ] }] }, mode: 'time', width: 800, height: 400, showControls: false,
    axisOptions: columns.map(column => ({ variableId: column.id, name: column.name, unit: column.unit,
      reference: { sourceId: column.referenceSourceId!, packetId: column.packetId!, telemetryId: column.telemetryId! } })),
    plotSettings: timeSettings, useExplicitPlotSettings: true,
  }));
  assert.match(timeMarkup, /data-reference-line-id="time-marker"[^>]*><line x1="148\.5" y1="18" x2="148\.5"/,
    'VTM history axes and x reference lines use elapsed seconds');
  assert.match(timeMarkup, /data-reference-series-id="col-time"[^>]*><title>Time \(TIME\)\n[^<]*03\.000\n3<\/title>/);
  assert.match(timeMarkup, /VTM elapsed seconds/);
  assert.match(timeMarkup, /text-anchor="start">2<\/text>/);
  assert.match(timeMarkup, /text-anchor="end">10<\/text>/);
});

test('interactive time guides stay attached to the recorded instant after panning', () => {
  const settings = defaultPlotSettings('time', []);
  settings.referenceLines = [{ id: 'anchor', axis: 'x', value: 3, timeNs: '3000000000', label: '08:00:03.000' }];
  const render = (fromNs: string, toNs: string) => renderToStaticMarkup(React.createElement(HistoryPlot, {
    data: { fromNs, toNs, series: [] }, mode: 'time', width: 800, height: 400, showControls: false,
    plotSettings: settings,
  }));
  const original = render('0', '6000000000');
  const panned = render('1000000000', '7000000000');
  assert.match(original, /data-reference-line-id="anchor"[^>]*><line x1="420"/);
  const inset = historyPlotInsets('time', 800);
  const pannedX = Number(panned.match(/data-reference-line-id="anchor"[^>]*><line x1="([^"]+)"/)?.[1]);
  assert.ok(Math.abs(pannedX - (inset.left + (800 - inset.left - inset.right) / 3)) < 1e-6);
  assert.doesNotMatch(render('4000000000', '10000000000'), /data-reference-line-id="anchor"/);
});

test('manual guide label placement and compact readings survive settings restore and plot resize', () => {
  const refs = [{ sourceId: 'SRC-A', packetId: 'PKT', telemetryId: 'A' },
    { sourceId: 'SRC-A', packetId: 'PKT', telemetryId: 'B' }];
  const settings = defaultPlotSettings('time', refs);
  settings.referenceLines = [{ id: 'cursor', axis: 'x', value: 3, label: '', timeNs: '3000000000',
    labelPositions: { A: { x: .65, y: .62 } } }];
  const restored = restorePlotSettings(JSON.parse(JSON.stringify(settings)), refs, 'time');
  assert.deepEqual(restored.referenceLines[0]?.labelPositions, { A: { x: .65, y: .62 } });
  const render = (width: number) => renderToStaticMarkup(React.createElement(HistoryPlot, {
    data: { fromNs: '0', toNs: '6000000000', series: [
      { variableId: 'A', name: 'Voltage', unit: 'V', points: [{ receiveNs: '3000000000', engineering: '5.68789898090' }] },
      { variableId: 'B', name: 'Counter', points: [{ receiveNs: '3000000000', engineering: '1234556789' }] },
    ] }, mode: 'time', width, height: 370, showControls: false, plotSettings: restored,
  }));
  const full = render(900);
  const narrow = render(500);
  const coordinates = (html: string, seriesId: string) => html.match(
    new RegExp(`data-reference-series-id="${seriesId}"[^>]*transform="translate\\(([^ ]+) ([^)]+)\\)"`),
  )?.slice(1).map(Number);
  const a = coordinates(full, 'A'), b = coordinates(full, 'B'), resized = coordinates(narrow, 'A');
  assert.ok(a && b && resized && a[1]! > b[1]! && resized[0]! < a[0]! && resized[0]! + 212 <= 500);
  assert.match(full, /class="vh-reference-value">5\.687899 V<\/text>/);
  assert.match(full, /class="vh-reference-value">1234556789<\/text>/);
  assert.match(full, /5\.68789898090 V<\/title>/);
});

test('moving a short automatic legend to the lower right survives plot settings restoration', () => {
  const references = [{ sourceId: 'SRC-A', packetId: 'PKT-A', telemetryId: 'ALT' }];
  const settings = defaultPlotSettings('time', references);
  settings.legend = { ...settings.legend, positionMode: 'free', x: 87, y: 91 };
  const restored = restorePlotSettings(settings, references, 'time');
  assert.deepEqual(restored.legend, settings.legend);
  const markup = renderToStaticMarkup(React.createElement(HistoryPlot, {
    data: { series: [] }, mode: 'time', plotSettings: restored,
  }));
  assert.match(markup, /style="left:87%;right:auto;top:91%;width:max-content/);

  const manual = restorePlotSettings({ ...settings, legend: { ...settings.legend, sizeMode: 'manual' } }, references, 'time');
  assert.equal(manual.legend.x, 66);
  assert.equal(manual.legend.y, 58);
});

test('history time ticks include both ends of a short window crossing local midnight', () => {
  const start = BigInt(new Date(2025, 11, 31, 23, 59, 59).getTime()) * 1_000_000n;
  const markup = renderToStaticMarkup(React.createElement(HistoryPlot, {
    data: { fromNs: String(start), toNs: String(start + 2_000_000_000n), series: [
      { variableId: 'a', name: 'A', points: [{ receiveNs: String(start), engineering: '30' }] },
    ] }, mode: 'time', width: 1200, height: 400, showControls: false,
  }));
  assert.match(markup, /text-anchor="start">2025-12-31 23:59:59<\/text>/);
  assert.match(markup, /text-anchor="end">2026-01-01 00:00:00<\/text>/);
});
test('script-authored layouts retain column count outside the four toolbar presets', async () => {
  const template = JSON.parse(await readFile(fixturePath, 'utf8'));
  template.compiledSpec.layout = { rows: 1, columns: 2 };
  const figure = historyFigureFromVtmTemplate(template, columns);
  assert.equal(figure.layout, '1×2');
  assert.equal(figure.panels.length, 2);
  const saved = historyFigureVtmTemplate(figure, columns, 'decoded');
  assert.deepEqual(saved.compiledSpec.layout, { rows: 1, columns: 2 });
});

test('XY axis swaps and replacements retain independent modes, style and exact source through a template', async () => {
  const figure = historyFigureFromVtmTemplate(JSON.parse(await readFile(fixturePath, 'utf8')), columns);
  const original = figure.panels[0]!;
  const choices = [...columns, { ...columns[1]!, id: 'other-alt', referenceSourceId: 'SRC-C' }];
  const rows: AxisBinding[] = original.ids.map((id, i) => ({ id, mode: original.settings!.series[i]!.valueMode }));
  const swapped = bindVariable(rows, 0, 'col-alt', true);
  assert.deepEqual(swapped, [rows[1], rows[0], rows[2]]);
  const next = rebindHistoryXY(original, choices, bindVariable(swapped, 1, 'other-alt', true));
  assert.deepEqual(next.ids, ['col-alt', 'other-alt', 'col-err']);
  assert.equal(next.xId, 'col-alt');
  assert.equal(next.yId, 'other-alt');
  assert.equal(next.settings!.series[1]!.color, original.settings!.series[1]!.color);
  assert.equal(next.settings!.series[1]!.label, undefined);
  assert.deepEqual(next.settings!.series[2], original.settings!.series[2]);
  const exported = historyFigureVtmTemplate({ ...figure, panels: [next, figure.panels[1]!] }, choices, 'decoded');
  const restored = historyFigureFromVtmTemplate(JSON.parse(JSON.stringify(exported)), choices).panels[0]!;
  assert.deepEqual(restored.ids, next.ids);
  assert.deepEqual(restored.settings!.series.map(s => s.valueMode), ['decoded', 'raw', 'raw']);
  assert.equal(restored.toleranceNs, original.toleranceNs);
});

test('default XYZ template uses the workbench mode on all axes before any edits', () => {
  const output = historyFigureVtmTemplate({ layout: '1×1', panels: [
    { type: 'xyz', ids: ['col-x', 'col-y', 'col-z'] },
  ] }, columns, 'raw');
  const trajectory = output.compiledSpec.panels[0]!.trajectories3d[0]!;
  assert.deepEqual([trajectory.xValueMode, trajectory.yValueMode, trajectory.zValueMode], ['raw','raw','raw']);
});

test('history curve visibility keeps panel layout, selected IDs and plot styles when toggling any number of curves',()=>{
  const panel={type:'time' as const, ids:['col-alt','col-err']};
  const hidden=historyCurveVisibility(panel,columns,false);
  assert.equal(hidden.settingsOrigin,undefined);
  assert.deepEqual(hidden.ids,panel.ids);
  assert.deepEqual(hidden.settings!.series.map(s=>s.visible),[false,false]);
  const settings=hidden.settings!;
  settings.legend={...settings.legend,positionMode:'free',x:19,y:32,sizeMode:'manual',width:41,height:30};
  settings.series[0]!.color='#fe0000';
  const one=historyCurveVisibility({...panel,settings},columns,true,'col-err');
  assert.deepEqual(one.settings!.series.map(s=>s.visible),[false,true]);
  assert.deepEqual(one.settings!.legend,settings.legend);
  assert.equal(one.settings!.series[0]!.color,'#fe0000');
  const all=historyCurveVisibility({...panel,settings},columns,true,undefined,true);
  assert.equal(all.ids!.length,columns.length);
  assert.ok(all.settings!.series.every(s=>s.visible));
  assert.equal(all.settings!.series[0]!.color,'#fe0000');
  assert.ok(settings.series.every(s=>!s.visible));
});

test('bulk curve visibility leaves shared X bound and persists all XYZ trajectory visibility',()=>{
  const xy=historyCurveVisibility({type:'xy',ids:['col-x','col-y','col-z']},columns,false);
  assert.deepEqual(xy.settings!.series.map(s=>s.visible),[true,false,false]);
  const panel={type:'xyz' as const,ids:['col-x','col-y','col-z'],trajectories:['first','second'].map(id=>({
    id,xId:'col-x',yId:'col-y',zId:'col-z',visible:true,
  }))};
  const hidden=historyCurveVisibility(panel,columns,false);
  assert.deepEqual(hidden.trajectories!.map(t=>t.visible),[false,false]);
  const restored=historyCurveVisibility({...panel,...hidden},columns,true,'second');
  assert.deepEqual(restored.trajectories!.map(t=>t.visible),[false,true]);
});
