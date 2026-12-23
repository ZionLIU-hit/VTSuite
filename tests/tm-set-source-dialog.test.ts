import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { TelemetryController } from '../packages/vtsuite-telemetry-ui/src/controller.js';
import { ReplaceSetSourceDialog, SetSourceDialog, SourceImpactCheck } from '../packages/vtsuite-telemetry-ui/src/set-source-dialog.js';

const controller = {} as TelemetryController;
const state = { busy: '' };
const modal = { kind: 'replace-set-source', resourceId: 'set-id', setName: '已登记协议集',
  sourceName: '当前分系统', originalFilename: '星上遥测.json', telemetryCount: 100 };
const noop = () => {};
const nextPath = 'D:/型号库/' + '长目录/'.repeat(24) + '新版.json';
const render = (changes?: Record<string, unknown>, path = 'file-id') => {
  const sourceReplacement = changes && { added: [], modified: [], deleted: [], conflicts: [],
    affectedReferences: [], receiverChannels: [], ...changes };
  return renderToStaticMarkup(createElement(ReplaceSetSourceDialog, {
  controller, state, modal, path, protocolSourceId: 'source-id',
  ordinaryProtocols: [{ resourceId: 'file-id', telemetryName: '新分系统', file: { path: nextPath } }],
  sourceFileToken: '', selectedSourceName: '', setSourceFileToken: noop, setSelectedSourceName: noop,
  setPath: noop, pickAddSetSource: async () => {}, setSourceReplacement: noop,
  setAcknowledgeSourceImpact: noop,
  sourceReplacement,
  })) + (sourceReplacement ? renderToStaticMarkup(createElement(SourceImpactCheck, {
    preview: sourceReplacement, acknowledged: false, disabled: false, onAcknowledge: noop,
  })) : '');
};

test('source management keeps operations visible for the last row, without a clipped popup', () => {
  const html = renderToStaticMarkup(createElement(SetSourceDialog, {
    state, controller, modal: { ...modal, kind: 'set-source' }, close: noop, removeProtocolSetSource: async () => {},
    packetSources: Array.from({ length: 9 }, (_, i) => ({ sourceId: 'source-' + i,
      groupName: '分系统 ' + i, originalFilename: '仪器' + i + '.json', telemetryCount: 11 })),
  }));
  assert.match(html, /搜索协议来源/);
  assert.match(html, /分系统 8.*仪器8.json.*11 项.*编辑.*替换来源.*重命名.*导出.*移除/);
});

test('replacement shows the selected file and the current source without authorizing a write', () => {
  assert.match(render(undefined, ''), /disabled="".*预览替换影响/);
  const html = render();
  assert.match(html, /已登记协议集.*当前分系统.*100 项.*星上遥测.json.*新分系统/);
  assert.ok(html.includes(nextPath));
  assert.doesNotMatch(html, /type="checkbox"|确认替换来源/);
  assert.doesNotMatch(render({ modified: [{ id: 'A1', name: '角速度' }] }), /type="checkbox"/);
});

test('preview prioritizes ID conflicts, shows actual affected items and limits rendered row count', () => {
  const conflicts = [{ id: 'TM30', name: '冲突字段' }];
  const affectedReferences = Array.from({ length: 43 }, (_, i) => ({ page: '页面' + i, telemetryId: 'T' + i }));
  const receiverChannels = ['接收通道 A'];
  const html = render({ conflicts, affectedReferences, receiverChannels });
  assert.match(html, /重复 ID<b>1.*页面引用<b>43.*接收通道<b>1/);
  assert.match(html, /TM30.*冲突字段/);
  assert.match(html, /type="checkbox".*我已核对重复 ID、页面引用、接收通道/);
  const refs = render({ affectedReferences });
  assert.match(refs, /1–8 \/ 43.*下一页.*T7.*页面7/);
  assert.doesNotMatch(refs, /页面8/);
  assert.match(render({ receiverChannels }), /接收通道 A.*我已核对接收通道/);
});
