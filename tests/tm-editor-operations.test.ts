import test from 'node:test';
import assert from 'node:assert/strict';
import { float32PositionOrder, applyEditorOperation, explicitPositionLayout, renumberTelemetryIds, rewriteProtocolReferences, nextTelemetryId, telemetryInsertionStart } from '../packages/vtsuite-telemetry/src/editor-operations.js';
import { tableClipboard, displayColumns, cellSelectionClipboard, selectedCellMap, definitionClipboard } from '../packages/vtsuite-telemetry-ui/src/table.js';
import { definitionReferences, identity, matchesReference } from '../packages/vtsuite-telemetry-ui/src/controller.js';
const fields = () => [
  { id: 'TM001', name: '电压', streamPosition: 0, streamBit: 7, declaredLength: 1, bitWidth: 8, sourceId: 'A', packetId: 'P' },
  { id: 'TM002', name: '状态', streamPosition: 1, streamBit: 7, declaredLength: 1, bitWidth: 4, sourceId: 'A', packetId: 'P' },
  { id: 'TM003', name: '工程值', streamPosition: 1, streamBit: 3, declaredLength: 2, bitWidth: 12, sourceId: 'A', packetId: 'P', formula: { type: 'ArithmeticExpression', expression: 'TM001 + TM002', dependencies: ['TM001', 'TM002'] }, hiddenDefinition: { retain: true } },
  { id: 'TM004', name: '另一来源', streamPosition: 9, streamBit: 7, declaredLength: 1, sourceId: 'B', packetId: 'P' },
];
test('off insertion/deletion preserve existing IDs, positions and hidden definitions', () => {
  const original = fields(), inserted = applyEditorOperation(original, { kind: 'insert', index: 1, definition: { ...original[1], id: 'TM_NEW', name: '新遥测' } }, false);
  assert.deepEqual(inserted.definitions.filter(d => d.id !== 'TM_NEW'), original);
  const deleted = applyEditorOperation(original, { kind: 'delete', index: 0 }, false);
  assert.deepEqual(deleted.definitions.map(d => [d.id, d.streamPosition, d.streamBit]), original.slice(1).map(d => [d.id, d.streamPosition, d.streamBit]));
  assert.equal(deleted.issues.length, 1); assert.match(deleted.definitions[1].formula.expression, /__deleted__TM001/);
  assert.deepEqual(original, fields());
});
test('on insertion reflows bits and IDs together and keeps formulas on original identities', () => {
  const original = fields(), result = applyEditorOperation(original, { kind: 'insert', index: 1, definition: { ...original[1], bitWidth: 4 } }, true);
  assert.deepEqual(result.definitions.map(d => d.id), ['TM001', 'TM002', 'TM003', 'TM004', 'TM004']);
  assert.deepEqual(result.definitions.map(d => [d.streamPosition, d.streamBit]), [[0, 7], [1, 7], [1, 3], [2, 7], [9, 7]]);
  assert.equal(result.definitions[3].formula.expression, 'TM001 + TM003');
  assert.deepEqual(result.definitions[3].hiddenDefinition, { retain: true });
  assert.equal(result.issues.length, 0);
});
test('on deletion reflows later fields and deleted dependency cannot bind to reused ID', () => {
  const result = applyEditorOperation(fields(), { kind: 'delete', index: 1 }, true);
  assert.equal(result.definitions[1].id, 'TM002');
  assert.deepEqual([result.definitions[1].streamPosition, result.definitions[1].streamBit], [1, 7]);
  assert.equal(result.definitions[1].formula.expression, 'TM001 + __deleted__TM002');
  assert.equal(result.issues[0].telemetryId, 'TM002');
});
test('manual ID renumber follows packet and table order and rewrites unambiguous references', () => {
  const input = [
    { id: 'OLD-A', name: 'A first', subsystem: '包 A', sourceId: 'S', packetBindings: [{ packetId: 'PA' }] },
    { id: 'OLD-A2', name: 'A second', subsystem: '包 A', sourceId: 'S', packetBindings: [{ packetId: 'PA' }],
      conversion: { formula: { type: 'ArithmeticExpression', expression: 'OLD-A + raw', dependencies: ['OLD-A', 'raw'] } } },
    { id: 'OLD-B', name: 'B first', subsystem: '包 B', sourceId: 'S', packetBindings: [{ packetId: 'PB' }],
      decodeCondition: { kind: 'criterion', telemetryId: 'OLD-A2', operator: '>', value: '0' } },
  ];
  const metadata = {
    telemetryIdFixedPrefix: 'TM', telemetryIdIncludesPacketNumber: true,
    telemetryIdNumberWidth: 3, telemetryIdNumberStart: 4, telemetryIdNumberEnd: 9,
    telemetryIdPacketSequences: { '包 A': 7, '包 B': 7 },
    telemetryIdPacketSuffixes: { '包 A': '_A', '包 B': '_B' },
    conditionDefinitions: { '按 A2': { kind: 'criterion', telemetryId: 'OLD-A2', operator: '=', value: '1' } },
  };
  const result = renumberTelemetryIds(input, metadata);
  assert.deepEqual(result.definitions.map(row => row.id), ['TM7004_A', 'TM7005_A', 'TM7004_B']);
  assert.deepEqual(result.definitions[1].conversion.formula.dependencies, ['TM7004_A', 'raw']);
  assert.match(result.definitions[1].conversion.formula.expression, /TM7004_A/);
  assert.equal(result.definitions[2].decodeCondition.telemetryId, 'TM7005_A');
  assert.equal(result.metadata.conditionDefinitions['按 A2'].telemetryId, 'TM7005_A');
  assert.deepEqual(input.map(row => row.id), ['OLD-A', 'OLD-A2', 'OLD-B']);
});
test('width changes respect single toggle and do not renumber IDs', () => {
  const input = fields(), replacement = { ...input[1], bitWidth: 8 };
  const off = applyEditorOperation(input, { kind: 'replace', index: 1, definition: replacement }, false);
  assert.equal(off.definitions[2].streamPosition, 1); assert.equal(off.definitions[2].streamBit, 3);
  const on = applyEditorOperation(input, { kind: 'replace', index: 1, definition: replacement }, true);
  assert.equal(on.definitions[2].streamPosition, 2); assert.equal(on.definitions[2].streamBit, 7);
  assert.deepEqual(on.definitions.map(d => d.id), input.map(d => d.id));
  assert.deepEqual(JSON.parse(JSON.stringify(on.definitions)), on.definitions);
});
test('source, packet and route constrain reflow; explicit positions move with field', () => {
  const input = fields(); input[2] = { ...input[2], positions: [{ byteOffset: 1, bit: 3 }, { byteOffset: 1, bit: 2 }] } as any;
  const result = applyEditorOperation(input, { kind: 'replace', index: 1, definition: { ...input[1], bitWidth: 8 } }, true);
  assert.deepEqual(result.definitions[2].positions, [{ byteOffset: 2, bit: 7 }, { byteOffset: 2, bit: 6 }]);
  assert.deepEqual(result.definitions[3], input[3]);
});
test('corrected precise positions keep wire order and replace a malformed imported layout', () => {
  const positions = [{ byteOffset: 3, bit: 0 }, { byteOffset: 1, bit: 2 }, { byteOffset: 2, bit: 5 }];
  const layout = explicitPositionLayout(positions);
  assert.deepEqual(layout, { streamPosition: 1, streamBit: 2, declaredLength: 3, bitWidth: 3 });
  assert.equal(explicitPositionLayout([{ byteOffset: 1, bit: -1 }, { byteOffset: 1, bit: 5 }]), undefined);
  const original = { id: 'SPARSE', name: '离散位', dataType: 'UInt8', streamPosition: 1,
    streamBit: 2, declaredLength: 3, bitWidth: 3, positions: [{ byteOffset: 1, bit: 12 }] };
  const result = applyEditorOperation([original], { kind: 'replace', index: 0,
    definition: { ...original, ...layout, positions } }, false);
  assert.deepEqual(result.definitions[0].positions, positions);
});

