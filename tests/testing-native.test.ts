import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createSocket } from 'node:dgram';
import { mkdir, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { tcFixture } from './tc-fixtures.js';

test('one immutable publication drives authorized loopback execution and three passive judges', { timeout: 25_000 }, async () => {
  const f = await tcFixture();
  const socket = createSocket('udp4');
  try {
    socket.bind(0, '127.0.0.1');
    await once(socket, 'listening');
    await f.manager.acquire('testing-acceptance', ['test']);
    const endpoint = { host: '127.0.0.1', port: socket.address().port, mode: 'simulation', enabled: true, wrapStandard: true };
    const settings = { schemaVersion: 1, revision: 'loopback-test-only', standard: endpoint, dynamics: { ...endpoint, wrapStandard: false } };
    const privateDir = path.join(f.resources, '.vtsuite');
    await mkdir(privateDir);
    await writeFile(path.join(privateDir, 'communications.json'), JSON.stringify(settings));
    const scope = { ...f.scope, actor: { kind: 'ui' }, interfaceConfigurations: {
      standard: { ...settings.standard, revision: settings.revision }, dynamics: { ...settings.dynamics, revision: settings.revision },
    } };
    type OperatorMethod = 'test.publish.approve' | 'test.execute.start' | 'test.execute.confirmStep';
    const invoke = async (method: string, args: Record<string, unknown> = {}) =>
      f.manager.call(method, { ...args, scope, modelId: scope.modelId });
    const confirm = async (method: OperatorMethod, args: Record<string, unknown>) =>
      f.manager.confirmOperatorAction(method, { ...args, scope, modelId: scope.modelId });
    const snapshot = async (runId: string) => (await invoke('test.run.snapshot', { runId })).run as Record<string, any>;
    const waitFor = async (runId: string, state: string) => {
      for (let attempt = 0; attempt < 120; attempt++) {
        const run = await snapshot(runId);
        if (run.status === state) return run;
        assert.ok(['RUNNING', 'WAITING_CONFIRMATION'].includes(run.status), JSON.stringify(run));
        await delay(25);
      }
      assert.fail('Timed out waiting for ' + state);
    };
    await invoke('tc.protocol.open', { protocolResourceId: f.protocolResourceId });
    const specificationId = 'loopback-spec';
    const specification = {
      specification_id: specificationId, schema_version: '2.0', name: '本机回环', steps: [
        { step_id: 'step-command', step_kind: 'COMMAND', step_name: '已审核的本机仿真指令', require_manual_confirm: true,
          establishes_anchor: 'T0', dispatch: { mode: 'IMMEDIATE', anchor: 'TEST_STARTED' },
          payload: { command_source: 'protocol_command', protocol_resource_id: f.protocolResourceId,
            command_id: 'TC-DEMO', parameters: { Mode: 1, Value: 513 } } },
        { step_id: 'step-note', step_kind: 'TEXT', step_name: '结尾说明' },
      ],
    };
    const saved = (await invoke('test.spec.saveDraft', { specification })).specification as Record<string, any>;
    const pending = (await invoke('test.spec.submitReview', { specificationId, expectedRevision: saved.revision })).specification as Record<string, any>;
    const publicationInput = { specificationId, expectedRevision: pending.revision };
    const review = await invoke('test.publish.review', publicationInput);
    assert.deepEqual((review.preflight as Record<string, any>).errors, []);
    const approval = { ...publicationInput, bindingMessage: review.bindingMessage };
    await assert.rejects(invoke('test.publish.approve', { ...approval, approved: true }), { code: 'HUMAN_APPROVAL_REQUIRED' });
    const publication = (await confirm('test.publish.approve', approval)).publication as Record<string, any>;
    const published = { specificationId, publicationRevision: publication.publication_revision };
    const modified = await invoke('test.spec.saveDraft', { specification: { ...specification, name: '新草稿' }, expectedRevision: pending.revision });
    assert.equal(modified.status, 'OK');
    assert.deepEqual((await invoke('test.publish.get', published)).publication, publication);
    const passives: string[] = [];
    for (let i = 0; i < 3; i++) {
      const result = await invoke('test.judge.start', published);
      passives.push((result.run as Record<string, any>).runId);
    }
    assert.equal(new Set(passives).size, 3);
    const queued = (await invoke('test.queue.add', { ...published, selectedSteps: ['step-command'] })).item as Record<string, any>;
    const grant = await invoke('test.execute.reviewGrant', { queueItemId: queued.queueItemId });
    const grantInput = { grantId: grant.grantId, bindingMessage: grant.bindingMessage };
    await assert.rejects(invoke('test.execute.start', { ...grantInput, approved: true }), { code: 'HUMAN_APPROVAL_REQUIRED' });
    const datagrams: Buffer[] = [];
    socket.on('message', data => datagrams.push(data));
    const active = (await confirm('test.execute.start', grantInput)).run as Record<string, any>;
    const gated = await waitFor(active.runId, 'WAITING_CONFIRMATION');
    assert.equal(datagrams.length, 0);
    const stepProof = { runId: active.runId, stepId: gated.confirmation.stepId, bindingMessage: gated.confirmation.bindingMessage };
    await assert.rejects(invoke('test.execute.confirmStep', { ...stepProof, approved: true }), { code: 'HUMAN_APPROVAL_REQUIRED' });
    await confirm('test.execute.confirmStep', stepProof);
    await waitFor(active.runId, 'PASS');
    for (const runId of passives) await waitFor(runId, 'PASS');
    assert.equal(datagrams.length, 1, 'passive judges must never emit a datagram');
    assert.equal(datagrams[0].toString('hex').toUpperCase(), publication.frozen_steps[0].compiled_commands[0].wire_hex);
    assert.equal((await invoke('test.record.get', { runId: active.runId })).status, 'OK');
    const beforeDelete = (await invoke('test.record.list', { limit: 20 })).records as Array<{ runId: string }>;
    assert.equal(beforeDelete.length, 4);
    const delSingle = await invoke('test.record.delete', { runId: passives[0] });
    assert.deepEqual(delSingle.deleted, [passives[0]]);
    const delBatch = await invoke('test.record.delete', { runIds: passives.slice(1) });
    assert.deepEqual(delBatch.deleted, passives.slice(1));
    const afterDelete = (await invoke('test.record.list', { limit: 20 })).records as Array<{ runId: string }>;
    assert.deepEqual(afterDelete.map(r => r.runId), [active.runId]);
  } finally {
    try { socket.close(); } catch { /* Binding may have failed. */ }
    await f.dispose();
  }
});
