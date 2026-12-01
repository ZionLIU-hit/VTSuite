import test from 'node:test';
import assert from 'node:assert/strict';
import { formatExample, protocolPacketHasReferences, protocolTemplateFieldHasReferences, protocolTemplateHasReferences, remapTemplateReferences, replacePacketIdReferences } from '../packages/vtsuite-telemetry-ui/src/protocol-settings.js';

test('packet IDs remain protected while telemetry, protocol views or model pages reference them', () => {
  const packet = { id: 'P01', name: '温度包' };
  assert.equal(protocolPacketHasReferences(packet, [
    { id: 'TM001', subsystem: '温度包' },
  ], {}), true);
  assert.equal(protocolPacketHasReferences(packet, [
    { id: 'TM001', packetBindings: [{ packetId: 'P01' }] },
  ], {}), true);
  assert.equal(protocolPacketHasReferences(packet, [], {
    displayViews: [{ packetId: 'P01', telemetry: [] }],
  }), true);
  assert.equal(protocolPacketHasReferences(packet, [], {}, ['P01']), true);
  assert.equal(protocolPacketHasReferences(packet, [
    { id: 'TM001', packetBindings: [{ packetId: 'P02' }] },
  ], {}, ['P02']), false);
});

test('template deletion remains disabled while any packet still points at it', () => {
  assert.equal(protocolTemplateHasReferences('T01', [{ id: 'P01', templateId: 'T01' }]), true);
  assert.equal(protocolTemplateHasReferences('T01', [{ id: 'P01', templateId: 'T02' }]), false);
});

test('template field identifiers remain protected while a packet match refers to them', () => {
  const packets = [{ id: 'P01', templateId: 'T01', match: [{ fieldId: 'APID', value: '0x0610' }] }];
  assert.equal(protocolTemplateFieldHasReferences('T01', 'APID', packets), true);
  assert.equal(protocolTemplateFieldHasReferences('T02', 'APID', packets), false);
  assert.equal(protocolTemplateFieldHasReferences('T01', 'Length', packets), false);
});

test('ID format preview reflects packet sequence, range width and per-packet suffix', () => {
  const value = { telemetryIdFixedPrefix: 'TMK', telemetryIdIncludesPacketNumber: true,
    telemetryIdNumberWidth: 3, telemetryIdNumberStart: 10, telemetryIdNumberEnd: 99,
    telemetryIdPacketSequences: { '包 A': 7 }, telemetryIdPacketSuffixes: { '包 A': '_A' },
    telemetryModel: { packets: [{ id: 'A', name: '包 A' }] } };
  assert.equal(formatExample(value, '包 A'), 'TMK7010_A（编号 010–099）');
});

test('renamed packet and template IDs update every supported definition reference', () => {
  const protocol = { telemetryModel: {
    packets: [{ id: 'P1', templateId: 'T1', match: [{ fieldId: 'APID', value: '0x0610' }] }],
    packetsByRoute: [{ packetId: 'P1' }],
    displayViews: [{ references: [{ packetId: 'P1' }] }],
  } };
  const packetRenamed = replacePacketIdReferences(protocol, 'P1', 'P2') as typeof protocol;
  assert.equal(packetRenamed.telemetryModel.packets[0].id, 'P1', 'the packet primary key belongs to the edited record');
  assert.equal(packetRenamed.telemetryModel.packetsByRoute[0].packetId, 'P2');
  assert.equal(packetRenamed.telemetryModel.displayViews[0].references[0].packetId, 'P2');

  const matches = remapTemplateReferences(protocol.telemetryModel.packets, 'T1', 'T2', new Map([['APID', 'APID2']]));
  assert.equal(matches[0].templateId, 'T2');
  assert.deepEqual(matches[0].match, [{ fieldId: 'APID2', value: '0x0610' }]);
});
