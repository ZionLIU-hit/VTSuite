import assert from 'node:assert/strict';
import test from 'node:test';
import type { Reference } from '../packages/vtsuite-telemetry-ui/src/controller.js';
import {
  appendPlotPageReferences, createPlotTemplate, defaultPlotSettings, exportVtmPlotTemplate, finiteExtent, importVtmPlotTemplate, linePath, panRange, plotReferenceKey,
  plotWorkspaceReferences, project3D, resizePlotPanels, resolveRange, restorePlotSettings,
  settingsFromTemplate, updatePlotPanelSettings, zoomRange, retainPlotSelectionOrder,
  type PlotPanelState, type PlotReferenceLine,
} from '../packages/vtsuite-telemetry-ui/src/plot-model.js';

const refs: Reference[] = [
  { sourceId: 'source-A', packetId: 'packet-1', telemetryId: 'x' },
  { sourceId: 'source-A', packetId: 'packet-1', telemetryId: 'y' },
  { sourceId: 'source-B', packetId: 'packet-2', telemetryId: 'z' },
];

test('adding selected telemetry to a target plot keeps panel state and deduplicates three-part identity', () => {
  const page = { id: 'plot-page', name: '常用曲线', references: [refs[0]!], layout: { kind: 'plot',
    plotLayout: { rows: 1, columns: 1 }, plotPanels: [{ id: 'panel-1', settings: defaultPlotSettings('time', [refs[0]!]) }] } };
  const added = appendPlotPageReferences(page as any, [refs[0]!, refs[1]!]);
  assert.deepEqual(added.references, refs.slice(0, 2));
  assert.deepEqual(added.layout.plotPanels[0]!.settings.references, refs.slice(0, 2));
  assert.deepEqual(added.layout.plotPanels[0]!.settings.series.map(series => series.reference), refs.slice(0, 2));
  assert.deepEqual(added.layout.plotLayout, { rows: 1, columns: 1 });
});

test('target XY and XYZ plot type keeps its variable count contract', () => {
  const xy = { id: 'xy', name: 'XY', references: refs.slice(0, 2), layout: { kind: 'plot',
    plotPanels: [{ id: 'panel-1', settings: defaultPlotSettings('xy', refs.slice(0, 2)) }] } };
  assert.throws(() => appendPlotPageReferences(xy as any, [refs[2]!]), /恰好 2 条遥测/);
});
test('manual XY selection preserves B then A despite DOM order and appends reselected items',()=>{
  const visible=['A','B','C'];let selection=retainPlotSelectionOrder([],['B'],visible);
  selection=retainPlotSelectionOrder(selection,['A','B'],visible);assert.deepEqual(selection,['B','A']);
  selection=retainPlotSelectionOrder(selection,['A'],visible);assert.deepEqual(selection,['A']);
  selection=retainPlotSelectionOrder(selection,['A','B'],visible);assert.deepEqual(selection,['A','B']);
});
test('XYZ selection and template round trip retain ordered X/Y/Z references across filtering',()=>{
  const byId=new Map(refs.map(reference=>[reference.telemetryId,reference]));let selection=retainPlotSelectionOrder([],['z'],['x','y','z']);
  selection=retainPlotSelectionOrder(selection,['y','z'],['x','y','z']);selection=retainPlotSelectionOrder(selection,['x','y','z'],['x','y','z']);assert.deepEqual(selection,['z','y','x']);
  const orderedReferences=selection.map(id=>byId.get(id)!),settings=defaultPlotSettings('xyz',orderedReferences),restored=settingsFromTemplate(createPlotTemplate('ordered XYZ',settings,'ordered'));
  assert.deepEqual(restored!.references,orderedReferences);assert.deepEqual(restored!.series.map(series=>series.reference.telemetryId),['z','y','x']);
  assert.deepEqual(retainPlotSelectionOrder(['z','y'],['x'],['x']),['z','y','x'],'searching a new variable does not silently remove earlier hidden selections');
});

