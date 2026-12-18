import assert from 'node:assert/strict';
import test from 'node:test';
import { createProtocolDraft, replaceCommand } from '../packages/vtsuite-telecommand-ui/src/protocol-draft.js';
import { presetCommands, protocolStructures, structureCategory, protocolSections } from '../packages/vtsuite-telecommand-ui/src/protocol-structures.js';

function preset(id: string, value = '0') {
  return {
    command_id: id, name: '通道' + id, category: '目录' + id,
    metadata: {
      sunwise_control: { node: 'VXWORK', function_id: 3, unit_id: 4 },
      sunwise_source: id + '.xml', sunwise_aliases: [id],
    },
    format: { include_header: false },
    parameters: [
      { name: '采样率', byte_order: 'little', input_type: 'uint16',
        metadata: { xlsx_initial_value: value, sunwise_byte_offset: 0 } },
      { name: '填充', input_mode: 'fixed', fixed_value: '00' },
    ],
  };
}

test('same structure retains every original preset, including identical defaults, in source order', () => {
  const first = preset('A'), other = preset('B'), last = preset('C', '5'), alias = preset('D');
  other.metadata.sunwise_control.node = 'VXWORKB';
  last.metadata.sunwise_control = { unit_id: 4, node: 'VXWORK', function_id: 3 };
  const commands = [first, other, last, alias], original = structuredClone(commands);
  const groups = protocolStructures(commands);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].name, '采样率');
  assert.equal(groups[0].preset, true);
  assert.deepEqual(groups[0].members, [first, last, alias]);
  assert.equal(groups[0].members[1], last);
  assert.deepEqual(presetCommands(commands), commands);
  assert.deepEqual(commands, original);
  assert.equal(protocolStructures([last, alias, first])[0].key, groups[0].key);
  assert.equal(protocolStructures(commands), groups);
  assert.equal(presetCommands(commands), presetCommands(commands));
});

test('legacy send profiles are retained per preset without splitting protocol structures', () => {
  const rows = [preset('A'), ...['standard','dynamics'].map(target_type => ({
    ...preset(target_type), target_type, send_interface_profile: { target_type, profile_id:target_type }
  }))];
  const original = structuredClone(rows);
  const groups = protocolStructures(rows);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].members, original);
});

test('plain protocols, fixed-only and uninitialized commands stay independent', () => {
  const base = preset('A');
  const rows = [
    { ...base, metadata: {} }, { ...preset('B'), metadata: {} },
    { ...preset('C'), parameters: [{ input_mode: 'fixed', default_value: 'x' }] },
    { ...preset('D'), parameters: [{ name: '新参数' }] },
  ];
  assert.deepEqual(presetCommands(rows), []);
  assert.deepEqual(protocolStructures(rows).map(g => [g.name, g.preset]), rows.map(r => [r.name, false]));
});

test('field layout, fixed bytes, control metadata and enclosing format all constrain grouping', () => {
  const base = preset('A');
  const variations = [
    { ...preset('B'), format: { include_header: true } },
    { ...preset('C'), metadata: { ...base.metadata, sunwise_payload_size: 8 } },
    { ...preset('D'), parameters: [...base.parameters].reverse() },
    { ...preset('E'), parameters: [base.parameters[0], { ...base.parameters[1], fixed_value: '01' }] },
    ...[{ byte_order: 'big' }, { name: '另一字段' }, { input_type: 'int16' }, { enum: { '1': '启用' } },
      { metadata: { xlsx_initial_value: '0', sunwise_byte_offset: 1 } }].map((change, i) => ({
        ...preset('F' + i), parameters: [{ ...base.parameters[0], ...change }, base.parameters[1]],
      })),
  ];
  assert.equal(protocolStructures([base, ...variations]).length, 1 + variations.length);
});

test('editable defaults are preserved as values and draft replacement refreshes group membership', () => {
  const a = { ...preset('A'), name: '测试参数-1', parameters: [{ name: '值', default_value: 0 }] };
  const b = { ...preset('B'), name: '测试参数-2', parameters: [{ name: '值', output_value: 10 }] };
  const original = createProtocolDraft({ resourceId: 'x', version: 'v1', commands: [a, b] });
  const groups = protocolStructures(original.commands);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].name, '测试参数');
  const changed = replaceCommand(original, 'B', { ...b, parameters: [{ name: '值', default_value: 0, unit: 's' }] });
  assert.equal(protocolStructures(changed.commands).length, 2);
  assert.equal(protocolStructures(original.commands), groups);
});

test('category view assigns one stable folder to every protocol, independent of instance count', () => {
  const first = {...preset('a'), category:'设备/甲'};
  const second = {...preset('b'), category:'设备/乙'};
  const other = {...preset('c'), category:'主控/甲'};
  assert.deepEqual(protocolStructures([first]).map(structureCategory), ['设备/甲']);
  assert.deepEqual(protocolStructures([first,second]).map(structureCategory), ['设备']);
  assert.deepEqual(protocolStructures([first,second,other]).map(structureCategory), ['共享协议']);
});

test('empty draft categories survive template projection and filtering without adding fake protocols', () => {
  const commands = [{category:'甲'}, {category:'乙'}, {category:'动力学'}];
  const categories = ['甲','乙','动力学','新建分类','新建分类/子项'];
  const groups = [{folder:'共享协议'},{folder:'动力学'}];
  const sections = protocolSections(groups,true,categories,commands,()=>true);
  assert.deepEqual(sections.map(([name,items])=>[name,items.length]),
    [['动力学',1],['新建分类',0],['新建分类/子项',0],['共享协议',1]]);
  assert.deepEqual(protocolSections(groups,false,categories,commands,()=>true),[['',groups]]);
  assert.deepEqual(protocolSections([],true,categories,commands,name=>name.includes('子项')),[['新建分类/子项',[]]]);
  assert.deepEqual(protocolSections([],true,categories,commands,()=>false),[]);
});
