import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MonitorController } from '../packages/vtsuite-monitoring/src/controller.js';
import { ProfileEditor } from '../packages/vtsuite-monitoring/src/editor.js';
import { newProfile, newRule, newCriterion } from '../packages/vtsuite-monitoring/src/model.js';

function render(start: string, end: string, counter = false, mode = 'CHECK_ONCE') {
  const definition = {id:'A', name:'计数', dataType:'UInt8'};
  const profile = newProfile(), rule = newRule(definition);
  profile.groups[0].rules.push(rule);
  rule.judgement_interval.requirement = mode;
  rule.judgement_interval.start.type = start;
  rule.judgement_interval.end.type = end;
  const controller = new MonitorController(async () => { throw Error('unexpected call'); });
  const criterion = counter ? {index:0, which:'assertion', ruleId:rule.rule_id,
    value:{...newCriterion(definition), op:'counter_increment', increment:19, target_configured:true, value_source:'RAW'}} : undefined;
  controller.patch({editor:{profile, selected:rule.rule_id, criterion}});
  return renderToStaticMarkup(React.createElement(ProfileEditor, {
    controller, state:controller.getSnapshot(),
    picker:{definitions:()=>[definition], browse(){ throw Error('unexpected picker'); }},
  }));
}

test('combined schedule only exposes active condition controls', () => {
  for (const start of ['IMMEDIATE','CONDITION']) {
    for (const end of ['SESSION_END','DURATION','CONDITION']) {
      const html = render(start,end);
      assert.equal(html.match(/class="vtsm-condition-row"/g)?.length, 2);
      assert.equal(html.includes('aria-label="编辑开始条件"'), start==='CONDITION');
      assert.equal(html.includes('aria-label="编辑结束条件"'), end==='CONDITION');
      assert.equal(html.includes('aria-label="时长"'), end==='DURATION');
      assert.equal(html.match(/class="vtsm-boundary-slot"/g)?.length, 2);
      assert.equal(html.match(/class="vtsm-interval-line\b[^"]*"/g)?.length, 2);
      assert.equal(html.match(/class="vtsm-time-line\b[^"]*"/g)?.length, 1);
      assert.match(html, /aria-label="开始".*aria-label="结束".*时间约束.*进入窗口.*数据有效期.*判读内容/s);
    }
  }
});

test('increment editor retains the target without the inline baseline note', () => {
  const html = render('IMMEDIATE','SESSION_END',true);
  assert.match(html,/aria-label="增加次数"[^>]*value="19"/);
  assert.doesNotMatch(html,/按位宽回绕|有效原码起算|无基线时/);
});

test('monitor profile and embedded rules share the compact timing and criteria layout', () => {
  const hold = render('IMMEDIATE','SESSION_END',false,'HOLD');
  assert.match(hold, /启用此规则.*关闭监视准则编辑器.*基本信息.*判读时机与约束/s);
  assert.match(hold, /结束.*进入窗口.*数据有效期.*异常确认.*恢复确认/s);
  assert.doesNotMatch(hold, /连续满足|时长|vtsm-rule-cards/);
  assert.match(hold, /判读内容.*组合逻辑.*编辑.*复制.*上移.*下移.*删除.*vtsm-actions-divider.*新增判据.*遥测变量/s);
  const reach = render('IMMEDIATE','DURATION',false,'REACH');
  assert.match(reach, /时长.*连续满足/s);
  assert.doesNotMatch(reach, /异常确认|恢复确认/);
  const changes = render('IMMEDIATE','SESSION_END',false,'RECORD_CHANGES');
  assert.doesNotMatch(changes, /数据有效期|异常处理|组合逻辑/);
  assert.match(changes, /变化记录/);
});
