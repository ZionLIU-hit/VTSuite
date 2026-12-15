import assert from 'node:assert/strict';
import test from 'node:test';
import { previewVtcInterfaces, readVtcPreview } from '../packages/vtsuite-library-ui/src/vtc-interface-preview.js';
import { VtcComparison, newInterface } from '../packages/vtsuite-library-ui/src/communication-settings.js';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const platform = { standard_host: '127.0.0.1', standard_port: 50123, dynamics_host: '127.0.0.1', dynamics_port: 50124 };
const fixture = {
  soft: platform, hard: { ...platform, wrap_standard: true, wrap_dynamics: true },
  main_control: { host: '', port: 0, secret: 'never-export' },
  agent_api: { secret: 'never-export' },
  legacy_main_control_endpoints: Object.fromEntries(['VXWORKBB', 'VXWORK', 'VXWORKB', 'VXWORKC'].map((id, i) =>
    [id, { host: '127.0.0.1', port: 51000 + i, password: 'never-export' }])),
};

test('VTC config is reduced to platform and shared endpoints, preserving empty main control', () => {
  const rows = previewVtcInterfaces(JSON.stringify(fixture));
  assert.equal(rows.length, 9);
  assert.deepEqual(rows.slice(0, 5).map(r => r.format), ['raw', 'raw', 'eb65', 'sunwise_dynamics', 'zlq_eb90']);
  assert.equal(rows.filter(r => r.format === 'sunwise_control').length, 4);
  assert.doesNotMatch(JSON.stringify(rows), /never-export|agent_api|secret|password/);
  const route = { ...newInterface('custom', 'a'), host: platform.standard_host, port: platform.standard_port };
  const html = renderToStaticMarkup(React.createElement(VtcComparison, { endpoints: rows, routes: [route] }));
  for (const text of ['未设置', '不支持此封装', '仅完整报文', '地址与封装一致', '封装不同', '停用']) assert.ok(html.includes(text), text);
});

test('reject invalid endpoints and non-config selections', async () => {
  assert.throws(() => previewVtcInterfaces(JSON.stringify({ ...fixture, main_control: { host: 'invalid', port: 65536 } })));
  assert.deepEqual(await readVtcPreview(''), { status: 'OK' });
  assert.equal((await readVtcPreview('another.json')).status, 'INVALID_ARGUMENT');
});
