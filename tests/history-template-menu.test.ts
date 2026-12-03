import assert from 'node:assert/strict';
import test from 'node:test';
import { HistoryController, monitoringTemplateReferences, queryTemplateDocument, type HistoryVariable } from '../packages/vtsuite-history/src/controller.js';
import type { HistoryCall } from '../packages/vtsuite-history/src/remote.js';

const variable = (sourceId: string, id: string, name = id): HistoryVariable => ({
  id, telemetryId: id, name, sourceId, sourceType: 'native',
});

test('VTM query template files map ids into current archive variables and keep unresolved entries visible', () => {
  const controller = new HistoryController(async () => ({ status: 'OK' }));
  try {
    const first = variable('archive-A', 'TM001', '温度');
    const second = variable('archive-A', 'TM002', '压力');
    controller.patch({ variables: [first, second], selectedSourceIds: ['archive-A'] });
    const result = controller.applyQueryTemplate({
      type: 'history_query', telemetry_ids: ['TM001', 'TM002', 'MISSING'],
      value_mode: 'both', sampling: 'second', time_basis: 'receive',
    });

    assert.equal(result.imported, 3);
    assert.deepEqual(controller.getSnapshot().selectedVariables.map(item => item.id), ['TM001', 'TM002', 'MISSING']);
    assert.deepEqual(controller.getSnapshot().selectedVariables.slice(0, 2), [first, second]);
    assert.equal(controller.getSnapshot().draftValueMode, 'both');
    assert.equal(controller.getSnapshot().sampling, 'second');
    assert.equal(controller.getSnapshot().variableResolutionIssues.length, 1);
    assert.throws(() => controller.applyQueryTemplate({ telemetry_ids: ['TM001'] }), /不是 VTM 历史查询模板/);
  } finally { controller.dispose(); }
});

test('VTM query template mapping never merges duplicate telemetry ids from different archives', () => {
  const controller = new HistoryController(async () => ({ status: 'OK' }));
  try {
    controller.patch({ variables: [variable('archive-A', 'TM001'), variable('archive-B', 'TM001')] });
    controller.applyQueryTemplate({ type: 'history_query', telemetry_ids: ['TM001'] });

    assert.equal(controller.getSnapshot().selectedVariables.length, 1);
    assert.equal(controller.getSnapshot().selectedVariables[0]?.sourceId, '');
    assert.match(controller.getSnapshot().variableResolutionIssues[0] ?? '', /多个匹配项/);
  } finally { controller.dispose(); }
});

test('VTSuite query template round-trip keeps same-ID references from separate sources', async () => {
  let queryValueMode: string | undefined;
  const controller = new HistoryController(async (operation, args) => {
    if (operation === 'query.open') {
      queryValueMode = String(args.valueMode);
      return { status: 'OK', queryId: 'query-1', fromNs: String(args.fromNs), toNs: String(args.toNs), sourceIds: args.sourceIds, columns: [], rows: [] };
    }
    return { status: 'OK' };
  });
  try {
    const references = [variable('archive-A', 'TM001', '重复遥测'), variable('archive-B', 'TM001', '重复遥测')];
    const document = queryTemplateDocument(references, 'engineering', 'second');
    assert.deepEqual(document.telemetry_ids, ['TM001']);
    assert.equal(document.value_mode, 'decoded');
    assert.equal((document.vtsuite_variables as HistoryVariable[]).length, 2);

    controller.patch({ variables: references, selectedSourceIds: ['archive-A', 'archive-B'] });
    controller.applyQueryTemplate(document);
    assert.deepEqual(controller.getSnapshot().selectedVariables, references);
    assert.equal(controller.getSnapshot().draftValueMode, 'engineering');
    assert.equal(controller.getSnapshot().sampling, 'second');

    await controller.openQuery();
    assert.equal(queryValueMode, 'engineering');
  } finally { controller.dispose(); }
});

test('monitor template import extracts unique direct and calculated telemetry references', () => {
  const references = monitoringTemplateReferences({ profile: { groups: [{
    rules: [{
      judgement_interval: { start: { criteria: [{ telemetry_id: 'TM001', telemetry_name: '温度' }] } },
      assertion: { criteria: [
        { telemetry_id: 'TM001', telemetry_name: '温度' },
        { calculation: { telemetry_ids: ['TM002', 'TM003'] } },
      ] },
    }],
  }] } });

  assert.deepEqual(references, [
    { id: 'TM001', name: '温度', unit: undefined },
    { id: 'TM002', name: '', unit: undefined },
    { id: 'TM003', name: '', unit: undefined },
  ]);
});

test('monitor template import keeps ambiguous archive ids unresolved even when one match is already selected', () => {
  const controller = new HistoryController(async () => ({ status: 'OK' }));
  try {
    const selected = variable('archive-A', 'TM001');
    controller.patch({ variables: [selected, variable('archive-B', 'TM001')], selectedVariables: [selected] });
    const result = controller.appendTemplateVariables([{ id: 'TM001' }]);

    assert.equal(result.added, 1);
    assert.equal(controller.getSnapshot().selectedVariables.length, 2);
    assert.equal(controller.getSnapshot().selectedVariables[1]?.sourceId, '');
    assert.match(controller.getSnapshot().variableResolutionIssues[0] ?? '', /多个匹配项/);
  } finally { controller.dispose(); }
});

test('local history template management keeps twenty existing templates through save, load, and delete', async () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
  const oldStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
  const controller = new HistoryController(async (operation, args) => {
    if (operation === 'sources.list') return { status: 'OK', sources: [{ id: 'archive-A' }] };
    if (operation === 'variables.list') return { status: 'OK', variables: [variable(String(args.sourceId), 'TM1')] };
    return { status: 'OK' };
  }, 'model-1');
  try {
    controller.patch({ templates: Array.from({ length: 20 }, (_, index) => ({
      name: `模板 ${index + 1}`, sourceType: 'native', variables: [variable('archive-A', `TM${index + 1}`)],
      sampling: 'raw', valueMode: 'engineering' as const,
    })) });
    controller.saveTemplate('新模板');
    controller.patch({ templates: [] });
    controller.restoreTemplates();
    assert.equal(controller.getSnapshot().templates.length, 21);
    assert.equal(controller.getSnapshot().templates[0]?.name, '模板 1');

    await controller.loadTemplate(0);
    assert.equal(controller.getSnapshot().selectedVariables[0]?.id, 'TM1');
    controller.removeTemplate(0);
    assert.equal(controller.getSnapshot().templates.length, 20);
    controller.patch({ templates: [] });
    controller.restoreTemplates();
    assert.equal(controller.getSnapshot().templates.length, 20);
    assert.equal(controller.getSnapshot().templates.some(item => item.name === '模板 1'), false);
  } finally {
    controller.dispose();
    if (oldStorage) Object.defineProperty(globalThis, 'localStorage', oldStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});

