import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MonitorController } from '../packages/vtsuite-monitoring/src/controller.js';
import { ProfileEditor } from '../packages/vtsuite-monitoring/src/editor.js';
import { newProfile, newRule, newCriterion } from '../packages/vtsuite-monitoring/src/model.js';

function render(start: string, end: string, counter = false) {
  const definition = {id:'A', name:'计数', dataType:'UInt8'};
  const profile = newProfile(), rule = newRule(definition);
  profile.groups[0].rules.push(rule);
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

test('interval reserves both condition rows without exposing inactive controls', () => {
  for (const start of ['IMMEDIATE','CONDITION']) {
    for (const end of ['SESSION_END','DURATION','CONDITION']) {
      const html = render(start,end);
      assert.equal(html.match(/class="vtsm-condition-row"/g)?.length, 2);
      assert.equal(html.includes('aria-label="编辑开始条件"'), start==='CONDITION');
      assert.equal(html.includes('aria-label="编辑结束条件"'), end==='CONDITION');
      assert.equal(html.includes('aria-label="时长"'), end==='DURATION');
      assert.equal(html.includes('class="vtsm-duration-space"'), end!=='DURATION');
    }
  }
});

test('increment editor retains the target without the inline baseline note', () => {
  const html = render('IMMEDIATE','SESSION_END',true);
  assert.match(html,/aria-label="增加次数"[^>]*value="19"/);
  assert.doesNotMatch(html,/按位宽回绕|有效原码起算|无基线时/);
});
