import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Definition } from '../packages/vtsuite-telemetry-ui/src/controller.js';
import { appendProtocol, combineProtocols, previewProtocolMerge } from '../packages/vtsuite-telemetry-ui/src/batch-exchange.js';
import { mergePacket, renumberPacketConflicts } from '../packages/vtsuite-telemetry-ui/src/packet-exchange.js';

const row = (id: string, ...packets: string[]): Definition => ({
  id, name: id, streamPosition: 0, declaredLength: 1, packetBindings: packets.map(packetId => ({ packetId })),
});
const workbook = (id: string, name: string, fieldId: string) => ({
  sourceName: name.replaceAll('/', '_') + '.xlsx',
  protocol: {
    conditionDefinitions: { local: { kind: 'criterion', telemetryId: fieldId, operator: '=', value: '1' } },
    telemetryModel: { packets: [{ id, name, conditionRef: 'local' }] },
    telemetry: [row(fieldId, id), { ...row(fieldId + '_val', id), conditionRef: 'local' }],
  },
});
const base = (): Definition => ({
  protocolName: '已有', packetOrder: ['电/源', '载荷', '保留'],
  telemetryIdPacketSequences: { '电/源': 5 },
  conditionDefinitions: { local: { telemetryId: 'old' } },
  telemetryModel: { templates: [{ id: 'header', fields: [] }], packets: [
    { id: 'a', name: '电/源', conditionRef: 'local', templateId: 'header' },
    { id: 'b', name: '载荷', byte_order: 'little' },
    { id: 'c', name: '保留' },
  ] },
  telemetry: [row('old', 'a'), row('obsolete', 'a'), row('retained', 'b'), row('other', 'c')],
});

test('plan matches by original packet name or ID irrespective of renamed files, then applies mixed actions atomically', () => {
  const target = base();
  target.telemetry[0].packetBindings[0].routeId = 'retain-route';
  const sources = [workbook('foreign', '电/源', 'old'), workbook('b', '改名', 'extra'),
    workbook('another', '保留', 'ignored'), workbook('d', '数传', 'new')];
  sources[1].sourceName = 'new-name-2.xlsx';
  const incoming = combineProtocols(sources);
  const before = structuredClone([target, incoming]);
  const actions = { foreign: 'replace', b: 'append' } as const;
  const plan = previewProtocolMerge(target, incoming, actions);
  assert.deepEqual(plan.map(p => [p.name, p.targetId, p.targetName, p.action, p.count]), [
    ['电/源', 'a', '电/源', 'replace', 2], ['改名', 'b', '载荷', 'append', 2],
    ['保留', 'c', '保留', 'skip', 2], ['数传', undefined, undefined, 'add', 2],
  ]);
  const merged = appendProtocol(target, incoming, '目录', actions);
  assert.deepEqual([target, incoming], before);
  assert.deepEqual(merged.telemetryModel.packets.slice(0, 3), target.telemetryModel.packets);
  assert.deepEqual(merged.packetOrder, ['电/源', '载荷', '保留', '数传']);
  assert.deepEqual(merged.telemetryIdPacketSequences, target.telemetryIdPacketSequences);
  assert.deepEqual(merged.conditionDefinitions, target.conditionDefinitions);
  assert.equal(merged.telemetryModel.packets[3].condition.telemetryId, 'new');
  const fields: Definition = Object.fromEntries(merged.telemetry.map((d: Definition) => [d.id, d]));
  assert.deepEqual(fields.old.packetBindings, [{ packetId: 'a', routeId: 'retain-route' }]);
  assert.equal(fields.extra.subsystem, '载荷');
  assert.equal(fields.extra_val.decodeCondition.telemetryId, 'extra');
  assert.equal(fields.new_val.decodeCondition.telemetryId, 'new');
  assert.equal(fields.old_val.decodeCondition.telemetryId, 'old');
  assert.equal(fields.ignored, undefined);
  assert.equal(fields.obsolete, undefined);
  assert.deepEqual(fields.retained, target.telemetry[2]);
  assert.deepEqual(fields.other, target.telemetry[3]);
});

