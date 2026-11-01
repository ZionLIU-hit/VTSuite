import test from 'node:test';
import assert from 'node:assert/strict';
import { appendObservationPlotSamples, plotEngineeringValue, refKey } from '../packages/vtsuite-telemetry-ui/src/controller.js';
const observation = (telemetryId:string,value:string|number,sequence:string,time:string) => ({identity:{sourceId:'A',packetId:'P',telemetryId},hasData:true,quality:'VALID',engineeringValue:value,rawValue:String(value),updateSequence:sequence,receiveTimeNs:time,protocolVersion:'v1',streamEpoch:'e1'});
test('direct integer engineering strings plot exactly within Number safe range; larger UInt64 stays excluded',()=>{
  assert.equal(plotEngineeringValue(observation('A','42','1','1000000')),42);
  assert.equal(plotEngineeringValue(observation('A','9007199254740991','1','1000000')),Number.MAX_SAFE_INTEGER);
  assert.equal(plotEngineeringValue(observation('A','18446744073709551615','1','1000000')),undefined);
  assert.equal(plotEngineeringValue({...observation('A','42','1','1000000'),quality:'PARSE_ERROR'}),undefined);
});
test('polling does not create samples; observation timestamps merge axes and later axis updates retain previous counterparts',()=>{
  const a=observation('A','42','1','1760000000000000000'),b=observation('B',7.5,'1','1760000000000000000'),seen=new Map<string,string>();
  const first=appendObservationPlotSamples([], [a,b], seen);assert.equal(first.length,1);assert.equal(first[0].time,1760000000000);assert.deepEqual(first[0].values,{[refKey(a.identity)]:42,[refKey(b.identity)]:7.5});
  const repeated=appendObservationPlotSamples(first,[a,b],seen);assert.equal(repeated,first,'unchanged store values must not become polling-time observations');
  const next=appendObservationPlotSamples(first,[{...a,engineeringValue:'43',updateSequence:'2',receiveTimeNs:'1760000000001000000'},b],seen);assert.equal(next.length,2);assert.equal(next[1].time,1760000000001);assert.equal(next[1].values[refKey(b.identity)],7.5);assert.equal(next[1].values[refKey(a.identity)],43);
  const invalid=appendObservationPlotSamples(next,[{...a,quality:'PARSE_ERROR',updateSequence:'3',receiveTimeNs:'1760000000002000000'}],seen);assert.equal(invalid[2].values[refKey(a.identity)],undefined);assert.equal(invalid[2].values[refKey(b.identity)],7.5);
});
