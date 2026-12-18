import assert from 'node:assert/strict';
import test from 'node:test';
import type { Reference } from '../packages/vtsuite-telemetry-ui/src/controller.js';
import {
  appendPlotPageReferences, createPlotTemplate, defaultPlotSettings, exportVtmPlotTemplate, findNearestPlotPoint, finiteExtent, importVtmPlotTemplate, isolatedPlotPoints, linePath, movePlotSeries, panRange, plotReferenceKey, plotSampleValue,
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

test('raw and decoded plot modes use distinct values and keep missing raw samples empty',()=>{
  const sample={time:1,values:{[plotReferenceKey(refs[0]!)]:12.5},rawValues:{[plotReferenceKey(refs[0]!) ]:'200'}};
  assert.equal(plotSampleValue(sample,refs[0]!,'decoded'),12.5);
  assert.equal(plotSampleValue(sample,refs[0]!,'raw'),200);
  assert.equal(plotSampleValue({...sample,rawValues:{}},refs[0]!,'raw'),undefined);
  assert.equal(plotSampleValue({...sample,rawValues:{[plotReferenceKey(refs[0]!) ]:'invalid'}},refs[0]!,'raw'),undefined);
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
  settings.series[0]!.lineWidth = 4.5;
  settings.series[0]!.linePattern = 'dash-dot';
  settings.series[0]!.valueMode = 'raw';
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
  assert.equal(restored.series[0]!.lineWidth,4.5);
  assert.equal(restored.series[0]!.linePattern,'dash-dot');
  assert.equal(restored.series[0]!.valueMode,'raw');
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
  panels[1]!.settings.series[1]!.lineWidth=3.25;
  panels[1]!.settings.series[1]!.linePattern='dot';
  panels[1]!.settings.series[1]!.valueMode='raw';
  panels[1]!.settings.series[1]!.label='温度曲线';
  panels[1]!.settings.axes.y.label='decoded rate';
  panels[1]!.settings.legend={x:20,y:25,width:45,height:35,sizeMode:'auto',positionMode:'free'};
  const file=exportVtmPlotTemplate('multi',panels,{rows:1,columns:2});
  const imported=importVtmPlotTemplate(JSON.parse(JSON.stringify(file)),definitions);
  assert.equal(imported.name,'multi');
  assert.deepEqual(imported.layout,{rows:1,columns:2});
  assert.deepEqual(imported.panels.map(panel=>panel.settings.references),panels.map(panel=>panel.settings.references));
  assert.equal(imported.panels[1]!.settings.series[1]!.color,'#e57373');
  assert.equal(imported.panels[1]!.settings.series[1]!.lineWidth,3.25);
  assert.equal(imported.panels[1]!.settings.series[1]!.linePattern,'dot');
  assert.equal(imported.panels[1]!.settings.series[1]!.valueMode,'raw');
  assert.equal(imported.panels[1]!.settings.series[1]!.label,'温度曲线');
  assert.equal(imported.panels[1]!.settings.axes.y.label,'decoded rate');
  assert.deepEqual(imported.panels[1]!.settings.legend,panels[1]!.settings.legend);
  const vtmFile = structuredClone(file);
  for (const panel of vtmFile.compiledSpec.panels) delete panel.vtsuiteSettings;
  assert.deepEqual(importVtmPlotTemplate(vtmFile, definitions).panels[1]!.settings.references, refs.slice(1));
  const xyzSettings=defaultPlotSettings('xyz',refs);
  xyzSettings.series[0]!.lineWidth=6.5;xyzSettings.series[0]!.linePattern='dash';
  xyzSettings.series[0]!.valueMode='raw';xyzSettings.series[2]!.valueMode='raw';
  const xyzFile=exportVtmPlotTemplate('xyz', [{id:'panel-xyz',settings:xyzSettings}],{rows:1,columns:1});
  const xyzImported=importVtmPlotTemplate(JSON.parse(JSON.stringify(xyzFile)),definitions).panels[0]!.settings;
  assert.equal(xyzImported.series[0]!.lineWidth,6.5);
  assert.equal(xyzImported.series[0]!.linePattern,'dash');
  assert.deepEqual(xyzImported.series.map(series=>series.valueMode),['raw','decoded','raw']);
});

test('VTSuite .vtplot keeps same-ID curves separate and preserves unnamed series and guides', () => {
  const second = { ...refs[1]!, telemetryId: refs[0]!.telemetryId, sourceId: 'source-B' };
  const references = [refs[0]!, second];
  const definitions = references.map(reference => ({
    id: reference.telemetryId,
    sourceId: reference.sourceId,
    packetBindings: [{ sourceId: reference.sourceId, packetId: reference.packetId }],
  }));
  const settings = defaultPlotSettings('time', references);
  settings.series[1]!.valueMode = 'raw';
  settings.referenceLines = [{ id: 'threshold', axis: 'left', value: 14, label: '采样基准' }];
  const file = exportVtmPlotTemplate('同 ID 不同来源', [{ id: 'panel-a', settings }], { rows: 1, columns: 1 });
  const restored = importVtmPlotTemplate(JSON.parse(JSON.stringify(file)), definitions);
  assert.deepEqual(restored.panels[0]!.settings, settings);
  assert.throws(() => importVtmPlotTemplate(file, definitions.slice(0, 1)), /找不到.*遥测引用/);
  delete file.compiledSpec.panels[0]!.vtsuiteSettings;
  assert.throws(() => importVtmPlotTemplate(file, definitions), /多个来源/);
});

test('new plot legends stay right anchored and VTM preset positions restore to the right edge',()=>{
  assert.equal(defaultPlotSettings('time',[refs[0]!]).legend.positionMode,'right');
  const base=exportVtmPlotTemplate('right', [{id:'panel-1',settings:defaultPlotSettings('time',[refs[0]!])}],{rows:1,columns:1});
  assert.equal(base.compiledSpec.panels[0]!.legendSpec.positionMode,'preset');
  const definitions=refs.map(reference=>({id:reference.telemetryId,name:reference.telemetryId,sourceId:reference.sourceId,packetBindings:[{sourceId:reference.sourceId,packetId:reference.packetId}]}));
  const imported=importVtmPlotTemplate(JSON.parse(JSON.stringify(base)),definitions);
  assert.equal(imported.panels[0]!.settings.legend.positionMode,'right');
});

test('older plot pages receive series defaults while keeping their manually placed legend and blank panel axes',()=>{
  const old=defaultPlotSettings('time',[refs[0]!]) as any;
  delete old.series[0].valueMode;delete old.series[0].linePattern;delete old.series[0].lineWidth;
  old.axes.left={automatic:false,min:-2,max:8};old.legend={x:8,y:64,width:70,height:28};
  const restored=restorePlotSettings(old,[refs[0]!],'time');
  assert.equal(restored.series[0]!.valueMode,'decoded');
  assert.equal(restored.series[0]!.linePattern,'solid');
  assert.equal(restored.series[0]!.lineWidth,1.8);
  assert.deepEqual(restored.axes.left,old.axes.left);
  assert.equal(restored.legend.positionMode,'free');
  const blank=restorePlotSettings({type:'xy',references:[],axes:{x:{automatic:false,min:1,max:9,label:'frame'},left:{automatic:true},right:{automatic:true},y:{automatic:true},z:{automatic:true}},series:[],legend:{x:0,y:0,width:30,height:20}},[], 'time');
  assert.equal(blank.type,'xy');
  assert.deepEqual(blank.axes.x,{automatic:false,min:1,max:9,label:'frame'});
});

test('moving a curve between compatible panels preserves settings and XY/XYZ identity rules',()=>{
  const panels:PlotPanelState[]=[
    {id:'time-a',settings:defaultPlotSettings('time',[refs[0]!,refs[1]!])},
    {id:'time-b',settings:defaultPlotSettings('step',[refs[2]!])},
    {id:'xy',settings:defaultPlotSettings('xy',[refs[0]!,refs[2]!])},
    {id:'xyz',settings:defaultPlotSettings('xyz',refs)},
  ];
  panels[0]!.settings.series[1]!.lineWidth=7;
  const moved=movePlotSeries(panels,'time-a',refs[1]!,'time-b');
  assert.deepEqual(moved[0]!.settings.references,[refs[0]!]);
  assert.deepEqual(moved[1]!.settings.references,[refs[2]!,refs[1]!]);
  assert.equal(moved[1]!.settings.series[1]!.lineWidth,7);
  assert.equal(movePlotSeries(panels,'xy',refs[0]!,'time-b'),panels,'the XY X reference remains in its panel');
  assert.equal(movePlotSeries(panels,'xyz',refs[0]!,'time-b'),panels,'XYZ axes remain a fixed triplet');
});

test('VTM .vtplot import rejects ambiguous duplicate source telemetry IDs',()=>{
  const file=exportVtmPlotTemplate('fixed', [{id:'panel-1',settings:defaultPlotSettings('time',[refs[0]!])}], {rows:1,columns:1});
  delete file.compiledSpec.panels[0]!.vtsuiteSettings;
  const definitions=[
    {id:'x',sourceId:'source-A',packetBindings:[{sourceId:'source-A',packetId:'packet-1'}]},
    {id:'x',sourceId:'source-B',packetBindings:[{sourceId:'source-B',packetId:'packet-2'}]},
  ];
  assert.throws(()=>importVtmPlotTemplate(file,definitions),/多个来源/);
});

test('realtime plot identifies isolated points and selects single narrow spikes within 16px', () => {
  const isolated = isolatedPlotPoints([
    { x: 10, y: 100 },
    null,
    { x: 20, y: 50 },
    { x: 30, y: 50 },
    null,
    { x: 40, y: 20 },
  ]);
  assert.deepEqual(isolated, [{ x: 10, y: 100 }, { x: 40, y: 20 }]);

  const denseSpike = [
    { x: 99.6, y: 200, id: 'b1' },
    { x: 99.8, y: 200, id: 'b2' },
    { x: 100.0, y: 35, id: 'spike' },
    { x: 100.2, y: 200, id: 'b3' },
  ];
  assert.equal(findNearestPlotPoint(denseSpike, 102, 37, 1, 1)?.point.id, 'spike');
  assert.equal(findNearestPlotPoint([{ x: 40, y: 20, id: 'solo' }], 50, 25, 1, 1)?.point.id, 'solo');
  assert.equal(findNearestPlotPoint([{ x: 40, y: 20, id: 'solo' }], 57, 20, 1, 1), undefined);
});
