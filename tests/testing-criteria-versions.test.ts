import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TestingController } from '../packages/vtsuite-testing-ui/src/controller.js';
import { ExpectationEditor, RowEditor } from '../packages/vtsuite-testing-ui/src/step-editor.js';
import { rebindTelemetry, switchValueSource, telemetryAtom, type Publication } from '../packages/vtsuite-testing-ui/src/model.js';
import { CriterionTarget } from '../packages/vtsuite-monitoring/src/editor.js';
import { newCriterion, normalizeCriterion } from '../packages/vtsuite-monitoring/src/model.js';

const status = { id: 'S', name: '开关状态', dataType: 'Enum', enumMapping: { '0': '关', '1': '开' } };

test('equal presents a single operator and identifies enum codes across editors', () => {
  const criterion = normalizeCriterion({ ...newCriterion(status), op: 'equal', _input_value: '0' }, false, status, [status]);
  assert.equal(criterion.op, 'enum_equal');
  assert.equal(criterion.value, 0);
  const target = renderToStaticMarkup(React.createElement(CriterionTarget, {
    value: '0', mapping: status.enumMapping, onChange() {},
  }));
  assert.match(target, /0 · 关/);
  const atom = { ...telemetryAtom(status), op: 'enum_equal', value: 0, enum_label: '关' };
  const html = renderToStaticMarkup(React.createElement(RowEditor.Provider,
    { value: { editing: { group: 'assert', index: 0 }, edit() {} } },
    React.createElement(ExpectationEditor, { expectation: { atoms: [atom] }, groupKey: 'assert',
      update() {}, definitions: [status] })));
  assert.doesNotMatch(html, /[=] 枚举|value="enum_equal"/);
  assert.match(html, /value="equal" selected="">=/);
  assert.match(html, /value="0" selected="">0 · 关/);
  assert.match(html, /1 · 开/);
  assert.equal(switchValueSource(atom, 'RAW').op, 'equal');
  assert.equal(rebindTelemetry(atom, { telemetryId: 'T', packetId: '', sourceId: '' }).enum_label, undefined);
});

function fixture(reject = false) {
  const rows: Publication[] = [3,2,1].map(n => ({ specification_id: 'A', publication_revision: n, snapshot_sha256: 'snapshot-' + n }));
  const other = { ...rows[1], specification_id: 'B' };
  const calls: string[] = [];
  const c = new TestingController(async (_, method, args) => {
    if (method === 'test.spec.list') return { specifications: [] };
    if (method === 'test.publish.list') return { publications: [...rows, other] };
    calls.push(method);
    if (method === 'test.publish.get') return { publication: rows[0] };
    assert.equal(method, 'test.publish.delete');
    assert.deepEqual(args, {specificationId:'A',publicationRevision:2,expectedSnapshotSha256:'snapshot-2'});
    if (reject) throw new Error('仍被引用');
    return { deleted: true };
  }, async () => ({}));
  c.selectModel('test');
  c.patch({ publications: rows, publication: rows[1], catalogPublications: [...rows, other] });
  return {c,rows,other,calls};
}
test('removing an older release verifies its snapshot, keeps other specifications and switches the viewer', async () => {
  const {c,rows,other,calls} = fixture();
  await c.deleteVersion(rows[1]);
  assert.deepEqual(calls,['test.publish.get','test.publish.delete']);
  assert.equal(c.getSnapshot().publication,rows[0]);
  assert.deepEqual(c.getSnapshot().publications,[rows[0],rows[2]]);
  assert.deepEqual(c.getSnapshot().catalogPublications,[rows[0],rows[2],other]);
});
test('latest, stale and referenced releases cannot be silently removed', async () => {
  const {c,rows,calls} = fixture(true);
  await c.deleteVersion(rows[0]);
  await c.deleteVersion({...rows[1], snapshot_sha256:'stale'});
  assert.equal(calls.length,0);
  await c.deleteVersion(rows[1]);
  assert.match(c.getSnapshot().error ?? '', /仍被引用/);
  assert.equal(c.getSnapshot().publication,rows[1]);
  assert.deepEqual(c.getSnapshot().publications,rows);
});
