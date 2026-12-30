import {binLinkRows,rebindBins} from '../packages/vtsuite-testing-ui/src/bin-links.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import {makeSpecification} from '../packages/vtsuite-testing-ui/src/model.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { binIssues, binReferences, flagPublishedUpdates, knownBinRows, readBinStates, resolveBinRows } from '../packages/vtsuite-testing-ui/src/bin-diagnostics.js';
import { type Call, makeStep } from '../packages/vtsuite-testing-ui/src/model.js';
import { StepEditor } from '../packages/vtsuite-testing-ui/src/step-editor.js';
import type { TcRead } from '../packages/vtsuite-testing-ui/src/command-fields.js';

const signal = new AbortController().signal;
const payload = { command_source: 'bin', bin_resource_id: 'bin-a' };
const step = { ...makeStep('COMMAND'), payload };
const branch = { ...makeStep('CONDITIONAL_SINGLE'), payload: { conditional_branches: [
  { branch_id: 'left', payload }, { branch_id: 'right', payload },
] } };
const file = { id: 'bin-a', name: 'A.bin', size: 123, mtimeMs: 42 };
const describe: TcRead = async (method, args) => {
  assert.equal(method, 'tc.bin.describe');
  return { resourceId: args.resourceId, status: 'OK', state: 'REGISTERED',
    metadata: { commandName: '姿态初始化', commandCode: 'BZ2001', targetType: 'standard' }, file };
};
const render = (rows: Awaited<ReturnType<typeof resolveBinRows>>, view = step as ReturnType<typeof makeStep>) =>
  renderToStaticMarkup(React.createElement(StepEditor, { step: view, definitions: [], update() {},
    resources: { protocols: [], firmware: [], bins: [], binDiagnostics: {
      ...binIssues(binReferences([view]), [], rows), loading: false, refresh() {}, fileStamp: 'before',
    } } }));

test('registered BIN outside the workset keeps its name and original reference without warning or loading', async () => {
  const opened = new Map();
  const rows = await resolveBinRows([file], opened, new Map(), describe, signal);
  const html = render(rows);
  assert.match(html, /BZ2001 姿态初始化/);
  assert.doesNotMatch(html, /未在遥控工作集中加载|重新检查|引用异常|文件缺失/);
  assert.equal(opened.size, 0);
  assert.equal(step.payload.bin_resource_id, file.id);
});

test('missing BIN marks every referencing step and branch, then clears when restored', async () => {
  const refs = binReferences([step, branch, { ...makeStep('COMMAND'), payload: { physical_commands: [payload, payload] } }]);
  assert.equal(refs.length, 4);
  const rows = await resolveBinRows([{ ...file, missing: true, error: '文件缺失' }], new Map(), new Map(),
    async () => assert.fail('missing files need no per-file call'), signal);
  const result = binIssues(refs, [], rows);
  assert.equal(result.byStep.size, 3);
  assert.deepEqual(result.byStep.get(branch.step_id)?.map(item => item.branchId), ['left', 'right']);
  assert.match(render(rows, branch), /<summary>分支 1.*A.bin.*文件缺失.*<summary>分支 2.*A.bin.*文件缺失/s);
  const restored = await resolveBinRows([file], new Map(), rows, describe, signal);
  assert.equal(binIssues(refs, [], restored).byStep.size, 0);
});

test('a changed physical BIN is highlighted only on the matching release branch and never on a different draft', async () => {
  const compiled = { step_id: branch.step_id, compiled_branches: [
    { branch_id: 'left', compiled_commands: [{ physical_step_id: 'left-1', dependency: { bin_resource_id: file.id } }] },
    { branch_id: 'right', compiled_commands: [{ physical_step_id: 'right-1', dependency: { bin_resource_id: file.id } }] },
  ] };
  const release = binReferences([branch], [compiled], ['right-1']);
  const rows = await resolveBinRows([file], new Map(), new Map(), describe, signal);
  const result = binIssues(binReferences([branch]), release, rows);
  assert.equal(result.byStep.size, 0);
  const annotated = binIssues(flagPublishedUpdates(binReferences([branch]), release), release, rows);
  assert.deepEqual(annotated.byStep.get(branch.step_id)?.map(item => item.branchId), ['right']);
  assert.equal(result.byId.get(file.id)?.issue, undefined);
  assert.deepEqual(result.releaseByStep.get(branch.step_id)?.map(item => [item.branchId, item.kind]), [['right', 'changed']]);
});

test('workset rows are reused, file changes notify until a fresh preflight, other descriptions stay cached', async () => {
  const opened = new Map([[file.id, { id: file.id, label: '已加载' }]]);
  let calls = 0;
  const read: TcRead = (...args) => { calls++; return describe(...args); };
  const files = [file, { ...file, id: 'other' }];
  const rows = await resolveBinRows(files, opened, new Map(), read, signal);
  assert.equal(calls, 1);
  files[0] = { ...file, mtimeMs: 101 };
  const next = await resolveBinRows(files, opened, rows, read, signal);
  assert.equal(calls, 1);
  assert.equal(binIssues(binReferences([step]), [], next).byId.get(file.id)?.issue?.kind, 'changed');
  const checked = await resolveBinRows(files, opened, next, read, signal, false, true);
  assert.equal(binIssues(binReferences([step]), [], checked).byStep.size, 0);
  assert.equal(calls, 1);
});

