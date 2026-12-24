import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSpecificationFromSimpleDraft } from '../packages/vtsuite-testing/src/draft-upsert.js';

test('trigger limits default to unlimited and stay separate from verdict deadlines', () => {
  const trigger = { telemetry: 'A', value: 1 };
  const build = (triggerTimeoutSeconds?: number) => buildSpecificationFromSimpleDraft('test', {
    name: '触发等待', steps: [{ name: '等待', trigger, triggerTimeoutSeconds, expect: trigger }],
  }).steps as Array<{ dispatch: { timeout_ms: number }; expectation: { timeout_ms: number } }>;
  assert.equal(build()[0].dispatch.timeout_ms, 0);
  assert.equal(build(0)[0].dispatch.timeout_ms, 0);
  assert.equal(build(0.25)[0].dispatch.timeout_ms, 250);
  assert.equal(build(15)[0].dispatch.timeout_ms, 15000);
  assert.equal(build(15)[0].expectation.timeout_ms, 0);
  assert.throws(() => build(-1), /触发条件等待上限/);
});

test('verdict limits preserve positive milliseconds, including values below one second', () => {
  const build = (timeoutSeconds?: number) => buildSpecificationFromSimpleDraft('test', {
    name: '结果判读', steps: [{ name: '判读', expect: { telemetry: 'A', value: 1 }, timeoutSeconds, stableSeconds: 0.05 }],
  }).steps as Array<{ expectation: { timeout_ms: number; stable_for_ms: number } }>;
  for (const [seconds, ms] of [[undefined, 0], [0, 0], [0.25, 250], [15, 15000]] as const) {
    const { expectation } = build(seconds)[0];
    assert.equal(expectation.timeout_ms, ms);
    assert.equal(expectation.stable_for_ms, 50);
  }
  for (const invalid of [-1, NaN, Infinity]) assert.throws(() => build(invalid), /结果判读时限/);
});

test('buildSpecificationFromSimpleDraft creates steps and inline process monitors in one call', () => {
  const spec = buildSpecificationFromSimpleDraft('model-1', {
    name: '快速开机着陆测试',
    steps: [
      {
        name: '系统初始化',
        command: { commandId: 'CMD_INIT', protocolResourceId: 'proto-1' },
        expect: { telemetry: 'TM_INIT_OK', op: '==', value: 1 },
        plot: 'always',
      },
      {
        name: '等待着陆',
        expect: { telemetry: 'TM_LAND_FLAG', op: '==', value: 2 },
        timeoutSeconds: 60,
        stableSeconds: 2,
      },
    ],
    monitors: [
      { name: '复位监视', telemetry: 'TM_RESET_CNT', op: '==', value: 0, onFail: 'ABORT_TEST' },
      { name: '母线电压', telemetry: 'TM_BUS_V', op: 'in', value: [27, 29], plot: 'on_fail' },
    ],
  });

  assert.equal(spec.schema_version, '2.0');
  assert.equal(spec.model_id, 'model-1');
  const steps = spec.steps as Array<Record<string, unknown>>;
  assert.equal(steps.length, 2);
  assert.equal(steps[0].step_kind, 'COMMAND');
  assert.equal(steps[1].step_kind, 'VERDICT');
  const snapshot = spec.monitoring_snapshot as Record<string, unknown>;
  const profile = snapshot.profile as Record<string, unknown>;
  assert.equal(profile.document_type, 'vtm.monitoring-profile');
  const groups = profile.groups as Array<{ rules: Array<Record<string, unknown>> }>;
  assert.equal(groups[0].rules.length, 2);
  assert.equal(groups[0].rules[0].alarm_action, 'ABORT_TEST');
});

test('buildSpecificationFromSimpleDraft supports monitor-only specs with zero steps and folder', () => {
  const spec = buildSpecificationFromSimpleDraft('model-2', {
    name: '纯过程监视',
    folder: '单机开关/电源',
    monitors: [{ name: '温度监视', telemetry: 'TM_TEMP', op: '<=', value: 55 }],
  });
  assert.equal((spec.steps as unknown[]).length, 0);
  assert.equal(spec.folder, '单机开关/电源');
  const snapshot = spec.monitoring_snapshot as Record<string, unknown>;
  assert.ok(snapshot.profile);
});
