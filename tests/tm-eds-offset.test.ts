import assert from 'node:assert/strict';
import { test } from 'node:test';
import { offsetDefinitions, edsAddress } from '../packages/vtsuite-telemetry-ui/src/eds-offset.js';
import { TelemetryController } from '../packages/vtsuite-telemetry-ui/src/controller.js';
import type { LibraryController } from '../packages/vtsuite-library-ui/src/client.js';

test('EDS offset shifts physical bytes exactly once and preserves explicit bits and routed origins', () => {
  const input = [
    { id:'A', streamPosition:0, streamBit:6, bitWidth:1, declaredLength:1, enabled:false },
    { id:'B', streamPosition:1, positions:[{byteOffset:3,bit:2},{byteOffset:1,bit:6}], declaredLength:3,
      packetBindings:[{packetId:'P1'}], streamBit:6, bitWidth:2, endianness:'LittleEndian' },
    { id:'C', isDerived:true, streamPosition:-1 },
    { id:'D', isDerivedBitField:true, streamPosition:2, bitLsb:4, bitWidth:3 },
    { id:'E', streamPosition:4, positions:[{byteOffset:5,bit:-1},{byteOffset:4,bit:-1}] },
  ];
  const snapshot=structuredClone(input);
  const first=offsetDefinitions(input,0,6);
  assert.equal(edsAddress(first[0],6),'0 D6');
  assert.equal(edsAddress(first[0]),'6 D6');
  assert.equal(edsAddress(first[2]),'—');
  assert.deepEqual(first[1].positions,[{byteOffset:9,bit:2},{byteOffset:7,bit:6}]);
  assert.equal(first[3].streamPosition,8);
  assert.equal(first[4].positions[0].byteOffset,11);
  const edited=offsetDefinitions(first,6,2);
  assert.equal(edited[1].streamPosition,3);
  assert.equal(offsetDefinitions(edited,2,2),edited);
  assert.deepEqual(offsetDefinitions(edited,2,0),snapshot);
  assert.deepEqual(input,snapshot);
  assert.throws(()=>offsetDefinitions(input,0,-1),/A/);
  assert.throws(()=>offsetDefinitions(input,0,0.125),/整数/);
  assert.throws(()=>offsetDefinitions(input,0,65535),/报文/);
  assert.equal(offsetDefinitions([{id:'F',streamPosition:9}],0,-6)[0].streamPosition,3);
});

test('invalid draft offset blocks confirmation and valid corrections invalidate prior review', async () => {
  const library={getSnapshot:()=>({ selectedId:'test' }),subscribe:()=>()=>{}} as unknown as LibraryController;
  const requests: any[]=[];
  const controller=new TelemetryController(library,async (_,args)=>{
    requests.push(args);
    return {status:'OK',valid:true,errorTotal:0,warningTotal:0};
  });
  try {
    const protocol={telemetryModel:{offsetBase:'payload_start',templates:[{payload:{offsetBit:48}}]},
      telemetry:[{id:'T1',streamPosition:1,streamBit:7,declaredLength:2}]};
    controller.setImportDraft({status:'OK',draftId:'demo',warningReviewAccepted:true},protocol,'new.xlsx');
    controller.setEdsOffset('+6');
    assert.equal(controller.getSnapshot().editor?.importDraft?.warningReviewAccepted,false);
    assert.equal(controller.getSnapshot().editor?.dirty,true);
    const first: Record<string, any>=controller.importProtocol();
    assert.deepEqual(first.telemetryModel,protocol.telemetryModel);
    assert.equal(first.telemetry[0].streamPosition,7);
    assert.equal(first.edsByteOffset,6);
    controller.setEdsOffset('-2');
    assert.throws(()=>controller.importProtocol(),/T1/);
    await controller.confirmImport();
    assert.equal(requests.length,0);
    controller.setEdsOffset('-1');
    await controller.confirmImport();
    assert.equal(requests[0].protocol.telemetry[0].streamPosition,0);
    assert.equal(protocol.telemetry[0].streamPosition,1);
    controller.setImportDraft({status:'OK',draftId:'again'},first,'again.json');
    controller.setEdsOffset('6');
    assert.equal(controller.importProtocol().telemetry[0].streamPosition,7);
    controller.setEdsOffset('0');
    assert.equal(controller.importProtocol().telemetry[0].streamPosition,1);
  } finally {controller.dispose();}
});
