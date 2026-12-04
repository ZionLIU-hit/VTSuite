import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { decodeHistoryViewport } from '../packages/vtsuite-history/src/history-viewport.js';
import { HistoryPlot, initialHistoryPlotCamera, type HistoricalPlotPoint } from '../packages/vtsuite-history/src/history-plot.js';
import type { HistoryTrajectory } from '../packages/vtsuite-history/src/history-trajectory.js';
import { defaultPlotSettings } from '../packages/vtsuite-telemetry-ui/src/plot-model.js';

const identity = (telemetryId: string, sequence: number, timeNs: string) => ({
  recordingId: 'recording-1', sessionId: 'recording-1', telemetryId,
  source: 'source-1', channel: 'main', sequence: String(sequence), logicalFrame: sequence,
  observationOrdinal: 0, timeNs, segment: '0', clockDomain: 'clock-1',
});

test('XYZ reset target preserves the template initial camera instead of hard-coded pitch', () => {
  const settings = defaultPlotSettings('xyz', []);
  settings.view3d = { azimuth: 37, elevation: 28, zoom: 1.35 };
  assert.deepEqual(initialHistoryPlotCamera(settings), {
    yaw: 37 * Math.PI / 180, pitch: 28 * Math.PI / 180, zoom: 1.35,
  });
  assert.deepEqual(initialHistoryPlotCamera(), { yaw: Math.PI / 4, pitch: 0.48, zoom: 1 });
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
  const render = (trajectoryDefinitions: HistoryTrajectory[]) => renderToStaticMarkup(createElement(HistoryPlot, {
    data:{series}, mode:'xyz', width:800, height:420, showControls:false,
    trajectories:trajectoryDefinitions, axes:ids, axisOptions,
  }));
  const markup = render([trackA,trackB]);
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
