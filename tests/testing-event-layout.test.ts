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
    eventLog: React.createElement('section', { className: 'vte-panel' }, '运行记录'),
  }));
}

test('the event log shares only the editor pane, outside disabled fields and the step navigator', () => {
  for (const showMonitor of [false, true]) {
    const html = renderEditor(2, showMonitor);
    assert.match(html, /data-has-detail="true"/);
    assert.match(html, /vt-test-step-column.*vt-test-step-rows.*<div class="vt-test-editor-pane"><fieldset class="vt-test-step-config".*<\/fieldset><section class="vte-panel">运行记录<\/section><\/div>/s);
    assert.equal(html.match(/运行记录/g)?.length, 1);
  }
});

test('a new draft has one full width list and one log without a blank inspector', () => {
  const html = renderEditor(0);
  assert.match(html, /data-has-detail="false"/);
  assert.match(html, /vt-test-empty-list.*<div class="vt-test-editor-pane"><section class="vte-panel">运行记录<\/section><\/div>/s);
  assert.doesNotMatch(html, /vt-test-step-config/);
});
