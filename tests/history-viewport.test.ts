import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { HistoryPlot } from '../packages/vtsuite-history/src/history-plot.js';
import { deflateSync } from 'node:zlib';
import { decodeHistoryViewport } from '../packages/vtsuite-history/src/history-viewport.js';
import { nearestIsolatedIndex, type IsolatedHistoryPoints } from '../packages/vtsuite-history/src/history-isolated.js';

test('delta viewport carries exact nanoseconds, integer text, stream identity and dense activity', async () => {
  const time = 1700000000123456789n;
  const records = Buffer.alloc(2 * 68);
  const bits = (n: number) => { const b = Buffer.alloc(8); b.writeDoubleLE(n); return b.readBigUInt64LE(); };
  records.writeBigInt64LE(time, 0);
  records.writeBigInt64LE(10n, 16);
  records.writeBigInt64LE(3n, 24);
  records.writeBigUInt64LE(bits(9007199254740992), 32);
  records.writeBigUInt64LE(bits(9007199254740992), 40);
  records.writeInt32LE(2, 52); records.writeInt32LE(4, 56);
  records[60] = 1; records[61] = 1;
  const second = 68;
  records.writeBigInt64LE(1n, second);
  records.writeBigInt64LE(-1n, second + 8);
  records.writeBigInt64LE(1n, second + 16);
  records.writeBigUInt64LE(bits(9007199254740992) ^ bits(3), second + 32);
  records.writeBigUInt64LE(bits(9007199254740992) ^ bits(3), second + 40);
  records[second + 60] = 1 | 2 | 4 | 16; records[second + 61] = 1;
  records.writeUInt32LE(1, second + 64);
  const [series] = await decodeHistoryViewport({series:[{variableId:'v',name:'v',points:[],viewport:{
    recordCount:2, records:deflateSync(records).toString('base64'),
    streams:[['session','source','channel','clock']],labels:['ON'],
    exact:[[0,'9007199254740993','9007199254740993']],
    activity:[[1,'8',String(time),String(time+1n),'1','3']],
  }}]});
  const [a,b] = series!.points;
  assert.ok(a && b && 'sampleIdentity' in a && 'sampleIdentity' in b);
  assert.equal(a.receiveNs, String(time)); assert.equal(a.raw, '9007199254740993');
  assert.equal(a.engineering, '9007199254740993');
  assert.deepEqual(a.sampleIdentity, {recordingId:'session', sessionId:'session', telemetryId:'v',
    source:'source',channel:'channel',clockDomain:'clock',sequence:'10',logicalFrame:2,observationOrdinal:4,timeNs:String(time),segment:'3'});
  assert.equal(b.sampleIdentity,null);assert.equal(b.receiveNs,String(time));assert.equal(b.sequence,'11');
  assert.equal(b.raw,'3');assert.equal(b.display,'ON');assert.equal(b.breakBefore,true);
  assert.equal(b.stateTransitionCount,'8');assert.equal(b.stateActivityMaximum,'3');
  const render = (points: NonNullable<typeof series>['points']) => renderToStaticMarkup(createElement(HistoryPlot, {
    data:{fromNs:String(time),toNs:String(time+10000n),series:[{...series!,points}]},
    mode:'time',width:950,height:400,showControls:false,
  }));
  assert.equal(render(series!.points),render(series!.points.slice()),'fast path renders exactly the legacy SVG');
});

test('disconnected observations retain every plotted coordinate and exact sample identity', async () => {
  const count = 1000, start = 1700000000000000000n;
  const bytes = Buffer.alloc(68 * count);
  let previous = 0n;
  const scratch = Buffer.alloc(8);
  for (let i = 0; i < count; ++i) {
    const offset = 68 * i;
    bytes.writeBigInt64LE(i ? 10000000000n : start, offset);
    bytes.writeBigInt64LE(1n, offset + 16); bytes.writeBigInt64LE(1n, offset + 24);
    scratch.writeDoubleLE(i % 71); const current = scratch.readBigUInt64LE();
    bytes.writeBigUInt64LE(current ^ previous, offset + 32);
    bytes.writeBigUInt64LE(current ^ previous, offset + 40);
    previous = current; bytes[offset + 60] = 3; bytes[offset + 61] = 1;
  }
  const [series] = await decodeHistoryViewport({series:[{variableId:'v',name:'v',points:[],isolated:true,viewport:{
    recordCount:count, records:deflateSync(bytes).toString('base64'),
    streams:[['s','src','ch','clk']],labels:[],exact:[],activity:[],
  }}]});
  const data = (series as {isolatedSamples?:IsolatedHistoryPoints}).isolatedSamples!;
  assert.equal(data.count,count);
  assert.equal(data.engineering[501],501 % 71);
  assert.equal(nearestIsolatedIndex(data,start + 5010000000001n),501);
  assert.equal(data.pointAt(501).sampleIdentity?.sequence,'502');
  assert.equal(data.pointAt(999).receiveNs,(start + 9990000000000n).toString());
  assert.ok(series!.points.length < 10); // Axis extents are small while all 1,000 markers remain drawable.
});

test('XYZ display draws paired axis values when Native supplies only the selected value mode', async () => {
  const meta = ['X','Y','Z'].map(variableId=>({variableId,name:variableId,points:[]}));
  const pairs = [1,2,3].map(n=>({timeNs:String(100+n),xValue:String(n),yValue:String(n*2),zValue:String(n*n),
    xTimeNs:String(100+n),yTimeNs:String(100+n),zTimeNs:String(100+n),sequence:String(n),session:'s'}));
  const series = await decodeHistoryViewport({series:meta, trajectories:[{id:'orbit',yVariableId:'Y',zVariableId:'Z',points:pairs}]});
  assert.equal(series.length,3);
  assert.equal(series.find(item=>item.variableId==='Z')?.points.length,pairs.length);
  const html = renderToStaticMarkup(createElement(HistoryPlot, {data:{series},mode:'xyz',valueMode:'engineering',
    width:640,height:320,axes:{xId:'X',yId:'Y',zId:'Z'}}));
  assert.match(html, /<path[^>]* d="M[^"]+L[^"]+"/);
});

test('a superseded viewport is cancelled before inflate', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(decodeHistoryViewport({series:[{variableId:'v',name:'demo',points:[]}]}, controller.signal),
    { name: 'AbortError' });
});
