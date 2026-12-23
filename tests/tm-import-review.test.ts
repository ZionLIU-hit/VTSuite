import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ImportFooter, ImportReviewTabs } from '../packages/vtsuite-telemetry-ui/src/import-review.js';
import type { TelemetryController, TmState } from '../packages/vtsuite-telemetry-ui/src/controller.js';

test('import review exposes counts and makes mapping conditional on the source and offset', () => {
  const options = { panel:'table' as const, onSelect() {}, count:145, packetOnly:false,
    mapping:true, offsetError:true, errors:1, warnings:2 };
  const html = renderToStaticMarkup(createElement(ImportReviewTabs, options));
  assert.match(html, /145/);
  assert.match(html, /disabled=""[^>]*>来源映射/);
  assert.match(html, /1 错误/);
  assert.doesNotMatch(renderToStaticMarkup(createElement(ImportReviewTabs, {...options, mapping:false})), /来源映射/);
});

test('fixed footer respects warning acknowledgement, packet name, and destination', () => {
  const render = (accepted: boolean, packetImport?: object) => renderToStaticMarkup(createElement(ImportFooter, {
    controller: {} as TelemetryController, state: {editor: {definitions: [], packetImport, importDraft: {
      warningReviewRequired: true, warningTotal: 2, warningReviewAccepted: accepted,
    }}} as unknown as TmState,
  }));
  assert.match(render(false), /disabled="">确认导入/);
  assert.doesNotMatch(render(true), /disabled=""/);
  assert.match(render(true, {name:' '}), /请输入新分包名称/);
  assert.match(render(true, {packetId:'p1', replace:true}), /替换分包草稿/);
});