test('precise sparse positions move as a unit and reject width or span edits', () => {
  const precise = {
    id: 'SPARSE', name: '稀疏取位', sourceId: 'A', packetId: 'P',
    dataType: 'UInt8', streamPosition: 5, streamBit: 6, declaredLength: 4, bitWidth: 3,
    positions: [{ byteOffset: 5, bit: 6 }, { byteOffset: 7, bit: 2 }, { byteOffset: 8, bit: 1 }],
  };
  const movedByte = applyEditorOperation([precise], {
    kind: 'replace', index: 0, definition: { ...precise, streamPosition: 7 },
  }, false).definitions[0]!;
  assert.equal(movedByte.streamPosition, 7);
  assert.deepEqual(movedByte.positions, [
    { byteOffset: 7, bit: 6 }, { byteOffset: 9, bit: 2 }, { byteOffset: 10, bit: 1 },
  ]);
  assert.equal(movedByte.declaredLength, 4);

  const movedStartBit = applyEditorOperation([precise], {
    kind: 'replace', index: 0, definition: { ...precise, streamBit: 5 },
  }, false).definitions[0]!;
  assert.deepEqual(movedStartBit.positions, [
    { byteOffset: 5, bit: 5 }, { byteOffset: 7, bit: 1 }, { byteOffset: 8, bit: 0 },
  ]);
  assert.equal(movedStartBit.declaredLength, 4);

  assert.throws(() => applyEditorOperation([precise], {
    kind: 'replace', index: 0, definition: { ...precise, bitWidth: 4 },
  }, false), /精确 positions/);
  assert.throws(() => applyEditorOperation([precise], {
    kind: 'replace', index: 0, definition: { ...precise, declaredLength: 3 },
  }, false), /精确 positions/);
});
test('short Float32 explicit positions translate without changing the padded bit selection', () => {
  const float = { id: 'F3', name: '三位短浮点', dataType: 'Float32', streamPosition: 2, streamBit: 5,
    declaredLength: 3, bitWidth: 3, rawFloatPaddingMode: 'zero_extend_high_bits',
    positions: [{ byteOffset: 2, bit: 5 }, { byteOffset: 3, bit: 2 }, { byteOffset: 4, bit: 1 }] };
  const shifted = applyEditorOperation([float], {
    kind: 'replace', index: 0, definition: { ...float, streamPosition: 3 },
  }, false).definitions[0]!;
  assert.equal(shifted.rawFloatPaddingMode, 'zero_extend_high_bits');
  assert.equal(shifted.bitWidth, 3);
  assert.deepEqual(shifted.positions, [
    { byteOffset: 3, bit: 5 }, { byteOffset: 4, bit: 2 }, { byteOffset: 5, bit: 1 },
  ]);
  assert.throws(() => applyEditorOperation([float], {
    kind: 'replace', index: 0, definition: { ...float, bitWidth: 4 },
  }, false), /精确 positions/);
});
test('full byte exact positions move by byte and cannot slide one start bit', () => {
  const whole = { id: 'WHOLE', name: '字节位置', dataType: 'UInt16', streamPosition: 1,
    streamBit: 7, declaredLength: 2, bitWidth: 16, positions: [{ byteOffset: 1, bit: -1 }, { byteOffset: 2, bit: -1 }] };
  const shifted = applyEditorOperation([whole], {
    kind: 'replace', index: 0, definition: { ...whole, streamPosition: 4 },
  }, false).definitions[0]!;
  assert.deepEqual(shifted.positions, [{ byteOffset: 4, bit: -1 }, { byteOffset: 5, bit: -1 }]);
  assert.throws(() => applyEditorOperation([whole], {
    kind: 'replace', index: 0, definition: { ...whole, streamBit: 6 },
  }, false), /整字节 positions/);
});
test('following precise fields retain physical span during linked reflow', () => {
  const input = [
    { id: 'FIRST', name: '先前字段', streamPosition: 0, streamBit: 7, declaredLength: 1, bitWidth: 8, sourceId: 'A', packetId: 'P' },
    { id: 'EXACT', name: '精确稀疏字段', streamPosition: 3, streamBit: 7, declaredLength: 4, bitWidth: 2, sourceId: 'A', packetId: 'P',
      positions: [{ byteOffset: 3, bit: 7 }, { byteOffset: 6, bit: 2 }] },
  ];
  const result = applyEditorOperation(input, {
    kind: 'insert', index: 0,
    definition: { id: 'NEW', name: '新增', streamPosition: 0, streamBit: 7, declaredLength: 2, bitWidth: 16, sourceId: 'A', packetId: 'P' },
  }, true);
  const shifted = result.definitions.find(item => item.id === 'EXACT')!;
  assert.equal(shifted.streamPosition, 5);
  assert.equal(shifted.declaredLength, 4);
  assert.deepEqual(shifted.positions, [{ byteOffset: 5, bit: 7 }, { byteOffset: 8, bit: 2 }]);
});
test('short Float32 ordering and low padding are independent', () => {
  for (const length of [2, 3]) {
    const field = { id: 'F', name: '截短浮点', dataType: 'Float32', endianness: 'BigEndian',
      streamPosition: 5, streamBit: 7, declaredLength: length, bitWidth: length * 8,
      rawFloatPaddingMode: 'zero_extend_low_' + (32 - length * 8),
      positions: Array.from({ length }, (_, i) => ({ byteOffset: 5 + i, bit: -1 })) };
    assert.equal(float32PositionOrder(field), 'BigEndian');
    const result = applyEditorOperation([field], {
      kind: 'replace', index: 0, definition: { ...field, endianness: 'LittleEndian' },
    }, false).definitions[0]!;
    assert.equal(result.rawFloatPaddingMode, field.rawFloatPaddingMode);
    assert.equal(float32PositionOrder(result), 'LittleEndian');
    assert.deepEqual(result.positions, field.positions.slice().reverse());
    assert.equal(float32PositionOrder({ ...field, bitWidth: 12 }), undefined);
  }
});

