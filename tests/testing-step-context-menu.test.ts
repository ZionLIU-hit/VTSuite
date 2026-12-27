import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { StepContextMenu } from '../packages/vtsuite-testing-ui/src/step-context-menu.js';
import { Authoring } from '../packages/vtsuite-testing-ui/src/authoring.js';
import { makeSpecification, makeStep, withSteps } from '../packages/vtsuite-testing-ui/src/model.js';

function renderMenu(index: number, count: number) {
  return renderToStaticMarkup(React.createElement(StepContextMenu, {
    target: { stepId: 'id', trigger: {} as HTMLButtonElement, x: 0, y: 0 },
    index, count, insertAt() {}, duplicate() {}, remove() {}, reorder() {}, close() {},
  }));
}

test('authoring exposes step menus on the row buttons without rendering a menu per row', () => {
  const steps = [makeStep('TEXT'), makeStep('TEXT')];
  const html = renderToStaticMarkup(React.createElement(Authoring, {
    specification: withSteps(makeSpecification('model', 'demo'), steps),
    selection: steps[1].step_id, dirty: false, busy: false, definitions: [],
    resources: { protocols: [], bins: [], firmware: [] }, loadMonitoringProfiles: async () => [],
    onUpdate() {}, onSave() {}, onNew() {}, onImport() {}, onReview() {}, onRemove() {},
  }));
  assert.equal((html.match(/class="vt-test-step-select"[^>]*aria-haspopup="menu"/g) ?? []).length, 2);
  assert.equal((html.match(/class="vt-test-step-select"[^>]*aria-pressed="true"/g) ?? []).length, 1);
  assert.equal((html.match(/class="vt-test-step-select"[^>]*aria-pressed="false"/g) ?? []).length, 1);
  assert.match(html, /aria-current="step"[^>]*>[^]*?vt-test-step-index">2</);
  assert.doesNotMatch(html, /vt-test-step-menu/);
});

test('step menu exposes insert, clone, move and delete with correct sequence boundaries', () => {
  const first = renderMenu(0, 2), last = renderMenu(1, 2), only = renderMenu(0, 1);
  assert.match(first, /在上方新增步骤.*在下方新增步骤.*复制步骤.*上移步骤.*下移步骤.*删除步骤/s);
  assert.match(first, /disabled="">上移步骤/);
  assert.doesNotMatch(first, /disabled="">下移步骤/);
  assert.match(last, /disabled="">下移步骤/);
  assert.doesNotMatch(last, /disabled="">上移步骤/);
  assert.equal((only.match(/disabled=""/g) ?? []).length, 2);
});

test('multi-row menu reports the affected count and uses group boundaries even on the first row', () => {
  const html = renderToStaticMarkup(React.createElement(StepContextMenu, {
    target: { stepId: 'first', trigger: {} as HTMLButtonElement, x: 0, y: 0 },
    index: 0, count: 3, selectedCount: 2, canMoveUp: true, canMoveDown: true,
    insertAt() {}, duplicate() {}, remove() {}, reorder() {}, close() {},
  }));
  assert.match(html, /复制 2 个步骤.*上移 2 个步骤.*下移 2 个步骤.*删除 2 个步骤/s);
  assert.doesNotMatch(html, /disabled=""/);
});
