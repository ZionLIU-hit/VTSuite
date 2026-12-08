import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { EvidenceTable } from '../packages/vtsuite-testing-ui/src/components.js';
import { TestingController, type Approval } from '../packages/vtsuite-testing-ui/src/controller.js';
import { changeStepKind, makeSpecification, makeStep, normalizeHistoryEvidence, telemetryAtom } from '../packages/vtsuite-testing-ui/src/model.js';

test('preparing approval stays read-only and an asynchronous review cannot cross models', async () => {
  const calls: string[] = [];
  let releaseReview: ((result: Approval) => void) | undefined;
  const controller = new TestingController(async (_modelId, method) => {
    calls.push(method);
    if (method === 'test.spec.list') return { specifications: [] };
    if (method === 'test.publish.list') return { publications: [] };
    if (method === 'test.publish.review') return new Promise<Approval>(resolve => { releaseReview = resolve; });
    throw new Error('Unexpected request: ' + method);
  }, async (_modelId, method) => { throw new Error('Unexpected human operation: ' + method); });
  controller.selectModel('one');
  await controller.acceptImport({ ...makeSpecification('one', '流程'), review_status: 'PENDING_REVIEW', revision: 'r1' }, 'one');
  let presented = false;
  const pending = controller.prepareApproval(() => { presented = true; });
  controller.selectModel('two');
  releaseReview?.({ bindingMessage: 'model-one-only', preflight: { errors: [], warnings: [], frozen_steps: [] } });
  await pending;
  assert.equal(presented, false);
  assert.equal(controller.getSnapshot().draft, undefined);
  assert.ok(calls.includes('test.publish.review'));
  assert.ok(!calls.includes('test.publish.approve'));
});

test('frame evidence uses native timing, precise raw samples and blockage explanations', () => {
  const rendered = renderToStaticMarkup(React.createElement(EvidenceTable, { value: [
    { telemetry_id: 'Yaw', frame_sequence: '701', receive_time_ns: '1796691600123456789', age_ms: 750, max_age_ms: 500, reason: 'STALE',
      raw: '18446744073709551615', value: 12.5 },
    { telemetry_id: 'Roll', available_samples: 2, required_samples: 10, reason: 'HISTORY_MISSING' },
  ] }));
  assert.match(rendered, /701/);
  assert.match(rendered, /18446744073709551615/);
  assert.match(rendered, /750 ms/);
  assert.match(rendered, /数据过期（上限 500 ms）/);
  assert.match(rendered, /缺少历史样本（当前 2 \/ 10 条）/);
  const history = normalizeHistoryEvidence({ telemetry_id: 'YawInternal', reference: 'udp-b/pkt-1/Yaw' });
  assert.deepEqual(history, { telemetry_id: 'YawInternal', reference: 'udp-b/pkt-1/Yaw', telemetryId: 'Yaw', sourceId: 'udp-b', packetId: 'pkt-1' });
  assert.deepEqual(telemetryAtom({ identity: { telemetryId: 'Yaw', sourceId: 'udp-b', packetId: 'pkt-1' } }),
    { kind: 'STRUCTURED', telemetry_ref: { telemetryId: 'Yaw', sourceId: 'udp-b', packetId: 'pkt-1' }, source_id: 'udp-b', packet_id: 'pkt-1', value_source: 'ENGINEERING', op: 'equal', value: '' });
});

test('creating a draft from telemetry discards the previous publication selection and deduplicates references', async () => {
  const controller = new TestingController(async (_modelId, method) => {
    if (method === 'test.spec.list') return { specifications: [] };
    if (method === 'test.publish.list') return { publications: [] };
    throw new Error('Unexpected request: ' + method);
  }, async () => { throw new Error('Unexpected human operation'); });
  controller.selectModel('fixture');
  const old = { specification_id: 'old-spec', publication_revision: 1 };
  controller.patch({ publication: old, publications: [old] });
  const definition = { identity: { telemetryId: 'Yaw', sourceId: 'udp-b', packetId: 'pkt-1' } };
  assert.equal(controller.addTelemetry([definition, definition, { ...definition, identity: { ...definition.identity, sourceId: 'udp-c' } }]), true);
  const state = controller.getSnapshot();
  assert.equal(state.publication, undefined);
  assert.deepEqual(state.publications, []);
  assert.equal(state.draft?.steps[0].expectation?.atoms.length, 2);
});

test('changing a branch to a command clears the old branch execution mode', () => {
  const step = makeStep('CONDITIONAL_SINGLE');
  const changed = changeStepKind({ ...step, payload: { ...step.payload, conditional_branches: [{ branch_id: 'old' }] } }, 'COMMAND');
  assert.equal(changed.step_kind, 'COMMAND');
  assert.equal(changed.payload?.dispatch_mode, 'FIXED');
  assert.equal(changed.payload?.conditional_branches, undefined);
  assert.equal(changed.step_id, step.step_id);
});