test('ordered whole byte Float32 span can be resized as implicit byte layout', () => {
  const float = { id: 'FLOAT', name: '短浮点', dataType: 'Float32', streamPosition: 5, streamBit: 7,
    declaredLength: 2, elementLength: 2, bitWidth: 16, rawFloatPaddingMode: 'zero_extend_high_16',
    positions: [{ byteOffset: 5, bit: -1 }, { byteOffset: 6, bit: -1 }] };
  const result = applyEditorOperation([float], {
    kind: 'replace', index: 0,
    definition: { ...float, declaredLength: 3, elementLength: 3, bitWidth: 24, rawFloatPaddingMode: 'zero_extend_high_8' },
  }, false).definitions[0]!;
  assert.equal(result.declaredLength, 3);
  assert.equal(result.rawFloatPaddingMode, 'zero_extend_high_8');
  assert.equal('positions' in result, false);
});
test('cross-packet formulas follow original identities and duplicate source IDs stay isolated', () => {
  const input = fields();
  input.push({ id: 'TM100', name: '跨包计算', sourceId: 'A', packetId: 'Q', isDerived: true, formula: { expression: 'TM002 * 2', dependencies: ['TM002'] } } as any);
  const inserted = applyEditorOperation(input, { kind: 'insert', index: 1, definition: { ...input[1], id: 'NEW' } }, true);
  assert.equal(inserted.definitions.at(-1)!.formula.expression, 'TM003 * 2');
  const deleted = applyEditorOperation(input, { kind: 'delete', index: 1 }, true);
  assert.match(deleted.definitions.at(-1)!.formula.expression, /__deleted__TM002/);
  assert.ok(deleted.issues.some(i => i.telemetryId === 'TM100'));
});
test('copy uses visible logical ordering, Chinese, empty values and exact UInt64', () => {
  const rows = fields(), cols = displayColumns.filter(c => ['id', 'name', 'rawValue', 'displayValue'].includes(c.key));
  const keys = rows.slice(0, 2).map(d => JSON.stringify([d.sourceId, d.packetId, d.id]));
  const values = { [keys[0]]: { hasData: true, rawValue: '18446744073709551615', displayValue: '正常' } };
  const text = tableClipboard([rows[1], rows[0]], keys, cols, values, true);
  assert.equal(text, '遥测 ID\t名称\t原始值\t状态 / 对查\r\nTM002\t状态\t\t\r\nTM001\t电压\t18446744073709551615\t正常');
});
test('one shared definition remains reachable from each source and packet identity', () => {
  const definition = { id: 'Shared', aliases: ['Original'], sourceIds: ['A', 'B'], packetBindings: [{ sourceId: 'A', packetId: 'P1' }, { sourceId: 'B', packetId: 'P2' }] };
  assert.deepEqual(definitionReferences(definition), [{ sourceId: 'A', packetId: 'P1', telemetryId: 'Shared' }, { sourceId: 'B', packetId: 'P2', telemetryId: 'Shared' }]);
  const reference = { sourceId: 'B', packetId: 'P2', telemetryId: 'Original' };
  assert.equal(matchesReference(definition, reference), true);
  assert.deepEqual(identity({ ...definition, identity: reference }), reference, 'page alias identity must not silently become the first source');
  assert.equal(matchesReference(definition, { sourceId: 'A', packetId: 'P2', telemetryId: 'Shared' }), false);
});
test('rectangular cell copy preserves selected columns, and paired ranges emit logical rows once', () => {
  const rows = fields(), columns = displayColumns.filter(c => ['id', 'name'].includes(c.key));
  assert.equal(cellSelectionClipboard(rows, columns, {}, { anchor: { row: 0, column: 1 }, focus: { row: 1, column: 1 } }, false, true), '名称\r\n电压\r\n状态');
  const paired = { anchor: { row: 0, column: 0 }, focus: { row: 1, column: 3 } };
  assert.equal(cellSelectionClipboard(rows, columns, {}, paired, true), 'TM001\t电压\r\nTM002\t状态\r\nTM003\t工程值\r\nTM004\t另一来源');
  assert.deepEqual([...selectedCellMap(4, 2, paired, true).keys()].sort(), [0,1,2,3]);
});
test('6000-field linked insertion reflows all later definitions and preserves formula identity', () => {
  const rows = Array.from({length:6000},(_,i)=>({id:'T'+String(i).padStart(4,'0'),name:'遥测'+i,streamPosition:i,declaredLength:1,bitWidth:8,sourceId:'A',packetId:'P',conversion:{scale:0.1,outputType:'Float64'},...(i===5999?{formula:{expression:'T3001 + raw',dependencies:['T3001','raw']}}:{})}));
  const result = applyEditorOperation(rows,{kind:'insert',index:3000,definition:{...rows[3000],name:'插入遥测'}},true);
  assert.equal(result.definitions.length,6001);assert.equal(result.issues.length,0);
  assert.equal(result.definitions[3000].id,'T3000');assert.equal(result.definitions[3001].streamPosition,3001);
  assert.equal(result.definitions[6000].id,'T6000');assert.equal(result.definitions[6000].formula.expression,'T3002 + raw');
});
test('metadata packet conditions follow renamed identities, deleted targets are diagnosed, labels and comparison values stay unchanged', () => {
  const before=fields(),metadata={description:'TM002 is a label',conditionDefinitions:{c1:{kind:'criterion',telemetryId:'TM002',operator:'=',value:'TM002'}},telemetryModel:{packets:[{id:'Q',name:'TM002',condition:{kind:'all',children:[{kind:'criterion',telemetryId:'TM002',operator:'=',value:'1'}]}}]}};
  const inserted=applyEditorOperation(before,{kind:'insert',index:1,definition:{...before[1],id:'NEW'}},true),result=rewriteProtocolReferences(metadata,before,inserted.referenceChanges);
  assert.equal(result.metadata.conditionDefinitions.c1.telemetryId,'TM003');assert.equal(result.metadata.conditionDefinitions.c1.value,'TM002');assert.equal(result.metadata.telemetryModel.packets[0].name,'TM002');assert.equal(result.metadata.description,'TM002 is a label');assert.equal(result.metadata.telemetryModel.packets[0].condition.children[0].telemetryId,'TM003');
  const deleted=applyEditorOperation(before,{kind:'delete',index:1},true),invalid=rewriteProtocolReferences(metadata,before,deleted.referenceChanges);assert.equal(invalid.metadata.conditionDefinitions.c1.telemetryId,'__deleted__TM002');assert.equal(invalid.issues.length,2);
});
test('full definition clipboard matches pinned VTM canonical Unicode TSV rather than JSON',()=>{
  const definition={id:'TMK1001',name:'中文温度',sourceSymbol:'temperature_internal',unit:'℃',dataType:'Float64',conversion:{formula:{expression:'raw * 1.5 + bias'}}};
  assert.equal(definitionClipboard([definition],'full'),'遥测ID\t变量名称\t公式\t单位\t数据类型\nTMK1001\t中文温度\traw * 1.5 + bias\t℃\tFloat64');
  assert.equal(definitionClipboard([definition],'variable'),'中文温度');
  assert.equal(definitionClipboard([{...definition,name:'中文\t温度\r\n值'}],'id-name'),'TMK1001\t中文 温度  值');
});
test('configured packet sequences, per-packet suffixes and numeric end limits govern generation and linked edits',()=>{
  const metadata={telemetryIdFixedPrefix:'TMK',telemetryIdIncludesPacketNumber:true,telemetryIdNumberWidth:3,telemetryIdNumberStart:10,telemetryIdNumberEnd:12,packetOrder:['包A','包B'],telemetryIdPacketSequences:{'包A':7,'包B':7},telemetryIdPacketSuffixes:{'包A':'_A','包B':'_B'}};
  const rows=[{id:'TMK7010_A',subsystem:'包A',streamPosition:0,declaredLength:1},{id:'TMK7011_A',subsystem:'包A',streamPosition:1,declaredLength:1},{id:'TMK7010_B',subsystem:'包B',streamPosition:0,declaredLength:1}];
  assert.equal(nextTelemetryId(rows,metadata,rows[0]),'TMK7012_A');assert.equal(nextTelemetryId(rows,metadata,rows[2]),'TMK7011_B');
  const result=applyEditorOperation(rows,{kind:'insert',index:1,definition:{...rows[1],id:'TMK7012_A'}},true,metadata);
  assert.deepEqual(result.definitions.map(d=>d.id),['TMK7010_A','TMK7011_A','TMK7012_A','TMK7010_B']);
  assert.throws(()=>nextTelemetryId(result.definitions,metadata,rows[0]),/编号范围.*已用完/);
  assert.throws(()=>applyEditorOperation(result.definitions,{kind:'insert',index:1,definition:{...rows[1],id:'MANUAL'}},true,metadata),/编号范围不足/);
  assert.equal(rows.length,3);assert.equal(result.definitions.length,4);
});


