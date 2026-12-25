import assert from 'node:assert/strict';
import test from 'node:test';
import { isJsonSpecFile, parseJsonSpecification } from '../packages/vtsuite-testing-ui/src/json-import.js';

test('imports native vtspec JSON as a fresh DRAFT without overwriting ID or revision', () => {
  assert.equal(isJsonSpecFile('demo.vtspec.json'), true);
  assert.equal(isJsonSpecFile('demo.JSON'), true);
  assert.equal(isJsonSpecFile('demo.xlsx'), false);

  const raw = JSON.stringify({
    schema_version: '2.0',
    specification_id: 'old-spec-id',
    name: '原细则',
    model_id: 'other-model',
    version: '2.3',
    folder: '旧目录',
    review_status: 'APPROVED',
    revision: 'old-rev',
    updated_at_utc: '2026-12-01T00:00:00Z',
    steps: [
      {
        step_id: 'step-1',
        sequence: 5,
        step_kind: 'COMMAND',
        step_name: '发令一',
        payload: { command_source: 'protocol_command', command_id: 'TC01' },
      },
      {
        step_id: 'step-1',
        sequence: 9,
        step_kind: 'VERDICT',
        step_name: '判读',
        expectation: { atoms: [{ kind: 'STRUCTURED', telemetry_ref: 'TM1', op: 'equal', value: 1 }] },
      },
    ],
  });

  const preview = parseJsonSpecification('\uFEFF' + raw, 'demo.vtspec.json', 'model-a', '导入副本');
  assert.equal(preview.draft.name, '导入副本');
  assert.equal(preview.draft.model_id, 'model-a');
  assert.equal(preview.draft.review_status, 'DRAFT');
  assert.equal(preview.draft.version, '2.3');
  assert.notEqual(preview.draft.specification_id, 'old-spec-id');
  assert.equal('revision' in preview.draft, false);
  assert.equal('updated_at_utc' in preview.draft, false);
  assert.equal('folder' in preview.draft, false);
  assert.equal(preview.draft.steps.length, 2);
  assert.equal(preview.draft.steps[0].sequence, 1);
  assert.equal(preview.draft.steps[1].sequence, 2);
  assert.notEqual(preview.draft.steps[0].step_id, preview.draft.steps[1].step_id);
  assert.match(preview.notice, /来源型号与当前型号不同/);
  assert.equal(preview.rows[0].note, 'TC01');
  assert.equal(preview.rows[1].note, '1 条判据');
});

test('imports publication snapshot preferring source_specification', () => {
  const snapshot = JSON.stringify({
    publication_revision: 3,
    source_specification: {
      name: '源细则',
      model_id: 'model-a',
      steps: [{ step_id: 's1', step_kind: 'TEXT', step_name: '说明', description: '原始说明' }],
    },
    specification: {
      name: '展开版',
      steps: [{ step_id: 'x1', step_kind: 'TEXT', step_name: '已展开' }],
    },
  });

  const preview = parseJsonSpecification(snapshot, 'snap.json', 'model-a');
  assert.equal(preview.draft.name, '源细则');
  assert.equal(preview.draft.steps[0].step_name, '说明');
  assert.match(preview.notice, /发布快照/);
});

test('rejects invalid JSON or malformed steps cleanly', () => {
  assert.throws(() => parseJsonSpecification('{bad', 'a.json', 'm'), /JSON 解析失败/);
  assert.throws(() => parseJsonSpecification('[]', 'a.json', 'm'), /根元素应为对象/);
  assert.throws(() => parseJsonSpecification('{}', 'a.json', 'm'), /缺少 steps/);
  assert.throws(
    () => parseJsonSpecification(JSON.stringify({ steps: [{ step_kind: 'NOPE' }] }), 'a.json', 'm'),
    /步型无效/,
  );
});
