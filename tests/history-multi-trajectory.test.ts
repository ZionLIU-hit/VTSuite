import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { decodeHistoryViewport } from '../packages/vtsuite-history/src/history-viewport.js';
import { createHistoryXYZProjection, formatHistoryXYZAxisNumbers, historyPlotInsets, HistoryPlot,
  historyXYZAxisNumberFormat, historyXYZBounds, initialHistoryPlotCamera, layoutHistoryXYZAxes,
  type HistoricalPlotPoint } from '../packages/vtsuite-history/src/history-plot.js';
import type { HistoryTrajectory } from '../packages/vtsuite-history/src/history-trajectory.js';
import { defaultPlotSettings } from '../packages/vtsuite-telemetry-ui/src/plot-model.js';

const identity = (telemetryId: string, sequence: number, timeNs: string) => ({
  recordingId: 'recording-1', sessionId: 'recording-1', telemetryId,
  source: 'source-1', channel: 'main', sequence: String(sequence), logicalFrame: sequence,
  observationOrdinal: 0, timeNs, segment: '0', clockDomain: 'clock-1',
});

test('XYZ preserves the VTM camera and history tick, title and legend fonts are enlarged', async () => {
  const settings = defaultPlotSettings('xyz', []);
  settings.view3d = { azimuth: 37, elevation: 28, zoom: 1.35 };
  assert.deepEqual(initialHistoryPlotCamera(settings), {
    yaw: 37 * Math.PI / 180, pitch: 28 * Math.PI / 180, zoom: 1.35,
  });
  assert.deepEqual(initialHistoryPlotCamera(), { yaw: Math.PI / 4, pitch: 28 * Math.PI / 180, zoom: 1 });
  const styles = await readFile(new URL('../packages/vtsuite-history/src/history-plot.css', import.meta.url), 'utf8');
  assert.match(styles, /\.vh-plot-svg\s*\{[^}]*font:\s*16px\s+"Microsoft YaHei UI"/);
  assert.match(styles, /\.vh-plot-legend button\s*\{[^}]*font:\s*16px\//);
  assert.match(styles, /\.vh-plot-legend small\s*\{[^}]*font-size:\s*14px;/);
  assert.match(styles, /\.vh-xyz-axis-title,\s*\.vh-xyz-axis-tick-label\s*\{\s*font-size:\s*15px;/);
});

test('history time charts reserve room for axis titles and collapse the legend in narrow panels', () => {
  const refs = Array.from({ length: 6 }, (_, i) => ({ sourceId: 'S', packetId: 'P', telemetryId: 'T' + i }));
  const settings = defaultPlotSettings('time', refs);
  settings.axes.x.label = '接收时间';
  settings.axes.left.label = '温度';
  settings.axes.right.label = '电压';
  settings.series[1]!.axis = 'right';
  const start = BigInt(new Date(2025, 11, 30, 12, 0).getTime()) * 1_000_000n;
  const render = (width: number) => renderToStaticMarkup(createElement(HistoryPlot, {
    data: { fromNs: String(start), toNs: String(start + 48n * 3_600_000_000_000n),
      series: refs.map(({ telemetryId }, index) => ({ variableId: telemetryId,
        name: '通道' + index, unit: '℃', points: [{ receiveNs: String(start), engineering: '25' }] })) },
    width, height: 360, mode: 'time', showControls: false, plotSettings: settings,
  }));
  const wide = render(1100), compact = render(490);
  assert.match(wide, /data-columns="2"/);
  assert.match(compact, /data-columns="1"/);
  const ticks = (html: string) => html.match(/class="vh-plot-tick-x"/g)?.length ?? 0;
  assert.ok(ticks(wide) > ticks(compact) && ticks(compact) >= 2);
  const tickY = Number(compact.match(/class="vh-plot-tick-x"[^>]* y="([^"]+)"/)?.[1]);
  const titleY = Number(compact.match(/ y="([^"]+)" text-anchor="middle">接收时间/)?.[1]);
  assert.ok(titleY - tickY >= 30);
  const rightX = Number(compact.match(/class="vh-plot-tick-right" x="([^"]+)"/)?.[1]);
  assert.ok(rightX < 490 - 40);
});

test('XYZ orthographic framing fits all eight corners at default and rotated cameras with Z upward', () => {
  const width = 740, height = 420;
  const cameras = [
    { yaw: Math.PI / 4, pitch: .48, zoom: 1 },
    { yaw: 2.23, pitch: 1.05, zoom: 1 },
  ];
  for (const camera of cameras) {
    const projection = createHistoryXYZProjection(width, height, camera);
    const corners = [-.5, .5].flatMap(x => [-.5, .5].flatMap(y => [-.5, .5].map(z => projection.project(x, y, z))));
    assert.equal(corners.length, 8);
    const left = Math.min(...corners.map(point => point.x)), right = Math.max(...corners.map(point => point.x));
    const top = Math.min(...corners.map(point => point.y)), bottom = Math.max(...corners.map(point => point.y));
    assert.ok(left >= projection.margin - 1e-8 && right <= width - projection.margin + 1e-8);
    assert.ok(top >= projection.margin - 1e-8 && bottom <= height - projection.margin + 1e-8);
    assert.ok(Math.abs((left + right) / 2 - width / 2) < 1e-8);
    assert.ok(Math.abs((top + bottom) / 2 - height / 2) < 1e-8);
    assert.ok(projection.project(0, 0, .5).y < projection.project(0, 0, -.5).y,
      'increasing Z must move the projected point upward');
  }
});

test('XYZ axis edges follow projected exterior selection and VTM range ticks and units', () => {
  const projection = createHistoryXYZProjection(720, 460,
    { yaw: 45 * Math.PI / 180, pitch: 28 * Math.PI / 180, zoom: 1 }, { x: 0, y: 0 },
    [[0, 10], [-1, 1], [0, 100000]]);
  const project = (x: number, y: number, z: number) => projection.project(x, y, z);
  const ranges: [[number, number], [number, number], [number, number]] = [[0, 10], [-1, 1], [0, 100000]];
  const axes = layoutHistoryXYZAxes(projection, project, ranges,
    ['X · East (m)', 'Y · North (m)', 'Z · Height (m)'], { width: 720, height: 460 },
    { measureText: text => Array.from(text).length * 7.5, lineHeight: 17 });
  const center = projection.project(...projection.center);
  for (let axis = 0; axis < 3; ++axis) {
    const makeEdge = (position: number) => {
      const start = [...projection.rear] as [number, number, number];
      if (position & 1) start[(axis + 1) % 3] = projection.front[(axis + 1) % 3]!;
      if (position & 2) start[(axis + 2) % 3] = projection.front[(axis + 2) % 3]!;
      const end = [...start] as [number, number, number]; end[axis] = projection.front[axis]!;
      return { start, end };
    };
    let selected = makeEdge(0), greatestDistance = -1;
    for (let position = 0; position < 4; ++position) {
      const edge = makeEdge(position), middle = [...edge.start] as [number, number, number];
      middle[axis] = (edge.start[axis]! + edge.end[axis]!) / 2;
      const projected = project(...middle), dx = projected.x - center.x, dy = projected.y - center.y;
      const distance = dx * dx + dy * dy;
      if (distance > greatestDistance) { greatestDistance = distance; selected = edge; }
    }
    assert.deepEqual(axes[axis]!.start, project(...selected.start));
    assert.deepEqual(axes[axis]!.end, project(...selected.end));
    assert.ok(axes[axis]!.titleLabel);
    assert.ok(axes[axis]!.ticks.some(tick => tick.label));
  }
  assert.deepEqual(axes[0]!.ticks.map(tick => tick.value), [0, 2, 4, 6, 8, 10]);
  assert.deepEqual(axes[0]!.ticks.map(tick => tick.text), ['0', '2', '4', '6', '8', '10']);
  assert.deepEqual(historyXYZAxisNumberFormat(0, 100000), { divisor: 1e4, suffix: '万' });
  assert.deepEqual(formatHistoryXYZAxisNumbers([0, 20000, 40000, 60000, 80000, 100000], 0, 100000),
    ['0', '2万', '4万', '6万', '8万', '10万']);
  const xAutoRange = historyXYZBounds(undefined, [-50, 34]);
  assert.ok(Math.abs(xAutoRange[0] - -54.2) < 1e-12 && Math.abs(xAutoRange[1] - 38.2) < 1e-12,
    'automatic nonconstant ranges use VTM five-percent padding');
  const zAutoRange = historyXYZBounds(undefined, [-23, 47]);
  assert.ok(zAutoRange[0] < -23 && zAutoRange[1] > 47, 'auto padding must preserve genuine endpoints');
  assert.deepEqual(historyXYZBounds({ automatic:false, min:-5, max:5 }, [-4, 4]), [-5, 5]);
  assert.equal(new Set(formatHistoryXYZAxisNumbers([1e9, 1e9 + 1], 1e9, 1e9 + 1)).size, 2,
    'adjacent large tick labels keep enough precision to remain distinct');

  const labelBounds = axes.flatMap(axis => [
    ...(axis.titleLabel ? [axis.titleLabel.bounds] : []),
    ...axis.ticks.flatMap(tick => tick.label ? [tick.label.bounds] : []),
  ]);
  for (let index = 0; index < labelBounds.length; ++index) for (let other = index + 1; other < labelBounds.length; ++other) {
    const left = labelBounds[index]!, right = labelBounds[other]!;
    assert.ok(left.x + left.width <= right.x || right.x + right.width <= left.x
      || left.y + left.height <= right.y || right.y + right.height <= left.y,
    'visible XYZ tick/title labels do not overlap');
  }
});

test('XYZ equal-distance axis edges at 135 degrees retain the first strict-greater selection', () => {
  const projection = createHistoryXYZProjection(720, 460,
    { yaw: 135 * Math.PI / 180, pitch: 28 * Math.PI / 180, zoom: 1 }, { x: 0, y: 0 },
    [[0, 10], [-1, 1], [0, 100]]);
  const axes = layoutHistoryXYZAxes(projection, projection.project.bind(projection),
    [[0, 10], [-1, 1], [0, 100]], ['X', 'Y', 'Z'], { width: 720, height: 460 },
    { measureText: text => Array.from(text).length * 8, lineHeight: 17 });
  const center = projection.project(...projection.center);
  for (let axis = 0; axis < 3; ++axis) {
    let selected = 0, farthest = -1;
    for (let position = 0; position < 4; ++position) {
      const start = [...projection.rear] as [number, number, number];
      if (position & 1) start[(axis + 1) % 3] = projection.front[(axis + 1) % 3]!;
      if (position & 2) start[(axis + 2) % 3] = projection.front[(axis + 2) % 3]!;
      const end = [...start] as [number, number, number]; end[axis] = projection.front[axis]!;
      const middle = [...start] as [number, number, number]; middle[axis] = (start[axis]! + end[axis]!) / 2;
      const screen = projection.project(...middle), dx = screen.x - center.x, dy = screen.y - center.y;
      const distance = dx * dx + dy * dy;
      if (distance > farthest) { farthest = distance; selected = position; }
    }
    assert.equal(axes[axis]!.edgeIndex, selected);
  }
});

test('XYZ projection reproduces all six Qt screenshot axis edges with the natural measured plotRect', () => {
  const plotRect = { left: 23.2371875, top: 23.2371875, width: 944.525625, height: 541.525625 };
  const ranges: [[number, number], [number, number], [number, number]] = [
    [-54.19999999999644, 38.19999999999983], [-4.399999999980517, 4.399999999999072], [-26.499, 50.479],
  ];
  const captures = [
    { yaw:45, elevation:28, edges:'111' }, { yaw:135, elevation:30, edges:'121' },
    { yaw:-45, elevation:-25, edges:'211' }, { yaw:0, elevation:0, edges:'000' },
    { yaw:90, elevation:80, edges:'120' }, { yaw:-135, elevation:55, edges:'211' },
  ];
  for (const capture of captures) {
    const projection = createHistoryXYZProjection(plotRect.width, plotRect.height,
      { yaw:capture.yaw * Math.PI / 180, pitch:capture.elevation * Math.PI / 180, zoom:1 },
      {x:0,y:0}, ranges, {x:plotRect.left,y:plotRect.top});
    const titles = ['X · xyz-x (m)', 'Y · xyz-y (m)', 'Z · xyz-z (m)'] as [string,string,string];
    const axes = layoutHistoryXYZAxes(projection, projection.project.bind(projection), ranges, titles,
      {width:991,height:588}, {measureText:text => Math.round(Array.from(text).length * 7.5),lineHeight:17});
    assert.equal(axes.map(axis => axis.edgeIndex).join(''), capture.edges, capture.yaw + '/' + capture.elevation);
  }
});

test('XYZ axes and ticks stay on their screen side through orbit, pan, zoom and edge-on jitter', () => {
  const ranges: [[number, number], [number, number], [number, number]] = [[0, 10], [-1, 1], [0, 100000]];
  const cell = { width: 720, height: 460 };
  const metrics = { lineHeight: 17, measureText: (text: string) => text.length * 7 };
  for (const edgeOn of [false, true]) {
    let previous: ReturnType<typeof layoutHistoryXYZAxes> | undefined;
    for (let frame = 0; frame < 180; ++frame) {
      const degrees = edgeOn ? 90 + .05 * Math.sin(frame) : 20 + frame * .25;
      const projection = createHistoryXYZProjection(cell.width, cell.height,
        { yaw: degrees * Math.PI / 180, pitch: 28 * Math.PI / 180, zoom: 1 + frame * .001 },
        { x: frame * .0003, y: -frame * .0002 }, ranges);
      const axes = layoutHistoryXYZAxes(projection, projection.project, ranges, ['X', 'Y', 'Z'], cell, metrics, previous);
      if (previous) for (let i = 0; i < axes.length; ++i) {
        const before = previous[i]!, after = axes[i]!;
        const dx = (after.start.x + after.end.x - before.start.x - before.end.x) / 2;
        const dy = (after.start.y + after.end.y - before.start.y - before.end.y) / 2;
        assert.ok(Math.hypot(dx, dy) < 3, after.id + ' axis jumped at ' + degrees);
        const tick = after.ticks[0]!.markStart, priorTick = before.ticks[0]!.markStart;
        assert.ok(Math.hypot(tick.x - priorTick.x, tick.y - priorTick.y) < 3, after.id + ' ticks jumped at ' + degrees);
      }
      previous = axes;
    }
  }
});

test('XY axis titles have separate space from tick labels and time chart insets stay unchanged', () => {
  const width = 991, height = 568;
  const insets = historyPlotInsets('xy', width, height, { leftRange: [4e15, 4.01e15] });
  const dualAxis = historyPlotInsets('xy', width, height,
    { leftRange: [4e15, 4.01e15], rightRange: [-4.01e15, -4e15], rightTitle: true });
  assert.deepEqual(historyPlotInsets('time', width), { left: 58, top: 18, right: 18, bottom: 28 });
  const vtmXyzInsets = historyPlotInsets('xyz', 991, 588);
  assert.deepEqual(vtmXyzInsets, { left: 23.2371875, top: 23.2371875, right: 23.2371875, bottom: 23.2371875 });
  assert.ok(Math.abs(991 - vtmXyzInsets.left - vtmXyzInsets.right - 944.525625) < 1e-9);
  assert.ok(Math.abs(588 - vtmXyzInsets.top - vtmXyzInsets.bottom - 541.525625) < 1e-9);
  const html = renderToStaticMarkup(createElement(HistoryPlot, {
    data: { series: [{ variableId: 'y', name: 'Y', points: [
      { receiveNs: '1', axisValues: { x: { value: '-1.7153e-8' }, y: { value: '4.00e15' } } },
      { receiveNs: '2', axisValues: { x: { value: '1.7153e-8' }, y: { value: '4.01e15' } } },
    ] }] },
    mode: 'xy', width, height, showControls: false,
    axisOptions: [{ variableId: 'x', name: 'numeric-f64 (code)' }, { variableId: 'y', name: 'numeric-u64' }],
  }));
  const yPosition = (className: string) => Number(html.match(new RegExp(`<text class="${className}"[^>]*\\by="([^"]+)"`))?.[1]);
  const xTickY = yPosition('vh-plot-tick-x'), xTitleY = yPosition('vh-plot-axis-title-x');
  assert.ok(Number.isFinite(xTickY) && Number.isFinite(xTitleY));
  assert.ok(xTitleY - xTickY >= 30, 'X title sits below the tick-label row');

  const yTickX = Number(html.match(/<text class="vh-plot-tick-y"[^>]*\bx="([^"]+)"/)?.[1]);
  const yTitleX = Number(html.match(/<text class="vh-plot-axis-title-y"[^>]*\bx="([^"]+)"/)?.[1]);
  const rightTickX = Number(html.match(/<text class="vh-plot-tick-right"[^>]*\bx="([^"]+)"/)?.[1]);
  assert.ok(Number.isFinite(yTickX) && Number.isFinite(yTitleX));
  assert.ok(yTickX - 56 > yTitleX + 8, 'left tick labels have a reserved gap from the rotated Y title');
  if (Number.isFinite(rightTickX)) assert.ok(rightTickX + 60 < width - 20, 'right tick labels have a gap from its rotated title');
  assert.ok(insets.left < 96 && insets.right === 18 && insets.bottom === 56);
  assert.ok(dualAxis.right >= 90 && dualAxis.right > insets.right,
    'a right-side title and longer secondary axis labels reserve their measured width');
});

function pairedPoint(sequence: number, axes: {
  xId: string; yId: string; zId: string;
  xRaw: number; xEngineering: number; yRaw: number; yEngineering: number; zRaw: number; zEngineering: number;
}): HistoricalPlotPoint {
  const timeNs = String(1700000000000000000n + BigInt(sequence) * 1000000n);
  return {
    receiveNs: timeNs, source: 'source-1', channel: 'main', session: 'recording-1',
    sequence: String(sequence), frame: sequence, timeSegment: '0',
    sampleIdentity: identity(axes.zId, sequence, timeNs),
    axisValues: {
      x: { value: String(axes.xEngineering), raw: String(axes.xRaw), engineering: String(axes.xEngineering),
        timeNs, sampleIdentity: identity(axes.xId, sequence, timeNs) },
      y: { value: String(axes.yEngineering), raw: String(axes.yRaw), engineering: String(axes.yEngineering),
        timeNs, sampleIdentity: identity(axes.yId, sequence, timeNs) },
      z: { value: String(axes.zEngineering), raw: String(axes.zRaw), engineering: String(axes.zEngineering),
        timeNs, sampleIdentity: identity(axes.zId, sequence, timeNs) },
    },
  };
}

test('viewport decoder keeps distinct XYZ trajectory IDs and axis identities with a shared Z anchor', async () => {
  const axisIds = ['x-a', 'y-a', 'x-b', 'y-b', 'z-shared'];
  const result = await decodeHistoryViewport({
    series: axisIds.map(variableId => ({ variableId, name: variableId, points: [] })),
    trajectories: [
      {
        id: 'path-a', xVariableId: 'x-a', yVariableId: 'y-a', zVariableId: 'z-shared',
        zName: 'Shared Z', points: [
          { ...pairedPoint(1, { xId:'x-a',yId:'y-a',zId:'z-shared',xRaw:1,xEngineering:10,yRaw:2,yEngineering:20,zRaw:3,zEngineering:30 }),
            xValue:'10',yValue:'20',zValue:'30',xSampleIdentity:identity('x-a',1,'1700000000001000000'),
            ySampleIdentity:identity('y-a',1,'1700000000001000000'),zSampleIdentity:identity('z-shared',1,'1700000000001000000') },
        ],
      },
      {
        id: 'path-b', xVariableId: 'x-b', yVariableId: 'y-b', zVariableId: 'z-shared',
        zName: 'Shared Z', points: [
          { ...pairedPoint(1, { xId:'x-b',yId:'y-b',zId:'z-shared',xRaw:4,xEngineering:40,yRaw:5,yEngineering:50,zRaw:3,zEngineering:30 }),
            xValue:'40',yValue:'50',zValue:'30',xSampleIdentity:identity('x-b',1,'1700000000001000000'),
            ySampleIdentity:identity('y-b',1,'1700000000001000000'),zSampleIdentity:identity('z-shared',1,'1700000000001000000') },
        ],
      },
    ],
  });

  const tracks = result.filter(series => series.trajectory);
  assert.equal(tracks.length, 2);
  const first = tracks.find(series => series.trajectory?.id === 'path-a')!;
  const second = tracks.find(series => series.trajectory?.id === 'path-b')!;
  assert.notEqual(first.variableId, second.variableId, 'same Z anchor must not collapse the Native trajectory series');
  assert.deepEqual(first.trajectory, { id:'path-a',xId:'x-a',yId:'y-a',zId:'z-shared',label:'Shared Z' });
  assert.deepEqual(second.trajectory, { id:'path-b',xId:'x-b',yId:'y-b',zId:'z-shared',label:'Shared Z' });
  const firstPoint = first.points[0] as HistoricalPlotPoint;
  const secondPoint = second.points[0] as HistoricalPlotPoint;
  assert.equal(firstPoint.axisValues?.x.sampleIdentity?.telemetryId, 'x-a');
  assert.equal(firstPoint.axisValues?.y.sampleIdentity?.telemetryId, 'y-a');
  assert.equal(firstPoint.axisValues?.z?.sampleIdentity?.telemetryId, 'z-shared');
  assert.equal(secondPoint.axisValues?.x.sampleIdentity?.telemetryId, 'x-b');
  assert.equal(secondPoint.axisValues?.y.sampleIdentity?.telemetryId, 'y-b');
  assert.equal(secondPoint.axisValues?.z?.sampleIdentity?.telemetryId, 'z-shared');
});

test('XYZ renderer keeps multiple trajectories independently styled and visible on shared axes', async () => {
  const ids = { xId:'x-a', yId:'y-a', zId:'z-shared' };
  const trackA = { id:'path-a', xId:'x-a', yId:'y-a', zId:'z-shared',
    xValueMode:'raw', yValueMode:'decoded', zValueMode:'raw',
    label:'Position A', color:'#aa0000', visible:true, lineWidth:3, linePattern:'dash' } satisfies HistoryTrajectory;
  const trackB = { id:'path-b', xId:'x-b', yId:'y-b', zId:'z-shared',
    xValueMode:'decoded', yValueMode:'raw', zValueMode:'decoded',
    label:'Position B', color:'#00aa00', visible:false, lineWidth:2, linePattern:'dot' } satisfies HistoryTrajectory;
  const series = [
    { variableId:'z-shared', name:'Shared Z', points:[
      pairedPoint(1,{...ids,xRaw:1,xEngineering:10,yRaw:2,yEngineering:20,zRaw:3,zEngineering:30}),
      pairedPoint(2,{...ids,xRaw:2,xEngineering:20,yRaw:3,yEngineering:30,zRaw:4,zEngineering:40}),
    ], trajectory:trackA },
    { variableId:'["z-shared","path-b"]', name:'Shared Z', points:[
      pairedPoint(1,{xId:'x-b',yId:'y-b',zId:'z-shared',xRaw:4,xEngineering:40,yRaw:5,yEngineering:50,zRaw:3,zEngineering:30}),
      pairedPoint(2,{xId:'x-b',yId:'y-b',zId:'z-shared',xRaw:5,xEngineering:50,yRaw:6,yEngineering:60,zRaw:4,zEngineering:40}),
    ], trajectory:trackB },
  ];
  const axisOptions = [
    {variableId:'x-a',name:'X A'}, {variableId:'y-a',name:'Y A'},
    {variableId:'x-b',name:'X B'}, {variableId:'y-b',name:'Y B'},
    {variableId:'z-shared',name:'Shared Z'},
  ];
  const render = (trajectoryDefinitions: HistoryTrajectory[], endpoints = { showStart: true, showEnd: true }) => renderToStaticMarkup(createElement(HistoryPlot, {
    data:{series}, mode:'xyz', width:800, height:420, showControls:false,
    trajectories:trajectoryDefinitions, axes:ids, axisOptions,
    showStart:endpoints.showStart, showEnd:endpoints.showEnd,
  }));
  const markup = render([trackA,trackB]);
  assert.match(markup, /data-xyz-plot-clip="true"/);
  assert.match(markup, /<g clip-path="url\(#vh-xyz-clip-[^)]+\)">/,
    'trajectory geometry and hit marker stay inside the VTM plot rectangle');
  assert.match(markup, /data-xyz-axis-edge="\d"/);
  assert.match(markup, /data-xyz-title="x" data-xyz-title-text="X · X A"/);
  assert.match(markup, /data-xyz-tick-value=/);
  assert.equal((markup.match(/data-xyz-frame-edge=/g) ?? []).length, 12);
  const endpointMarkers = (html: string) => [...html.matchAll(/<circle class="vh-xyz-endpoint"([^>]*)>/g)].map(match => match[1]!);
  const defaultMarkers = endpointMarkers(markup);
  assert.equal(defaultMarkers.length, 2, 'visible multi-point trajectory gets one start and one end marker');
  assert.ok(defaultMarkers.every(marker => /pointer-events="none"/.test(marker)),
    'endpoint decoration must not intercept exact sample hover');
  assert.ok(defaultMarkers.some(marker => /data-xyz-endpoint="start"/.test(marker) && /fill="#25865d"/.test(marker)));
  assert.ok(defaultMarkers.some(marker => /data-xyz-endpoint="end"/.test(marker) && /fill="#c44737"/.test(marker)));
  assert.deepEqual(endpointMarkers(render([trackA,trackB], { showStart:false, showEnd:true }))
    .map(marker => /data-xyz-endpoint="(start|end)"/.exec(marker)?.[1]), ['end']);
  assert.deepEqual(endpointMarkers(render([trackA,trackB], { showStart:true, showEnd:false }))
    .map(marker => /data-xyz-endpoint="(start|end)"/.exec(marker)?.[1]), ['start']);
  const pathMarkup = (html: string, id: string) => html.match(new RegExp('<path[^>]*data-series-id="' + id + '"[^>]*>'))?.[0] ?? '';
  const pathA = pathMarkup(markup, 'path-a'), pathB = pathMarkup(markup, 'path-b');
  assert.match(pathA, /d="M[^"]+L/);
  assert.match(pathA, /stroke="#aa0000" stroke-width="3" stroke-dasharray="8 4"/);
  assert.match(pathB, /d=""[^>]*stroke="#00aa00" stroke-width="2" stroke-dasharray="2 3"/);
  assert.match(markup, /Position A/);
  assert.match(markup, /Position B/);
  assert.match(markup, /aria-pressed="true"[^>]*>.*Position A/s);
  assert.match(markup, /aria-pressed="false"[^>]*>.*Position B/s);

  const decodedX = render([{ ...trackA, xValueMode:'decoded' }, { ...trackB, visible:true }]);
  const decodedY = render([trackA, { ...trackB, visible:true, yValueMode:'decoded' }]);
  assert.notEqual(pathMarkup(decodedX, 'path-a'), pathA,
    'the first trajectory must use its own X value mode');
  assert.notEqual(pathMarkup(decodedY, 'path-b'), pathMarkup(render([trackA, { ...trackB, visible:true }]), 'path-b'),
    'the second trajectory must use its own Y value mode');
});