test('linked insertion derives its position from the preceding field in the same route', () => {
  const route = { sourceId: 'a', packetId: 'p', routeIdentity: 'r' };
  const fields = [
    { ...route, id: 'TM001', streamPosition: 10, streamBit: 7, declaredLength: 2, bitWidth: 16 },
    { ...route, id: 'TM002', streamPosition: 12, streamBit: 7, declaredLength: 2, bitWidth: 16 },
    { ...route, id: 'TM003', streamPosition: 14, streamBit: 7, declaredLength: 1, bitWidth: 8 },
    { ...route, routeIdentity: 'other', id: 'TM999', streamPosition: 14, streamBit: 7, declaredLength: 1, bitWidth: 8 },
  ];
  const deleted = applyEditorOperation(fields, { kind: 'delete', index: 1 }, false).definitions;
  assert.equal(deleted[1].streamPosition, 14);
  const start = telemetryInsertionStart(deleted, 1, route, false);
  assert.equal(start, 12 * 8);
  const inserted = applyEditorOperation(deleted, { kind: 'insert', index: 1, definition: {
    ...route, id: 'TM004', streamPosition: start / 8, streamBit: 7, declaredLength: 1, bitWidth: 8,
  } }, true).definitions;
  assert.equal(inserted[1].streamPosition, 12);
  assert.equal(inserted[2].streamPosition, 15);
  assert.equal(inserted[3].streamPosition, 14);
  assert.equal(fields[2].streamPosition, 14);
});

