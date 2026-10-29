import test from 'node:test';
import assert from 'node:assert/strict';
import { artifactIdForSend, cellClipboardValue, fieldHexFromPreview, hasUniqueDecodedMatch, memoryGeneratorKind, toAddressOperations, toMemoryOperations, validateGenerationValues } from '../packages/vtsuite-telecommand-ui/src/workspace-actions.js';

test('memory commands enter their dedicated workspace from generator_type', () => {
  assert.equal(memoryGeneratorKind('memory_write'), 'write');
  assert.equal(memoryGeneratorKind('MEMORY_DUMP'), 'dump');
  assert.equal(memoryGeneratorKind('ordinary'), undefined);
  assert.equal(memoryGeneratorKind(undefined), undefined);
});

test('memory write drafts become native operations without reimplementing command encoding', () => {
  const result = toMemoryOperations('write', [
    { symbol: { id: 12, qualified_name: 'Board.mode' }, value: ' 1 ', length: '' },
    { symbol: { id: 13, qualified_name: 'Board.offset' }, value: '2, 3\n4', length: '' },
  ]);
  assert.deepEqual(result, [
    { symbolId: 12, qualifiedName: 'Board.mode', value: '1' },
    { symbolId: 13, qualifiedName: 'Board.offset', values: ['2', '3', '4'], elementCount: 3 },
  ]);
});

test('memory dump drafts keep the core selected symbol and only send an explicit length', () => {
  assert.deepEqual(toMemoryOperations('dump', [
    { symbol: { symbol_id: 7, name: 'Board.state' }, value: '', length: '' },
    { symbol: { id: 8, qualified_name: 'Board.history' }, value: '', length: '256' },
  ]), [
    { symbolId: 7, qualifiedName: 'Board.state' },
    { symbolId: 8, qualifiedName: 'Board.history', length: '256' },
  ]);
});

test('explicit address operations retain requested length and write type for the core', () => {
  assert.deepEqual(toAddressOperations('write', [{ address: ' 0x20000000 ', dataType: 'uint16', value: ' 7 ' }]), [
    { address: '0x20000000', dataType: 'uint16', value: '7' },
  ]);
  assert.deepEqual(toAddressOperations('dump', [{ address: '0x20000010', length: '64' }]), [
    { address: '0x20000010', length: '64' },
  ]);
});

test('generated artifact send uses Native artifact identity over the catalog source resourceId', () => {
  assert.equal(artifactIdForSend({ artifact_id: 'ART_123', resource_id: 'ART_123', resourceId: 'vts1.source.reference' }), 'ART_123');
  assert.equal(artifactIdForSend({ resourceId: 'ART_456' }), 'ART_456');
});

test('parameter HEX comes from the encoded byte ranges, including paged previews', () => {
  const preview = {
    byteOffset: 4,
    hex: '12 13 14 15 16',
    fieldMap: [
      { name: 'prefix', fieldIndex: -1, offset: 0, length: 4 },
      { name: 'address', fieldIndex: 2, offset: 3, length: 4 },
      { name: 'tail', field_index: 3, offset: 8, length: 1 },
    ],
  };
  assert.equal(fieldHexFromPreview(preview, 2), '12 13 14');
  assert.equal(fieldHexFromPreview(preview, 3), '16');
  assert.equal(fieldHexFromPreview(preview, 1), '—');
  assert.equal(fieldHexFromPreview(undefined, 2), '—');
});

test('decoder copy-result is enabled only for the Core UNIQUE_MATCH result with one candidate', () => {
  assert.equal(hasUniqueDecodedMatch({ status: 'UNIQUE_MATCH', matches: [{ command_id: 'A' }] }), true);
  assert.equal(hasUniqueDecodedMatch({ status: 'MULTIPLE_MATCHES', matches: [{ command_id: 'A' }] }), false);
  assert.equal(hasUniqueDecodedMatch({ status: 'UNIQUE_MATCH', matches: [{ command_id: 'A' }, { command_id: 'B' }] }), false);
  assert.equal(hasUniqueDecodedMatch({ status: 'NO_MATCH', matches: [] }), false);
  assert.equal(hasUniqueDecodedMatch(undefined), false);
});

test('memory table Ctrl+C copies the focused cell and respects a text selection in an input', () => {
  assert.equal(cellClipboardValue({ hasTextSelection: false, selectedCell: '0x20000000' }), '0x20000000');
  assert.equal(cellClipboardValue({ hasTextSelection: false, selectedCell: 'Var.alpha' }), 'Var.alpha');
  assert.equal(cellClipboardValue({ hasTextSelection: false, selectedCell: 'edited value', inputSelection: [0, 6] }), undefined);
  assert.equal(cellClipboardValue({ hasTextSelection: true, selectedCell: 'edited value' }), undefined);
  assert.equal(cellClipboardValue({ hasTextSelection: false }), undefined, 'search and unrelated controls have no selected cell to copy');
});

test('generation checks required, integer, wire width, range, and lookup selections before preview', () => {
  const fields = [
    { name: 'mode', input_type: 'uint08', input_options: [{ label: '自动', value: 1 }, { label: '手动', value: 2 }] },
    { name: 'count', input_type: 'uint16', min: 1, max: 100, required: true },
    { name: 'gain', input_type: 'float32', min: -1, max: 1 },
  ];
  assert.match(validateGenerationValues(fields, {} ) ?? '', /mode为必填/);
  assert.match(validateGenerationValues(fields, { mode: 1, count: 1.5, gain: 0 }) ?? '', /count必须是整数/);
  assert.match(validateGenerationValues(fields, { mode: 1, count: 65536, gain: 0 }) ?? '', /uint16/);
  assert.match(validateGenerationValues(fields, { mode: 1, count: 10, gain: 2 }) ?? '', /最大值/);
  assert.match(validateGenerationValues(fields, { mode: '自动', count: 10, gain: 0 }) ?? '', /协议定义的选项/);
  assert.match(validateGenerationValues(fields, { mode: 1, count: 10, gain: 0 }, ['mode']) ?? '', /对查选项/);
  assert.equal(validateGenerationValues(fields, { mode: 1, count: '1e2', gain: 0 }), undefined);
  assert.equal(validateGenerationValues(fields, { mode: 1, count: '10.0', gain: 0 }), undefined);
  assert.equal(validateGenerationValues(fields, { mode: 1, count: 10, gain: -0.5 }), undefined);
});

test('fixed protocol inputs validate and use fixed_value instead of instance defaults', () => {
  const fields = [{ name: 'constant', input_type: 'uint08', input_mode: 'fixed', fixed_value: '16', definition_default: '1' }];
  assert.equal(validateGenerationValues(fields, { constant: '1' }), undefined);
  assert.match(validateGenerationValues([{ ...fields[0], fixed_value: '' }], {}) ?? '', /constant为必填/);
  assert.match(validateGenerationValues([{ ...fields[0], fixed_value: '256' }], {}) ?? '', /uint08/);
});
