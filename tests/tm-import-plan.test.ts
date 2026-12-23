import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PacketPlan } from '../packages/vtsuite-telemetry-ui/src/import-plan.js';
import { invalidMappingFields } from '../packages/vtsuite-telemetry-ui/src/import-mapping.js';
import type { TelemetryController, TmState } from '../packages/vtsuite-telemetry-ui/src/controller.js';

test('column mapping highlights missing, duplicate and out-of-range source columns before remapping', () => {
  const valid = { source_order: 0, id: 1, name: 2, stream_position: 3, declared_length: 4, data_type: 5, scale: 6 };
  assert.deepEqual(invalidMappingFields(valid, 7), []);
  assert.deepEqual(invalidMappingFields({ ...valid, source_symbol: -1 }, 7), []);
  assert.deepEqual(invalidMappingFields({ ...valid, source_symbol: 1 }, 7), ['id', 'source_symbol']);
  assert.deepEqual(invalidMappingFields({ ...valid, name: 1, data_type: -1 }, 7), ['id', 'name', 'data_type']);
  assert.deepEqual(invalidMappingFields(valid, 6), ['scale']);
});

function planHtml(busy: boolean) {
  const metadata = { telemetryModel: { packets: [{ id: 'A', name: '目标甲' }, { id: 'B', name: '目标乙' }] } };
  const packets = [{ id: 'A', name: '输入甲' }, { id: 'B', name: '输入乙' }, { id: 'C', name: '新增丙' }];
  const state = {
    busy: busy ? '校验' : '',
    editor: { importTarget: { base: { metadata, definitions: [] }, actions: { A: 'replace' } } },
    metadata: { telemetryModel: { packets } },
    definitions: packets.map(p => ({ packetBindings: [{ packetId: p.id }] })),
  } as unknown as TmState;
  return renderToStaticMarkup(createElement(PacketPlan, { state, controller: {} as TelemetryController }));
}

test('packet plan distinguishes new, replaced and skipped packets and locks writes while busy', () => {
  const html = planHtml(false);
  assert.match(html, /新增 1/);
  assert.match(html, /替换 1/);
  assert.match(html, /跳过 1/);
  assert.match(html, /来源分包.*目标分包.*写入方式/);
  assert.match(html, /输入甲.*目标甲.*输入甲 的写入方式/);
  assert.match(html, /输入乙.*目标乙.*输入乙 的写入方式/);
  assert.equal((html.match(/<select /g) ?? []).length, 2);
  assert.equal((planHtml(true).match(/<(?:select|button) [^>]*disabled/g) ?? []).length, 5);
});
