import assert from 'node:assert/strict';
import test from 'node:test';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {commandLanes, layoutCommandMarkers, visibleCommands} from '../packages/vtsuite-history/src/history-command-markers.js';
import {HistoryPlot, type HistoryPlotType} from '../packages/vtsuite-history/src/history-plot.js';
import {defaultPlotSettings} from '../packages/vtsuite-telemetry-ui/src/plot-model.js';

const origin = 1766523456789123456n;
const markers = [-1,0,1,25,50,51,99,100].map((delta,i) => ({
  timeNs:String(origin+BigInt(delta)), name:'发令'+(i+1),
}));

test('command window is precise to one nanosecond; manual axes, subplots and zoom keep original numbering', () => {
  const full = visibleCommands(markers,origin,origin+100n,[0,100e-9]);
  assert.deepEqual(full.map(c=>c.index), [2,3,4,5,6,7]);
  assert.equal(full[0].fraction,0);
  assert.equal(full[3].fraction,.5);
  assert.deepEqual(visibleCommands(markers,origin,origin+100n,[25e-9,50e-9]).map(c=>c.index),[4,5]);
  const zoomed = visibleCommands(markers,origin+50n,origin+52n,[0,2e-9]);
  assert.deepEqual(zoomed.map(c=>[c.index,c.fraction]),[[5,0],[6,.5]]);
  assert.deepEqual(visibleCommands(markers,origin,origin,[0,1]),[]);
});

test('ordinary commands near the edges reserve room for each label, and identical timestamps can stack', () => {
  const sample = (positions:number[]) => visibleCommands(positions.map(t=>({timeNs:String(t),name:'指令'})),0n,10001n,[0,10001e-9]);
  const normal = sample([0,3500,6700,10000]);
  for (const width of [948,585]) {
    const lanes = commandLanes(normal,width-76,420);
    const labels = layoutCommandMarkers(normal,lanes,width,58,width-18);
    assert.deepEqual(labels.map(l=>l.commands.length),[1,1,1,1]);
    assert.ok(labels.at(-1)!.left+labels.at(-1)!.width<=width-4);
  }
  const same = sample([5000,5000,5000]);
  const stack = layoutCommandMarkers(same,commandLanes(same,540,420),616,58,598);
  assert.deepEqual(stack.map(l=>l.lane),[0,1,2]);
  assert.equal(new Set(stack.map(l=>l.commands[0].x)).size,1);
});

test('dense spans preserve edge commands and never lose a middle command or overlap labels', () => {
  const list = Array.from({length:601},(_,i)=>({timeNs:String(Math.floor(i/6)),name:'指令 '+i}));
  const commands = visibleCommands(list,0n,101n,[0,101e-9]);
  for (const [width,height] of [[240,220],[440,320],[1120,460]]) {
    const lanes = commandLanes(commands,width-76,height);
    const labels = layoutCommandMarkers(commands,lanes,width,58,width-18);
    assert.equal(labels[0].commands[0].x,58);
    assert.equal(new Set(labels.map(label=>label.lane)).size,lanes);
    if (lanes===3) {
      assert.equal(labels[0].commands.length,1);
      assert.equal(labels.at(-1)!.commands.length,1);
    }
    assert.deepEqual(labels.flatMap(label=>label.commands.map(c=>c.index)),commands.map(c=>c.index));
    const edge = Array<number>(lanes).fill(0);
    for (const label of labels) {
      assert.ok(label.left>=edge[label.lane] && label.left+label.width<=width);
      edge[label.lane] = label.left + label.width + 5;
    }
  }
});

function render(mode:HistoryPlotType, from=0, to=10, manual=false) {
  const plotSettings = defaultPlotSettings('time',[]);
  plotSettings.referenceLines = [{id:'event', axis:'x', value:5, timeNs:'5000000000', label:'原判读事件', recordBoundary:'instant'}];
  if (manual) plotSettings.axes.x = {...plotSettings.axes.x, automatic:false, min:4, max:6};
  return renderToStaticMarkup(createElement(HistoryPlot,{
    plotSettings,mode,width:620,height:380,showControls:false,
    commandMarkers:[1,5,5,5,5,9].map((s,i)=>({timeNs:String(s*1e9),name:'指令'+i+(i===0?'长'.repeat(100):'')})),
    data:{fromNs:String(from*1e9),toNs:String(to*1e9),series:[{variableId:'A',name:'电压',
      points:[1,5,9].map(s=>({receiveNs:String(s*1e9),engineering:String(s)}))}]},
  }));
}

test('SVG includes all command names and times, limits long captions, leaves curves and normal verdict guides intact', () => {
  for (const mode of ['time','step'] as const) {
    const html = render(mode);
    assert.match(html,/<svg[^>]*>.*vh-command-band.*原判读事件.*<\/svg>/s);
    const top = Number(/data-plot-rect-top="([\d.]+)"/.exec(html)?.[1]);
    const rows = [...html.matchAll(/class="vh-command-label"[^>]*translate\([\d.]+ ([\d.]+)\)/g)].map(m=>Number(m[1]));
    const legend = /class="vh-plot-legend" style="([^"]*)"/.exec(html)?.[1] ?? '';
    const legendBottom = Number(/top:(\d+)px/.exec(legend)?.[1])+Number(/max-height:(\d+)px/.exec(legend)?.[1]);
    assert.ok(rows.length && Math.min(...rows)>legendBottom && Math.max(...rows)+18<top);
    for (let i=0;i<6;i++) assert.ok(html.includes('指令'+i));
    assert.match(html,/指令0长+…<\/text>/);
    assert.match(html,/\d\d:\d\d:\d\d\.000000000  指令4/);
    assert.equal([...html.matchAll(/data-command-count="(\d+)"/g)].reduce((n,m)=>n+Number(m[1]),0),6);
    for (const panel of [render(mode,4,6),render(mode,0,10,true)]) {
      assert.doesNotMatch(panel,/指令0|指令5/);
      assert.match(panel,/#2 .*指令1/s);
      assert.match(panel,/指令4/);
    }
  }
  for (const html of [render('time',6,7), render('xy'), render('xyz')]) assert.doesNotMatch(html,/vh-command-band/);
});