test('automatic and manual axis ranges keep finite, negative, and constant data usable', () => {
  assert.deepEqual(finiteExtent([-10, -5]), [-10.2, -4.8]);
  const constant = finiteExtent([4, 4]);
  assert.ok(constant[0] < 4 && constant[1] > 4);
  assert.deepEqual(resolveRange({ automatic: false, min: 8, max: 2 }, []), [2, 8]);
  assert.deepEqual(resolveRange({ automatic: true }, [], [-1, 1]), [-1, 1]);
});

test('pan and anchored zoom change bounds while preserving their range span rules', () => {
  assert.deepEqual(panRange([0, 10], 20, 100), [-2, 8]);
  assert.deepEqual(zoomRange([0, 10], 2, 0.5), [2.5, 7.5]);
  assert.deepEqual(zoomRange([0, 10], 2, 0), [0, 5]);
  assert.deepEqual(zoomRange([0, 10], 0, 0.5), [0, 10]);
});

test('line and staircase geometry preserve missing-sample breaks', () => {
  const points = [{ x: 1, y: 2 }, { x: 3, y: 4 }, null, { x: 7, y: 8 }];
  assert.equal(linePath(points), 'M1,2L3,4M7,8');
  assert.equal(linePath(points, 'step'), 'M1,2H3V4M7,8');
});

test('XYZ projection responds to azimuth, elevation, and zoom with orthographic points', () => {
  const input = [{ x: 0, y: 0, z: 0 }, { x: 10, y: 5, z: 2 }];
  const ranges = { x: [0, 10] as [number, number], y: [0, 5] as [number, number], z: [0, 2] as [number, number] };
  const extent = { x: 10, y: 20, width: 400, height: 300 };
  const front = project3D(input, ranges, { azimuth: 0, elevation: 0, zoom: 1 }, extent);
  const rotated = project3D(input, ranges, { azimuth: 90, elevation: 30, zoom: 1 }, extent);
  const enlarged = project3D(input, ranges, { azimuth: 0, elevation: 0, zoom: 2 }, extent);
  assert.notDeepEqual(front, rotated);
  assert.notDeepEqual(front, enlarged);
  assert.deepEqual(front[0], { x: 102, y: 278 });
  assert.ok(front.every(point => point !== null && point.x >= -200 && point.x <= 620 && point.y >= -200 && point.y <= 620));
});

test('template round trip retains source identity, axis split, visibility, guide lines, and 3D view', () => {
  const settings = defaultPlotSettings('xyz', refs);
  settings.axes.x = { automatic: false, min: -5, max: 25 };
  settings.axes.y = { automatic: false, min: 0, max: 12 };
  settings.axes.z = { automatic: true };
  settings.series[0]!.color = '#123456';
  settings.series[1]!.visible = false;
  settings.series[1]!.axis = 'right';
  settings.view3d = { azimuth: 137, elevation: 43, zoom: 1.75 };
  settings.showLegend = false;
  const guide: PlotReferenceLine = { id: 'guide-1', axis: 'x', value: 1200, label: 'start' };
  settings.referenceLines = [guide];
  const template = createPlotTemplate('navigation', settings, 'template-1');
  const restored = settingsFromTemplate(template);
  assert.ok(restored);
  assert.equal(restored.type, 'xyz');
  assert.deepEqual(restored.references, refs);
  assert.equal(plotReferenceKey(restored.references[2]!), plotReferenceKey(refs[2]!));
  assert.deepEqual(restored.axes.x, settings.axes.x);
  assert.equal(restored.series[0]!.color, '#123456');
  assert.equal(restored.series[1]!.visible, false);
  assert.equal(restored.series[1]!.axis, 'right');
  assert.deepEqual(restored.view3d, settings.view3d);
  assert.equal(restored.showLegend, false);
  assert.deepEqual(restored.referenceLines, [guide]);
  assert.deepEqual(restorePlotSettings(restored, refs, 'xyz'), restored);
});

