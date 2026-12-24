import test from 'node:test';
import assert from 'node:assert/strict';
import {criterionCurves, curveCriteria, type CurvePoint} from '../packages/vtsuite-library-ui/src/criterion-curves.js';
import {methods} from '../packages/vtsuite-monitoring/src/model.js';

const calc = (method:string,telemetry_ids = ['A','B'],maximum_skew_ms?:number) =>
  ({calculation:{method,telemetry_ids,maximum_skew_ms}});
const pt = (t:number,value?:number,gap=false):CurvePoint=>({t,value,gap});
const streams = (a:CurvePoint[],b:CurvePoint[])=>new Map([['A',a],['B',b]]);
const values = (points:CurvePoint[])=>points.map(p=>p.value);

test('every supported scalar calculation matches the native operand order and finite arithmetic',()=>{
  const data = streams([pt(1,-3)],[pt(1,4)]);
  const expected:Record<string,number>={SUM:1,DIFFERENCE:-7,NORM:5,ABS:3,MAX:4,MIN:-3,SPREAD:7};
  assert.deepEqual(methods.map(([id])=>id).filter(id=>id!=='SINGLE').sort(),Object.keys(expected).sort());
  const criteria = Object.keys(expected).map(method=>calc(method,method==='ABS'?['A']:['A','B']));
  const curves = criterionCurves(criteria,data);
  assert.deepEqual(curves.map(c=>c.points[0].value),Object.values(expected));
  assert.equal(criterionCurves([calc('DIFFERENCE',['B','A'])],data)[0].points[0].value,7);
  assert.equal(new Set(curves.map(c=>c.key)).size,criteria.length);
  const large = streams([pt(1,1e308)],[pt(1,1e308)]);
  assert.ok(Number.isFinite(criterionCurves([calc('NORM')],large)[0].points[0].value));
  assert.equal(criterionCurves([calc('SUM')],large)[0].points[0].value,undefined);
});

test('merge by receive time with no lookahead, batch ties and keep the last update of one ID',()=>{
  const data = streams([pt(300,3),pt(0,1),pt(300,4)],[pt(100,10),pt(300,20),pt(350,30)]);
  const original=structuredClone(data);
  const [curve]=criterionCurves([calc('SUM')],data);
  assert.deepEqual(curve.points,[pt(100,11),pt(300,24),pt(350,34)]);
  assert.deepEqual(data,original);
  assert.deepEqual(criterionCurves([calc('SUM')],new Map())[0].points,[]);
  assert.deepEqual(values(criterionCurves([calc('SUM',['A','B'],0)],data)[0].points),[undefined,24,undefined]);
});

test('invalid data, expiry and loss of continuity break the result instead of borrowing a stale operand',()=>{
  const data = streams(
    [pt(0,1),pt(2,NaN),pt(4,2),pt(6,3,true),pt(8),pt(10,0)],
    [pt(0,1),pt(3,2),pt(5,3),pt(9,4)]);
  const [curve]=criterionCurves([calc('DIFFERENCE')],data);
  assert.deepEqual(values(curve.points),[0,undefined,undefined,0,-1,undefined,undefined,-4]);
  assert.deepEqual(curve.points.map(p=>p.gap),[false,true,true,true,false,true,true,true]);
  const age = streams([pt(0,1)],[pt(1000,1),pt(1000.25,2),pt(10000,3),pt(10001,4)]);
  assert.deepEqual(values(criterionCurves([calc('SUM')],age)[0].points),[2,undefined,undefined,undefined]);
  const wide=calc('SUM',['A','B'],20000);
  assert.deepEqual(values(criterionCurves([wide],age)[0].points),[2,3,4,undefined]);
  assert.deepEqual(values(criterionCurves([wide],age,1000)[0].points),[2,3,undefined,undefined]);
  const paused = streams([pt(0,1),pt(900,2)],[pt(0,3),pt(900,4)]);
  assert.equal(criterionCurves([wide],paused,500)[0].points[1].gap,true);
});

test('observation source, stream epoch, clock and time segment must agree before combining',()=>{
  for (const key of ['source','streamEpoch','clockDomain','timeSegment']) {
    const data = streams([{...pt(1,1),[key]:'a'},{...pt(3,2),[key]:'b'}],
      [{...pt(1,3),[key]:'a'},{...pt(2,4),[key]:'b'}]);
    const [curve]=criterionCurves([calc('SUM')],data);
    assert.deepEqual(values(curve.points),[4,undefined,6]);
    assert.equal(curve.points[2].gap,true);
  }
});

test('frozen SPREAD checks formula output units, preserves bindings and rejects non-calculation criteria',()=>{
  const a={telemetry_id:'A',fields:{unit:'mV',formula:{outputUnit:' V '},packetBindings:[{packetId:'p',sourceId:'s'}]}};
  const b={telemetry_id:'B',fields:{unit:'V'}};
  const raw={...calc('SPREAD'),criterion_id:'c1',telemetry_definition_snapshot:{dependencies:[a,b]}};
  const slim = curveCriteria([raw]);
  const data=streams([pt(1,-3)],[pt(1,4)]);
  assert.equal(slim[0].criterion_id,'c1');
  assert.deepEqual(slim[0].telemetry_definition_snapshot?.dependencies[0].fields.packetBindings,a.fields.packetBindings);
  const [curve]=criterionCurves(slim,data);
  assert.equal(curve.unit,'V');
  assert.equal(curve.points[0].value,7);
  b.fields.unit='A';
  assert.deepEqual(criterionCurves([raw],data)[0].points,[]);
  assert.deepEqual(curveCriteria([{telemetry_id:'A'},calc('ABS'),calc('MEAN'),calc('SPREAD',['A','A']),
    calc('DIFFERENCE',['A']),calc('SUM',[]),{...calc('SUM'),value_source:'RAW'}]),[]);
});


test('a transport break drops every prior operand before rejoining asynchronous or simultaneous streams',()=>{
  const data=streams([pt(0,3),pt(100,4,true),pt(101,5),pt(104,6),pt(106,7)],
    [pt(0,6),pt(102,7,true),pt(104,8,true),pt(105,9,true)]);
  const [curve]=criterionCurves([calc('SUM')],data);
  assert.deepEqual(curve.points,[
    pt(0,9),{t:100,gap:true},pt(102,12,true),pt(104,14,true),{t:105,gap:true},pt(106,16,true),
  ]);
  const reverse=criterionCurves([calc('SUM',['B','A'])],data);
  assert.deepEqual(reverse[0].points,curve.points);
});
