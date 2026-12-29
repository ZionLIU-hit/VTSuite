import assert from 'node:assert/strict';
import test from 'node:test';
import {
  aiBadgeText,
  aiItemOf,
  markAiItemReviewed,
  markAllAiReviewed,
  summarizeAiProvenance,
} from '../packages/vtsuite-core/src/testing/ai-provenance.js';
import { parseJsonSpecification } from '../packages/vtsuite-testing-ui/src/json-import.js';
import { historyDecodedText } from '../packages/vtsuite-history/src/history-readings.js';

test('parseJsonSpecification folds v5 review.notes into ai_provenance without losing evidence', () => {
  const v5Review = {
    specification: {
      schema_version: '2.0',
      specification_id: 'ai-landing-001',
      name: '着陆故障测试细则',
      model_id: 'old-model',
      version: '0.1',
      review_status: 'DRAFT',
      phases: [{ phase_id: 'phase-1', name: '动力下降', kind: 'PHASE' }],
      steps: [
        {
          step_id: 'step-fault-1',
          sequence: 1,
          step_kind: 'COMMAND',
          step_name: '注入主发动机推力为0',
          phase_id: 'phase-1',
          dispatch: { mode: 'IMMEDIATE' },
          payload: { command_source: 'protocol_command', command_id: 'CMD_THRUST_0', parameters: {} },
        },
      ],
      monitoring_snapshot: {
        profile: {
          document_type: 'vtm.monitoring-profile',
          schema_version: '1.0',
          profile_id: 'p1',
          name: '过程判读',
          version: '1.0',
          groups: [{ group_id: 'g1', name: '动力下降', rules: [{ rule_id: 'rule-1', name: '姿态监视' }] }],
        },
      },
    },
    review: {
      notes: {
        $: { source: '着陆细则.docx', location: '概述', reason: '新增故障分支', pending: '', blocking: false },
        'phase-1': { source: '着陆细则.docx', location: '阶段2', reason: '复用阶段', pending: '', blocking: false },
        'step-fault-1': { source: 'GNC_Fault.c', location: 'L142', reason: '推力置零注入', pending: '核对接口ID', blocking: true },
        'rule-1': { source: '判读表.docx', location: '行12', reason: '故障后姿态限幅', pending: '', blocking: false },
      },
    },
  };

  const preview = parseJsonSpecification(JSON.stringify(v5Review), 'landing.review.json', 'target-model');
  const summary = summarizeAiProvenance(preview.draft);
  assert.equal(summary.total, 4);
  assert.equal(summary.unreviewed, 4);
  assert.equal(summary.blockingUnreviewed, 1);
  assert.deepEqual(summary.blockingKeys, ['step-fault-1']);
  assert.equal(summary.generator, 'offline-ai');
  assert.match(preview.notice, /保留全部 AI 生成依据与待核对项/);
  assert.match(preview.notice, /阻断 1 项/);

  const stepItem = aiItemOf(preview.draft, 'step-fault-1');
  assert.equal(stepItem?.source, 'GNC_Fault.c');
  assert.equal(stepItem?.pending, '核对接口ID');
  assert.equal(stepItem?.blocking, true);
  assert.equal(aiBadgeText(stepItem!), 'AI');

  const afterOne = markAiItemReviewed(preview.draft, 'step-fault-1', true);
  assert.equal(summarizeAiProvenance(afterOne).blockingUnreviewed, 0);
  assert.equal(summarizeAiProvenance(afterOne).unreviewed, 3);
  assert.equal(aiBadgeText(aiItemOf(afterOne, 'step-fault-1')!), 'AI·已核');

  const afterAll = markAllAiReviewed(afterOne);
  assert.equal(summarizeAiProvenance(afterAll).unreviewed, 0);
  assert.equal(summarizeAiProvenance(afterAll).total, 4);
});

test('historyDecodedText shows enum lookup meaning alongside decoded value without double-wrapping', () => {
  assert.equal(historyDecodedText({ raw: '1', engineering: '1', display: '开机' }), '开机（1）');
  assert.equal(historyDecodedText({ raw_value: '2', engineering_value: '2', enum_text: '待机' }), '待机（2）');
  assert.equal(historyDecodedText({ raw: '1', engineering: '1', display: '开机（1）' }), '开机（1）');
  assert.equal(historyDecodedText({ raw: '100', engineering: '12.5', display: '12.5' }), '12.5');
  assert.equal(historyDecodedText({ raw: '0', engineering: '0', display: '' }), '0');
});
