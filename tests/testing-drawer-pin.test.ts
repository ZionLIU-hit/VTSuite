import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Authoring } from '../packages/vtsuite-testing-ui/src/authoring.js';
import { makeSpecification } from '../packages/vtsuite-testing-ui/src/model.js';

test('command drawer restores the local pin on entry without opening the specification list', () => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const render = (name: string) => renderToStaticMarkup(React.createElement(Authoring, {
    specification: makeSpecification('model', name), dirty: false, busy: false, definitions: [],
    resources: { protocols: [], bins: [], firmware: [] }, loadMonitoringProfiles: async () => [],
    onSave() {}, onNew() {}, onReview() {}, onImport() {}, onRemove() {}, onUpdate() {},
  }));
  try {
    let pinned = false;
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
      getItem(key: string) { return pinned && key === 'vtsuite.testing.command-drawer.pinned' ? '1' : null; },
    } });
    assert.doesNotMatch(render('初始'), /class="vt-command-drawer"/);
    pinned = true;
    for (const name of ['细则甲', '细则乙']) {
      const html = render(name);
      assert.match(html, /vt-test-list-toggle" aria-expanded="false".*vt-command-toggle" aria-expanded="true"/s);
      assert.match(html, /class="vt-drawer-pin" aria-pressed="true" aria-label="固定指令库" title="取消固定指令库"/);
    }
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new Error('denied'); } });
    assert.doesNotMatch(render('禁止存储'), /class="vt-command-drawer"/);
  } finally {
    if (saved) Object.defineProperty(globalThis, 'localStorage', saved);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});