test('ambiguous collisions, empty replacements and duplicate telemetry IDs never change the target', () => {
  const target = base(), before = structuredClone(target);
  const ambiguous = workbook('a', '载荷', 'X').protocol;
  assert.match(previewProtocolMerge(target, ambiguous, 'replace')[0].error ?? '', /唯一匹配/);
  assert.throws(() => appendProtocol(target, ambiguous, '批次', 'replace'), /唯一匹配/);
  const empty = workbook('b', '载荷', 'X').protocol;
  empty.telemetryModel.packets.push({ id: 'a', name: '电/源', conditionRef: 'local' });
  assert.throws(() => appendProtocol(target, empty, '批次', 'replace'), /空分包/);
  const incoming = workbook('a', '电/源', 'old').protocol;
  assert.throws(() => appendProtocol(target, incoming, '批次', 'append'), /old/);
  assert.throws(() => appendProtocol(target, incoming, '批次', {}), /已跳过所有/);
  const twice = combineProtocols([workbook('a', '改名', 'A'), workbook('foreign', '电/源', 'B')]);
  assert.throws(() => appendProtocol(target, twice, '批次', 'replace'), /同一分包/);
  const selected = appendProtocol(target, twice, '批次', { foreign: 'replace' });
  assert.equal(selected.telemetry[0].id, 'B');
  assert.deepEqual(target, before);
});

test('a shared definition may change only when all of its packets are explicitly replaced', () => {
  const target = base();
  target.telemetry.push(row('shared', 'a', 'b'));
  const incoming = combineProtocols([workbook('a', '电/源', 'shared'), workbook('b', '载荷', 'shared')]);
  incoming.telemetry[0].name = '已修改';
  assert.throws(() => appendProtocol(target, incoming, '批次', { a: 'replace' }), /共用/);
  const merged = appendProtocol(target, incoming, '批次', 'replace');
  assert.equal(merged.telemetry[0].name, '已修改');
  assert.deepEqual(merged.telemetry[0].packetBindings, [{ packetId: 'a' }, { packetId: 'b' }]);
  assert.equal(target.telemetry.at(-1).name, 'shared');
});

test('reverse-ordered workbooks preserve target packet positions, appended rows follow existing ones', () => {
  const incoming = combineProtocols([workbook('b', '载荷', 'Y'), workbook('a', '电/源', 'X')]);
  const merged = appendProtocol(base(), incoming, '批次', 'replace');
  assert.deepEqual(merged.telemetry.map((d: Definition) => d.id), ['X', 'X_val', 'Y', 'Y_val', 'other']);
  const conflict = combineProtocols([workbook('b', '载荷', 'old'), workbook('a', '电/源', 'X')]);
  assert.throws(() => appendProtocol(base(), conflict, '批次', { a: 'replace', b: 'append' }), /属于其他分包/);
});

test('a plain workbook can match by filename and explicit target selection overrides source identity', () => {
  const target = base();
  const plain = { telemetry: [row('T1')] };
  const merged = appendProtocol(target, plain, '载荷.xlsx', 'replace');
  assert.deepEqual(merged.telemetry[2].packetBindings, [{ packetId: 'b' }]);
  const book = workbook('a', '电/源', 'T1').protocol;
  const selected = mergePacket(target, book, { packetId: 'b', replace: true });
  assert.deepEqual(selected.telemetryModel, target.telemetryModel);
  assert.deepEqual(selected.telemetry.slice(0, 2), target.telemetry.slice(0, 2));
  assert.equal(selected.telemetry[2].subsystem, '载荷');
  assert.deepEqual(selected.telemetry[2].packetBindings, [{ packetId: 'b' }]);
});

test('explicit renumbering rewrites local condition references and literals stay unchanged', () => {
  const target = base();
  target.telemetry.push(row('TM01', 'c'));
  const { telemetry, ...meta } = workbook('a', '电/源', 'TM01').protocol;
  const { metadata, definitions } = renumberPacketConflicts(telemetry, meta, target.telemetry);
  const merged = appendProtocol(target, { ...metadata, telemetry: definitions }, '表', 'append');
  assert.deepEqual(merged.telemetry.at(-1).decodeCondition,
    { kind: 'criterion', telemetryId: 'TM02', operator: '=', value: '1' });
  assert.deepEqual(merged.conditionDefinitions, target.conditionDefinitions);
});
