import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FirmwareGroup } from '../packages/vtsuite-library-ui/src/firmware-group.js';
import { uiResourceId, type UiSource } from '../packages/vtsuite-library-ui/src/remote.js';

test('firmware group has one current row across source changes and hides inactive paths by default', () => {
  const sources = ['a', 'b'].map(id => ({ id, sourceId:id, status:'OK', type:'file', modelId:'m', exists:true,
    displayName:id + '.out', absolutePath:'D:/different/' + id + '/' + id + '.out', tags:[], category:'固件与符号' } as UiSource));
  for (const id of ['a', 'b']) {
    const status = { status:'OK', resourceId:uiResourceId(id), symbolCount:8, parseState:'NOT_LOADED' };
    const html = renderToStaticMarkup(createElement(FirmwareGroup, { sources, status, busy:false, collapsed:false,
      toggle() {}, pick() {}, select() {}, locate() {}, remove() {}, menu() {} }));
    const [active, others] = html.split('<details');
    assert.equal((active.match(/<article/g) ?? []).length, 1);
    assert.match(active, /当前固件/);
    assert.ok(active.includes(id + '.out'));
    assert.ok(!active.includes((id === 'a' ? 'b' : 'a') + '.out'));
    assert.ok(!others.split('>')[0].includes('open'));
    assert.ok(others.includes('替换当前固件'));
  }
});
