import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Authoring } from '../packages/vtsuite-testing-ui/src/authoring.js';
import { makeSpecification, makeStep, withSteps } from '../packages/vtsuite-testing-ui/src/model.js';

function renderEditor(count: number, showMonitor = false) {
  return renderToStaticMarkup(React.createElement(Authoring, {
    specification: withSteps(makeSpecification('model', 'test'), Array.from({ length: count }, () => makeStep('TEXT'))),
    dirty: false, busy: true, definitions: [], showMonitor,
    resources: { protocols: [], bins: [], firmware: [] }, loadMonitoringProfiles: async () => [],
    onUpdate() {}, onSave() {}, onNew() {}, onImport() {}, onReview() {}, onRemove() {},
  }));
}

test('authoring leaves the log outside the step navigator, pinned library, and disabled editor', () => {
  for (const showMonitor of [false, true]) {
    const html = renderEditor(2, showMonitor);
    assert.match(html, /data-has-detail="true"/);
    assert.match(html, /vt-test-step-column.*vt-test-step-rows.*<div class="vt-test-editor-pane"><fieldset class="vt-test-step-config"/s);
    assert.doesNotMatch(html, /vte-panel|vte-space/);
  }
});

test('a new draft has a full width list without a separate event log in the blank inspector', () => {
  const html = renderEditor(0);
  assert.match(html, /data-has-detail="false"/);
  assert.match(html, /vt-test-empty-list/);
  assert.doesNotMatch(html, /vt-test-step-config|vte-panel|vte-space/);
});
