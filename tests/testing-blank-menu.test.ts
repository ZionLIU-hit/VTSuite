import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Authoring } from '../packages/vtsuite-testing-ui/src/authoring.js';
import { StepContextMenu } from '../packages/vtsuite-testing-ui/src/step-context-menu.js';
import { makeSpecification, makeStep, withSteps } from '../packages/vtsuite-testing-ui/src/model.js';

function blankMenu(index: number, count: number) {
  return renderToStaticMarkup(React.createElement(StepContextMenu, {
    target: { blank: true, stepId: '', trigger: {} as HTMLElement, x: 1, y: 1 },
    index, count, close() {}, insertAt() {}, duplicate() {}, remove() {}, reorder() {},
  }));
}

test('blank area has insertion actions but no destructive row actions', () => {
  for (const html of [blankMenu(-1, 0), blankMenu(0, 2)]) {
    assert.match(html, /插入步骤.*添加发令步骤.*添加判读步骤.*添加条件分支.*引用细则.*添加跳转步骤/s);
    assert.doesNotMatch(html, /复制步骤|上移步骤|下移步骤|删除步骤/);
  }
  assert.match(blankMenu(0, 2), /在末尾插入步骤.*在选中步骤后插入/s);
  assert.doesNotMatch(blankMenu(1, 2), /在选中步骤后插入/);
  assert.doesNotMatch(blankMenu(-1, 0), /在选中步骤后插入/);
});

test('populated and empty lists expose the same keyboard-accessible menu surface', () => {
  for (const steps of [[], [makeStep('TEXT')]]) {
    const html = renderToStaticMarkup(React.createElement(Authoring, {
      specification: withSteps(makeSpecification('model', 'test'), steps),
      dirty: false, busy: false, definitions: [],
      resources: { protocols: [], bins: [], firmware: [] }, loadMonitoringProfiles: async () => [],
      onUpdate() {}, onSave() {}, onNew() {}, onImport() {}, onReview() {}, onRemove() {},
    }));
    assert.match(html, /class="vt-test-(?:step|empty)-list"[^>]*tabindex="0"[^>]*aria-haspopup="menu"/i);
    if (!steps.length) assert.match(html, /选择遥控指令.*添加判读步骤/s);
  }
});

test('authoring starts with both drawers closed and step controls outside the document bar', () => {
  for (const busy of [false, true]) {
    const html = renderToStaticMarkup(React.createElement(Authoring, {
      specification: withSteps(makeSpecification('model', 'test'), [makeStep('COMMAND'), makeStep('TEXT')]),
      dirty: true, busy, definitions: [],
      resources: { protocols: [], bins: [], firmware: [] }, loadMonitoringProfiles: async () => [],
      onUpdate() {}, onSave() {}, onNew() {}, onImport() {}, onReview() {}, onRemove() {},
    }));
    const [bar, workspace] = html.split('class="vt-test-author-workspace"');
    assert.match(bar, /vt-test-list-toggle" aria-expanded="false".*细则名称.*vt-command-toggle" aria-expanded="false".*监视规则.*文件.*保存草稿.*送审/s);
    assert.doesNotMatch(bar, /编辑步骤|插入步骤/);
    assert.doesNotMatch(workspace, /class="vt-command-drawer"/);
    const tools = workspace.split('class="vt-test-step-tools"')[1].split('</div>')[0];
    assert.match(tools, /插入步骤.*批量插入指令.*复制.*删除.*上移步骤.*下移步骤/s);
    assert.equal(tools.match(/disabled=""/g)?.length, busy ? 6 : 1);
    assert.match(workspace, /vt-test-step-column.*vt-test-step-tools.*vt-test-step-list.*vt-test-step-config/s);
  }
});
