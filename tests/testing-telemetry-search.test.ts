import { criterionTelemetryOptions } from '../packages/vtsuite-library-ui/src/telemetry-options.js';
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

test('judgment and step searches hide source hashes, keep readable aliases and preserve exact bindings', () => {
  const sourceId = 'ff80ee11-1234-1234-1234-000000000000', packetId = '80'.repeat(32);
  const aliases = [sourceId + '/T7', sourceId.replaceAll('-', '_') + '.T7', packetId, '测高'];
  const field = { id: 'T7', name: '高度', variableName: 'radarAlt', sourceId, packetId, aliases };
  const fields = [field, { id: 'T80', name: '速度' }, { id: 'T801', name: '帧校验和' },
    { id: '__vtm_source_1_80__T9', name: '姿态', originalId: 'T9' },
    { id: '80'.repeat(32), name: '推力', originalId: 'T8' }];
  for (const options of [criterionTelemetryOptions, (rows: typeof fields, term: string) => telemetryResults(rows, term).rows]) {
    assert.deepEqual(options(fields, '80').map(row => row.id), ['T80']);
    assert.deepEqual(options(fields, 'T801').map(row => row.id), ['T801']);
    assert.deepEqual(options(fields, '校验和').map(row => row.id), ['T801']);
    assert.deepEqual(options(fields, '姿态').map(row => row.id), ['T9']);
    assert.deepEqual(options(fields, '推力').map(row => row.id), ['T8']);
    const [match] = options(fields, '测高 RADAR');
    assert.equal(match.id, 'T7');
    assert.doesNotMatch(match.detail, /ff80|8080|__vtm/);
    assert.deepEqual(telemetryIdentity(telemetryAtom(match.definition)), {telemetryId:'T7',sourceId,packetId});
  }
  const [option] = criterionTelemetryOptions(fields, 'RadarALT');
  assert.equal(option.definition, field);
  assert.equal(option.detail, 'radarAlt');
});
