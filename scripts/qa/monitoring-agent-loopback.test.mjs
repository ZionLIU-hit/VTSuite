import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import test from 'node:test';
import { createAgentLoopbackReport, createMessagesServer, evaluateAgentPlanEvidence, LOOPBACK_MODEL, waitForSeedReport } from './monitoring-agent-loopback.mjs';

const post = (port, body) => fetch(`http://127.0.0.1:${port}/anthropic/v1/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-api-key': 'synthetic-loopback-test-key' },
  body: JSON.stringify(body),
});

test('loopback report schema initializes the finite command log used by cancel and mutations', () => {
  const report = createAgentLoopbackReport();
  assert.deepEqual(report.commands, []);
  assert.deepEqual(report.mutations, []);
  assert.deepEqual(report.pending, []);
});

test('loopback QA waits for the concurrent seed report to become READY', async () => {
  const directory=await mkdtemp(path.join(os.tmpdir(),'vtsuite-loopback-seed-'));
  const reportPath=path.join(directory,'report.json');
  try {
    await writeFile(reportPath,JSON.stringify({status:'STARTING',models:[]}));
    const ready=waitForSeedReport(reportPath,undefined,2000);
    setTimeout(()=>void writeFile(reportPath,JSON.stringify({status:'READY',models:[{id:'qa-model'}]})),75);
    const result=await ready;
    assert.equal(result.status,'READY');assert.equal(result.models[0].id,'qa-model');
  } finally {await rm(directory,{recursive:true,force:true});}
});

test('addition-only reuses the initial tool list and failed responses do not advance the loopback step', async () => {
  const plan = { id: 'addition-only-retry', model: { modelId: 'synthetic-model-A' }, toolAction: 'start', providerStep: 0 };
  const report = { providerRequests: [], loopbackProviderRequests: 0 };
  const server = createMessagesServer({ getPlan: () => plan, report, loopbackKey: 'synthetic-loopback-test-key', flush: async () => {} });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  try {
    const failedInitial = await post(port, { model: LOOPBACK_MODEL, tools: [] });
    await failedInitial.text();
    assert.equal(failedInitial.status, 400);
    assert.equal(plan.providerStep, 0, 'a rejected initial request must leave the same step available for retry');

    const first = await post(port, {
      model: LOOPBACK_MODEL,
      tools: [{ name: 'vtsuite_monitor_profiles' }, { name: 'vtsuite_monitor_start' }],
    });
    const firstBody = await first.text();
    assert.equal(first.status, 200);
    assert.match(firstBody, /vtsuite_monitor_profiles/);
    assert.equal(plan.providerStep, 1);

    // DeepSeek toolUpdate=addition-only omits unchanged tools from later requests.
    const action = await post(port, { model: LOOPBACK_MODEL });
    const actionBody = await action.text();
    assert.equal(action.status, 200, 'the captured action tool must be available when the second request omits tools');
    assert.match(actionBody, /vtsuite_monitor_start/);
    assert.equal(plan.providerStep, 2, 'a successful action response advances exactly once');
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
});

test('pause and stop tool responses use the active session captured from workspace.sessions', async () => {
  const plan = {
    id: 'session-bound-action', model: { modelId: 'synthetic-model-A' }, toolAction: 'pause',
    providerStep: 1, allowedToolNames: ['vtsuite_monitor_pause'], activeSessionId: 'synthetic-session-7',
  };
  const report = { providerRequests: [], loopbackProviderRequests: 0 };
  const server = createMessagesServer({ getPlan: () => plan, report, loopbackKey: 'synthetic-loopback-test-key', flush: async () => {} });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const response = await post(server.address().port, { model: LOOPBACK_MODEL });
    const body = await response.text();
    assert.equal(response.status, 200);
    assert.match(body, /"sessionId":"synthetic-session-7"/);
    assert.equal(plan.providerStep, 2);
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
});

test('AgentLoop plan cannot report SETTLED without both Tools results and the matching approval audit pair', () => {
  const plan = { profileCallId: 'profile-call', actionCallId: 'action-call', toolAction: 'start' };
  const profileOnly = [{ type: 'tool/result', data: { message: { toolCallId: 'profile-call', content: [{ type: 'text', text: '{"status":"OK"}' }] } } }];
  const missingAction = evaluateAgentPlanEvidence(profileOnly, plan);
  assert.equal(missingAction.status, 'FAIL');
  assert.ok(missingAction.missingEvidence.some(value => value.includes('vtsuite_monitor_start tool/result')));
  assert.ok(missingAction.missingEvidence.some(value => value.includes('approval/asked')));

  const complete = evaluateAgentPlanEvidence([
    ...profileOnly,
    { type: 'approval/asked', data: { id: 'approval-id', callId: 'action-call', toolName: 'vtsuite_monitor_start' } },
    { type: 'approval/decided', data: { id: 'approval-id', outcome: 'allowed-once' } },
    { type: 'tool/result', data: { message: { toolCallId: 'action-call', content: [{ type: 'text', text: '{"status":"OK"}' }] } } },
  ], plan);
  assert.equal(complete.status, 'SETTLED');
  assert.equal(complete.approvalOutcome, 'allowed-once');
  assert.deepEqual(complete.missingEvidence, []);
});

test('loopback responses route to the exact DSH session so two model plans cannot cross', async () => {
  const plans = new Map([
    ['session-A', { id: 'plan-A', model: { modelId: 'model-A' }, toolAction: 'start', providerStep: 0 }],
    ['session-B', { id: 'plan-B', model: { modelId: 'model-B' }, toolAction: 'stop', providerStep: 0 }],
  ]);
  const report = { providerRequests: [], loopbackProviderRequests: 0 };
  const server = createMessagesServer({ getPlan: request => plans.get(request.headers['x-deepseek-harness-session-id']), report, loopbackKey: 'synthetic-loopback-test-key', flush: async () => {} });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const [responseA, responseB] = await Promise.all([
      fetch(`http://127.0.0.1:${server.address().port}/anthropic/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'synthetic-loopback-test-key', 'x-deepseek-harness-session-id': 'session-A' }, body: JSON.stringify({ model: LOOPBACK_MODEL, tools: [{ name: 'vtsuite_monitor_profiles' }, { name: 'vtsuite_monitor_start' }] }) }),
      fetch(`http://127.0.0.1:${server.address().port}/anthropic/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'synthetic-loopback-test-key', 'x-deepseek-harness-session-id': 'session-B' }, body: JSON.stringify({ model: LOOPBACK_MODEL, tools: [{ name: 'vtsuite_monitor_profiles' }, { name: 'vtsuite_monitor_stop' }] }) }),
    ]);
    const [bodyA, bodyB] = await Promise.all([responseA.text(), responseB.text()]);
    assert.equal(responseA.status, 200);assert.equal(responseB.status, 200);
    assert.match(bodyA, /model-A/);assert.doesNotMatch(bodyA, /model-B/);
    assert.match(bodyB, /model-B/);assert.doesNotMatch(bodyB, /model-A/);
    assert.equal(plans.get('session-A').providerStep, 1);assert.equal(plans.get('session-B').providerStep, 1);
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
});
