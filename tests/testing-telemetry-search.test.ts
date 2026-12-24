import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { telemetryResults } from '../packages/vtsuite-testing-ui/src/telemetry-combo.js';
import { telemetryLabel, CriterionLine } from '../packages/vtsuite-testing-ui/src/telemetry-label.js';
import { bindPickedTelemetry, rebindTelemetry, telemetryAtom, telemetryIdentity } from '../packages/vtsuite-testing-ui/src/model.js';
import { RuleSummary, RowEditor } from '../packages/vtsuite-testing-ui/src/step-editor.js';

const shared = { id: 'ALT_9', name: '相对高度', variableName: 'radarAlt', aliases: ['测高'],
  packetBindings: [{ sourceId: '左机', packetId: 'A' }, { sourceId: '右机', packetId: 'B' }] };
const catalog = [...Array.from({ length: 6100 }, (_, i) => ({ id: 'ALT_9_' + i, name: '高度备份' + i })), shared];

test('lookup searches beyond 1000 entries before limiting and preserves the chosen packet', () => {
  const matches = telemetryResults(catalog, 'alt_9');
  assert.equal(matches.more, true);
  assert.equal(matches.rows.length, 50);
  assert.equal(matches.exact, undefined);
  assert.deepEqual(matches.rows.slice(0, 2).map(row => row.detail), ['左机 · A', '右机 · B']);
  for (const q of ['相对 高度', 'RadarALT', '测高', 'ALT_9']) {
    const { rows } = telemetryResults(catalog, q + ' 右机');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].original, shared);
    assert.deepEqual(telemetryIdentity(telemetryAtom(rows[0].definition)),
      { telemetryId: 'ALT_9', sourceId: '右机', packetId: 'B' });
  }
  assert.equal(telemetryResults(catalog, '高度备份6099').exact?.id, 'ALT_9_6099');
  assert.equal(telemetryResults(catalog, '无此遥测').rows.length, 0);
});

test('binding stores the name, keeps the ID in a secondary label and drops stale names on reassignment', () => {
  const picked = telemetryResults(catalog, '相对 右机').rows[0];
  const [atom] = bindPickedTelemetry([telemetryAtom({})], [picked.definition]);
  const restored = JSON.parse(JSON.stringify(atom));
  assert.deepEqual(telemetryLabel(restored, catalog), { primary: '相对高度', secondary: 'ALT_9 · 右机 · B' });
  const markup = renderToStaticMarkup(React.createElement(RowEditor.Provider, { value: { definitions: catalog, edit() {} } },
    React.createElement(RuleSummary, { atom: restored })));
  assert.match(markup, /相对高度<\/span><small class="vt-criterion-id">ALT_9 · 右机 · B/);
  const frozen = renderToStaticMarkup(React.createElement(CriterionLine, {
    group: { atoms: [restored] }, index: 0, text: 'ALT_9 = 0',
  }));
  assert.match(frozen, /相对高度 = 0 <small class="vt-criterion-id">ALT_9/);
  assert.equal(rebindTelemetry(atom, { telemetryId: 'other', sourceId: '', packetId: '' }).telemetry_name, undefined);
  assert.equal(telemetryLabel(telemetryAtom({ id: 'ALT_9' }), catalog).primary, 'ALT_9');
});