test('four-byte Float32 edits keep the logical byte order across saves, moves and repeated switches', () => {
  const field = { id: 'test3', name: 'test3', dataType: 'Float32', streamPosition: 3, declaredLength: 4,
    positions: [3,4,5,6].map(byteOffset => ({ byteOffset, bit: -1 })) };
  const edit = (original: typeof field, patch: object) => applyEditorOperation([original], {
    kind: 'replace', index: 0, definition: { ...original, ...patch },
  }, false).definitions[0] as typeof field;
  const little = edit(field, { endianness: 'LittleEndian' });
  assert.equal(float32PositionOrder(little), 'LittleEndian');
  assert.deepEqual(little.positions.map(v => v.byteOffset), [6,5,4,3]);
  assert.equal(float32PositionOrder(field), 'BigEndian');
  assert.deepEqual(edit(JSON.parse(JSON.stringify(little)), { endianness: 'BigEndian' }).positions, field.positions);
  assert.deepEqual(edit(field, { endianness: 'LittleEndian', streamPosition: 4 }).positions.map(v => v.byteOffset), [7,6,5,4]);
  assert.deepEqual(edit(field, { endianness: 'LittleEndian', positions: little.positions }).positions, little.positions);
  const custom = { ...field, positions: [3,5,4,6].map(byteOffset => ({ byteOffset, bit: -1 })) };
  assert.equal(float32PositionOrder(custom), undefined);
  assert.deepEqual(edit(custom, { endianness: 'LittleEndian' }).positions, custom.positions);
  const prior = { ...field, endianness: 'LittleEndian' };
  assert.deepEqual(edit(prior, { name: 'renamed' }).positions, prior.positions);
  assert.deepEqual(edit(prior, { positions: little.positions }).positions, little.positions);
});