test('invalid templates are rejected instead of losing telemetry identity', () => {
  assert.equal(settingsFromTemplate({ id: 'x', name: 'bad', type: 'time', references: [{ telemetryId: 'x' }] }), undefined);
  assert.equal(settingsFromTemplate({ id: 'x', name: 'bad xyz', type: 'xyz', references: refs.slice(0, 2) }), undefined);
  assert.equal(settingsFromTemplate({ id: 'x', name: 'duplicate', type: 'time', references: [refs[0], refs[0]] }), undefined);
  assert.throws(() => createPlotTemplate('  ', defaultPlotSettings('time', [refs[0]!])));
});

test('plot workspace retains independent panel settings and subscriptions when resized', () => {
  const first: PlotPanelState = { id: 'panel-1', settings: defaultPlotSettings('time', [refs[0]!]) };
  const second: PlotPanelState = { id: 'panel-2', settings: defaultPlotSettings('xy', [refs[1]!, refs[2]!]) };
  second.settings.axes.x = { automatic: false, min: -4, max: 8 };
  second.settings.legend = { x: 12, y: 34, width: 50, height: 30 };
  const grid = resizePlotPanels([first, second], 2, 2);
  assert.equal(grid.length, 4);
  assert.deepEqual(grid[1]!.settings.axes.x, { automatic: false, min: -4, max: 8 });
  assert.deepEqual(grid[1]!.settings.legend, { x: 12, y: 34, width: 50, height: 30 });
  const changed = structuredClone(grid[0]!.settings);
  changed.axes.left = { automatic: false, min: 0, max: 10 };
  const updated = updatePlotPanelSettings(grid, 'panel-1', changed);
  assert.deepEqual(updated[0]!.settings.axes.left, { automatic: false, min: 0, max: 10 });
  assert.deepEqual(updated[1]!.settings.axes.left, { automatic: true });
  assert.deepEqual(plotWorkspaceReferences(updated), refs);
  assert.equal(resizePlotPanels(updated, 1, 1).length, 4, 'hidden panels retain their state when the layout is reduced');
});

test('VTM .vtplot import/export maps multi-panel spec to stable VTSuite references',()=>{
  const definitions=refs.map(reference=>({id:reference.telemetryId,name:reference.telemetryId,sourceId:reference.sourceId,packetBindings:[{sourceId:reference.sourceId,packetId:reference.packetId}]}));
  const panels:PlotPanelState[]=[
    {id:'panel-a',settings:defaultPlotSettings('time',[refs[0]!])},
    {id:'panel-b',settings:defaultPlotSettings('xy',[refs[1]!,refs[2]!])},
  ];
  panels[1]!.settings.series[1]!.color='#e57373';
  panels[1]!.settings.legend={x:20,y:25,width:45,height:35};
  const file=exportVtmPlotTemplate('multi',panels,{rows:1,columns:2});
  const imported=importVtmPlotTemplate(JSON.parse(JSON.stringify(file)),definitions);
  assert.equal(imported.name,'multi');
  assert.deepEqual(imported.layout,{rows:1,columns:2});
  assert.deepEqual(imported.panels.map(panel=>panel.settings.references),panels.map(panel=>panel.settings.references));
  assert.equal(imported.panels[1]!.settings.series[1]!.color,'#e57373');
  assert.deepEqual(imported.panels[1]!.settings.legend,panels[1]!.settings.legend);
});

test('VTM .vtplot import rejects ambiguous duplicate source telemetry IDs',()=>{
  const file=exportVtmPlotTemplate('fixed', [{id:'panel-1',settings:defaultPlotSettings('time',[refs[0]!])}], {rows:1,columns:1});
  const definitions=[
    {id:'x',sourceId:'source-A',packetBindings:[{sourceId:'source-A',packetId:'packet-1'}]},
    {id:'x',sourceId:'source-B',packetBindings:[{sourceId:'source-B',packetId:'packet-2'}]},
  ];
  assert.throws(()=>importVtmPlotTemplate(file,definitions),/多个来源/);
});
