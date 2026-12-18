import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Definition } from '../packages/vtsuite-telemetry-ui/src/controller.js';
import { mergePacket, renumberPacketConflicts } from '../packages/vtsuite-telemetry-ui/src/packet-exchange.js';

function row(id: string, start = 0, ...packets: string[]): Definition {
  return { id, name: id, dataType: 'UInt8', streamPosition: start, declaredLength: 1,
    ...(packets.length ? { packetBindings: packets.map(packetId => ({ packetId })) } : {}) };
}

function target(): Definition {
  return { protocolId: 'T', packetOrder: ['A','B'], edsByteOffset: 6,
    telemetryModel: { offsetBase: 'packet_start', datagramFraming: { lengthPrefix16: true },
      templates: [{ id: 'header', fields: [] }],
      packets: [{ id: 'a', name: 'A', templateId: 'header', match: [{ fieldId: 'type', value: 1 }] },
        { id: 'b', name: 'B', byte_order: 'little' }] },
    telemetry: [row('t1', 6, 'a'),row('t2', 9, 'b')] };
}

test('spreadsheet becomes one packet, inherits byte offset and keeps unrelated fields isolated', () => {
  const base = target();
  const book = { telemetry: [{ ...row('t3', 2), positions: [{ byteOffset: 2, bit: 5 }], streamBit: 5, bitWidth: 1 }] };
  const old = structuredClone([base,book]);
  const merged = mergePacket(base,book,{name:'C'});
  const packet = merged.telemetryModel.packets[2];
  assert.equal(packet.name,'C');
  assert.deepEqual(merged.telemetry.slice(0,2),base.telemetry);
  assert.deepEqual(merged.packetOrder,['A','B','C']);
  assert.deepEqual(merged.telemetry[2].packetBindings,[{packetId:packet.id}]);
  assert.equal(merged.telemetry[2].streamPosition,8);
  assert.deepEqual(merged.telemetry[2].positions,[{byteOffset:8,bit:5}]);
  merged.telemetry[0].name = 'changed';
  merged.telemetryModel.templates[0].name = 'changed';
  assert.deepEqual([base,book],old);
});

test('a single packet workbook imports its own template and expands local condition IDs without collisions', () => {
  const base = target();
  base.conditionDefinitions = { c: { telemetryId:'t1' } };
  const condition = { telemetryId:'t3' };
  const book = { edsByteOffset:6, conditionDefinitions:{ c:condition },
    telemetryIdPacketSequences:{ Old:7 }, telemetryIdPacketSuffixes:{ Old:'_T' },
    telemetryModel:{ templates:[{ id:'header',fields:[{id:'src'}] }], packets:[{
      id:'a',name:'Old',templateId:'header',conditionRef:'c',protocolSetSourceIds:['foreign'] }] },
    telemetry:[row('t3',6,'a'),{ ...row('t4',7,'a'),conditionRef:'c' }] };
  book.telemetry[0].packetBindings[0].routeId = 'route';
  const merged = mergePacket(base,book,{name:'New'});
  const packet = merged.telemetryModel.packets[2];
  assert.notEqual(packet.id,'a');
  assert.deepEqual(merged.telemetryIdPacketSequences,{ New:7 });
  assert.deepEqual(merged.telemetryIdPacketSuffixes,{ New:'_T' });
  assert.equal(packet.protocolSetSourceIds,undefined);
  assert.notEqual(packet.templateId,'header');
  assert.deepEqual(merged.telemetryModel.templates[1],{ ...book.telemetryModel.templates[0], id:packet.templateId });
  assert.deepEqual(merged.telemetryModel.templates[0],base.telemetryModel.templates[0]);
  assert.equal(merged.telemetry[2].streamPosition,6);
  assert.deepEqual(merged.telemetry[2].packetBindings,[{packetId:packet.id,routeId:'route'}]);
  assert.deepEqual(merged.telemetry[3].decodeCondition,condition);
  assert.deepEqual(packet.condition,condition);
  assert.deepEqual(merged.conditionDefinitions,base.conditionDefinitions);
});

test('append and explicit replacement preserve routes, other packets and shared definitions', () => {
  const base = target();
  base.telemetry.push({ ...row('shared',8,'a','b'), subsystem:'A' });
  const appended = mergePacket(base,{telemetry:[row('new',3)]},{packetId:'a'});
  assert.equal(appended.telemetry.length,4);
  assert.deepEqual(appended.telemetryModel,base.telemetryModel);
  assert.deepEqual(appended.telemetry[3].packetBindings,[{packetId:'a'}]);
  const replaced = mergePacket(base,{telemetry:[row('new',1)]},{packetId:'a',replace:true});
  assert.deepEqual(replaced.telemetryModel,base.telemetryModel);
  assert.deepEqual(replaced.telemetry[1],base.telemetry[1]);
  assert.deepEqual(replaced.telemetry[2].packetBindings,[{packetId:'b'}]);
  assert.equal(replaced.telemetry[2].subsystem,'B');
  assert.equal(replaced.telemetry[0].id,'new');
  const shared = mergePacket(base,{telemetry:[row('shared',2)]},{packetId:'a',replace:true});
  assert.deepEqual(shared.telemetry[1],base.telemetry[2]);
  assert.throws(()=>mergePacket(base,{telemetry:[row('shared',3)]},{packetId:'a',replace:true}),/共用/);
});

test('unbound groups stay unbound, merge errors leave originals untouched', () => {
  const base: Definition = { telemetry:[{ ...row('t0'),subsystem:'Old' }] };
  const original = structuredClone(base);
  const book = {telemetry:[row('t1')]};
  const merged = mergePacket(base,book,{name:'New'});
  assert.equal(merged.telemetry[0].packetBindings,undefined);
  assert.equal(merged.telemetryModel.packets.length,1);
  assert.throws(()=>mergePacket(base,book,{name:'Old'}),/重复/);
  assert.throws(()=>mergePacket(base,book,{packetId:'missing'}),/不存在/);
  assert.throws(()=>mergePacket(base,{telemetry:[row('t0')]},{name:'New'}),/t0/);
  assert.throws(()=>mergePacket(base,{...book,edsByteOffset:4},{name:'New'}),/偏置/);
  assert.throws(()=>mergePacket(base,{...book,telemetryModel:{packets:[{},{}]}},{name:'New'}),/多个分包/);
  assert.throws(()=>mergePacket(target(),{telemetry:[row('t2')]},{packetId:'a',replace:true}),/t2/);
  assert.deepEqual(base,original);
});

test('collision numbering reserves incoming IDs and rejects ambiguous references', () => {
  const rows = ['TM001','TM002','TM005'].map(id=>row(id));
  const base = ['TM001','TM002','TM003','TM004'].map(id=>row(id));
  const result = renumberPacketConflicts(rows,{},base);
  assert.deepEqual(result.definitions.map(d=>d.id),['TM006','TM007','TM005']);
  assert.deepEqual(rows.map(d=>d.id),['TM001','TM002','TM005']);
  assert.throws(()=>renumberPacketConflicts([rows[0],rows[0]],{},base),/重复编号/);
  assert.throws(()=>renumberPacketConflicts([row('001')],{},[row('001')]),/手动修改/);
});
