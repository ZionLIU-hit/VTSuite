import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SourcesWorkspace } from '../packages/vtsuite-telemetry-ui/src/sources-workspace.js';

test('connect and disconnect have independent action styles and preserve disabled states', () => {
  function render(loaded: boolean) {
    const state = loaded ? {protocol: {protocol: {documentType: 'vtm.protocol-set'}}} : {};
    return renderToStaticMarkup(React.createElement(SourcesWorkspace, {
      controller: {} as never, state:state as never, recordingLabel:() => '',
    }));
  }
  assert.match(render(false), /class="vtm-device-connect" disabled=/);
  assert.match(render(false), /class="vtm-device-disconnect" disabled=/);
  assert.match(render(true), /class="vtm-device-connect">连接设备/);
  assert.match(render(true), /class="vtm-device-disconnect" disabled=/);
});