test('batch state lookup and bounded metadata reads isolate failures and stop after cancellation', async () => {
  const ids = Array.from({ length: 602 }, (_, i) => String(i));
  const batch: number[] = [];
  const call = (async (method: string, { ids }: { ids: string[] }) => {
    assert.equal(method, 'test.publish.binState');
    batch.push(ids.length);
    if (batch.length === 2) throw Error('暂时无法读取');
    return { files: ids.map(id => ({ id, name: id + '.bin' })) };
  }) as Call;
  const files = await readBinStates(ids, call, signal);
  assert.deepEqual(batch, [300, 300, 2]);
  assert.equal(files.length, 602);
  assert.equal(files[304].error, '暂时无法读取');
  assert.equal(files[601].name, '601.bin');
  let inFlight = 0, highest = 0;
  await resolveBinRows(files.slice(0, 6), new Map(), new Map(), async (...args) => {
    highest = Math.max(highest, ++inFlight);
    await new Promise(resolve => setImmediate(resolve));
    inFlight--;
    return describe(...args);
  }, signal);
  assert.equal(highest, 3);
  await assert.rejects(readBinStates(ids, call, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(batch.length, 3);
});

test('captured-only review can diagnose a second changed BIN without writing a verification event', async () => {
  const refs = binReferences([], [{ step_id: 'step', compiled_commands: [
    { physical_step_id: 'a', dependency: { bin_resource_id: file.id, bin_sha256: 'original' } },
    { physical_step_id: 'b', dependency: { bin_resource_id: 'gone', bin_sha256: 'other' } },
  ] }]);
  const expected = new Map(refs.map(ref => [ref.id, ref.hash!]));
  const files = [file, { id: 'gone', name: 'B.bin', missing: true }];
  const opened = new Map([[file.id, { id: file.id, label: '已加载' }]]);
  const calls: string[] = [];
  const read: TcRead = async (method, args) => {
    calls.push(method);
    assert.deepEqual(args, { resourceId: file.id, offset: 0, length: 1, expectedVersion: 'original' });
    throw Error('BIN 已变化。');
  };
  const rows = await resolveBinRows(files, opened, new Map(), read, signal, false, false, expected);
  const result = binIssues(binReferences([step]), refs, rows);
  assert.equal(result.byStep.size, 0);
  assert.deepEqual(result.releaseByStep.get('step')?.map(item => [item.kind, item.label]), [['error', 'A.bin'], ['missing', 'B.bin']]);
  assert.match(result.releaseByStep.get('step')![0].message, /BIN 已变化/);
  await resolveBinRows(files, opened, rows, read, signal, false, false, expected);
  assert.deepEqual(calls, ['tc.bin.read']);
});

test('live release names avoid per-file metadata RPCs without becoming draft candidates', async () => {
  const catalog = [{ id: 'bin-b', label: '其他工作集指令' }];
  const refs = binReferences([], [{ step_id: 'step', compiled_commands: [
    { command_name: '原指令', dependency: { bin_resource_id: file.id } },
  ] }]);
  const known = knownBinRows(catalog, [], refs);
  const rows = await resolveBinRows([file], known, new Map(), async () => assert.fail('no extra browse requests'), signal);
  assert.equal(rows.get(file.id)?.row?.label, '原指令');
  assert.equal(catalog.length, 1);
  const editing = knownBinRows(catalog, binReferences([step]), refs);
  assert.equal(editing.has(file.id), false);
  const live = await resolveBinRows([file], editing, rows, describe, signal);
  assert.equal(live.get(file.id)?.row?.label, 'BZ2001 姿态初始化');
});

test('BIN matching prefers relative paths, leaves filename collisions and unrelated payloads alone',()=>{
  const old=resourceId('external','A/复位.bin'),other=resourceId('external','C/复位.bin');
  const bins=['A/复位.bin','B/复位.bin'].map(path=>({id:resourceId('local',path),label:path}));
  const spec={...makeSpecification('local'),steps:[
    {...step,payload:{...payload,bin_resource_id:old,physical_commands:[{...payload,bin_resource_id:other}]}},
    {...branch,payload:{conditional_branches:[{branch_id:'left',payload:{...payload,bin_resource_id:old}},
      {branch_id:'right',payload:{command_source:'protocol_command',command_id:old}}]}}
  ]};
  const rows=binLinkRows(spec,bins);
  assert.deepEqual(rows[0].candidates,[bins[0]]);
  assert.deepEqual(rows[1].candidates,bins);
  const result=rebindBins(spec,new Map([[old,bins[0].id]]));
  const branches=result.steps[1].payload!.conditional_branches!;
  assert.equal(branches[0].payload?.bin_resource_id,bins[0].id);
  assert.equal(branches[1].payload?.command_id,old);
  assert.equal(result.steps[0].payload?.physical_commands?.[0].bin_resource_id,other);
});
