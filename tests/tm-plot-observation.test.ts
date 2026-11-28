import test from 'node:test';
import assert from 'node:assert/strict';
import { appendSampleBatches, plotEngineeringValue, refKey } from '../packages/vtsuite-telemetry-ui/src/controller.js';

const reference = (telemetryId:string) => ({sourceId:'A',packetId:'P',telemetryId});
const sample = (telemetryId:string,value:string,quality='VALID') => ({
  identity:reference(telemetryId), rawValue:value, engineeringValue:value, quality, sourceChannel:'main',
});

test('exact engineering integers remain guarded before graph coordinate conversion',()=>{
  assert.equal(plotEngineeringValue({hasData:true,quality:'VALID',engineeringValue:42}),42);
  assert.equal(plotEngineeringValue({hasData:true,quality:'VALID',engineeringValue:'9007199254740991'}),Number.MAX_SAFE_INTEGER);
  assert.equal(plotEngineeringValue({hasData:true,quality:'VALID',engineeringValue:'18446744073709551615'}),undefined);
  assert.equal(plotEngineeringValue({hasData:true,quality:'PARSE_ERROR',engineeringValue:42}),undefined);
});

test('plot samples preserve distinct batches within one millisecond and keep sparse XY updates separate',()=>{
  const batches=[
    {batchSequence:'9007199254740993',timestampNs:'1760000000000000100',sourceChannel:'main',samples:[sample('X','17'),sample('Y','91')]},
    {batchSequence:'9007199254740994',timestampNs:'1760000000000250100',sourceChannel:'dynamics',samples:[{...sample('X','18'),sourceChannel:'dynamics'}]},
    {batchSequence:'9007199254740995',timestampNs:'1760000000000500100',sourceChannel:'main',samples:[sample('Y','92')]},
  ];
  const result=appendSampleBatches([],batches);
  assert.equal(result.samples.length,3);
  assert.deepEqual(result.samples.map(item=>item.batchSequence),['9007199254740993','9007199254740994','9007199254740995']);
  assert.ok(result.samples[1].time>result.samples[0].time);
  assert.deepEqual(result.samples[1].values,{[refKey(reference('X'))]:18});
  assert.equal(result.samples[1].values[refKey(reference('Y'))],undefined,'XY is not synthesized from the prior Y value');
  assert.equal(result.samples[2].values[refKey(reference('X'))],undefined,'XY is not synthesized from the prior X value');
  assert.equal(result.samples[1].rawValues[refKey(reference('X'))],'18');
  assert.equal(result.samples[1].sourceChannels[refKey(reference('X'))],'dynamics');
});

test('overflow and invalid sample quality create visible gaps while keeping precise identity strings',()=>{
  const result=appendSampleBatches([],[
    {batchSequence:'1',timestampNs:'1760000000000000000',samples:[sample('U64','18446744073709551615')]},
    {batchSequence:'2',timestampNs:'1760000000000000123',samples:[sample('BAD','0','PARSE_ERROR')]},
  ],undefined,true);
  assert.equal(result.samples[0].gapBefore,true);
  assert.equal(result.samples[0].rawValues[refKey(reference('U64'))],'18446744073709551615');
  assert.deepEqual(result.samples[0].values,{});
  assert.equal(result.samples[1].gapBefore,false);
  assert.equal(result.samples[1].quality[refKey(reference('BAD'))],'PARSE_ERROR');
});
