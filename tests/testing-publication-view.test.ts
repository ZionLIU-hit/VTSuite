import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { binState, capturedView, payloadChanges, withNotes, saveNote } from '../packages/vtsuite-testing/src/publication-view.js';
import { TestingService } from '../packages/vtsuite-testing/src/service.js';
import { makeStep, makeSpecification, type Publication } from '../packages/vtsuite-testing-ui/src/model.js';
import { binIssues, binReferences } from '../packages/vtsuite-testing-ui/src/bin-diagnostics.js';
import { quickVersions, versionTitle } from '../packages/vtsuite-testing-ui/src/version-picker.js';
import { Review } from '../packages/vtsuite-testing-ui/src/review.js';
import type { NativeModelScope } from '../packages/vtsuite-runtime-host/src/access.js';

const summary = { specification_id: 'case', publication_revision: 3, snapshot_sha256: '1'.repeat(64), source_spec_sha256: '2'.repeat(64) };
const steps = ['first','second'].map(name => ({ ...makeStep('COMMAND'), step_name: name,
  payload: { command_source: 'bin', bin_resource_id: resourceId('a','lost.bin') } }));
const original = { ...summary, specification: { ...makeSpecification('m','sample'), specification_id: 'case', steps }, frozen_steps: [] };
async function sample(run: (scope: NativeModelScope, folder: string) => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vt-history-'));
  const folder = path.join(root, '.vtsuite', 'testing', 'publications', 'case');
  try {
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder,'rev-3.json'), JSON.stringify(original));
    await run({ modelId:'m', rootPath:root, actor:{kind:'ui'}, sources: [
      { id:'a', absolutePath:root, type:'directory', resourceKind:'command_library', modelId:'m', category:'cmd', displayName:'bins' },
    ] }, folder);
  } finally { await rm(root,{recursive:true,force:true}); }
}

test('binState returns valid, missing and out-of-scope outcomes together without scanning other files', () => sample(async scope => {
  await writeFile(path.join(scope.rootPath!,'one.bin'), Buffer.from([1,2]));
  const ids = [resourceId('a','lost.bin'), resourceId('a','one.bin'),resourceId('b','../fake.bin'),resourceId('b','gone.bin')];
  const result = await binState(scope, [...ids, ids[0]], new AbortController().signal);
  assert.deepEqual(result.files.map(f => f.id), ids);
  assert.equal(result.files[0].missing,true);
  assert.equal(result.files[1].size,2);
  assert.ok(result.files[2].error && result.files[3].error);
}));

test('specification checks keep original IDs after consolidating four command batches, and still detect real loss', () => sample(async scope => {
  const root = scope.rootPath!, master = path.join(root, '主控导出');
  const origins: Record<string, string> = {}, ids: string[] = [];
  const signal = new AbortController().signal;
  for (let i = 0; i < 4; ++i) {
    const batch = 'VTC-SW-00000000000' + i, child = '设备' + i + '/通用.BIN';
    origins[child] = batch;
    ids.push(resourceId('a', batch + '/' + child));
    await mkdir(path.dirname(path.join(master, child)), { recursive: true });
    await writeFile(path.join(master, child), Buffer.alloc(i + 1));
  }
  const manifest = path.join(master, '.vtc-master.json');
  await writeFile(manifest, JSON.stringify({ schemaVersion: 1, origins }));
  const service = Object.create(TestingService.prototype);
  service.access = { forModel: async () => scope };
  const check = () => service.forModel('m', 'test.publish.binState', { ids }, signal) as ReturnType<typeof binState>;
  const result = await check();
  assert.deepEqual(result.files.map(f => f.id), ids);
  assert.deepEqual(result.files.map(f => f.size), [1, 2, 3, 4]);
  assert.ok(result.files.every(f => !f.error && !f.missing && f.name === '通用.BIN'));
  await rm(path.join(master, '设备1/通用.BIN'));
  await mkdir(path.join(root, origins['设备2/通用.BIN']));
  const changed = (await check()).files;
  assert.deepEqual(changed.map(f => !!f.missing), [false, true, true, false]);
  await writeFile(manifest, JSON.stringify({ schemaVersion: 1, origins: { '../fake.bin': origins['设备0/通用.BIN'] } }));
  const invalid = (await check()).files[0];
  assert.ok(invalid.error && !invalid.missing);
  await assert.rejects(binState(scope, ids, AbortSignal.abort()), { name: 'AbortError' });
}));

test('only an explicit read-only view may fall back to a verified historical snapshot', () => sample(async scope => {
  const service = Object.create(TestingService.prototype);
  service.access = { forModel: async () => scope };
  service.request = async (_scope: unknown, method: string) => {
    if (method === 'test.publish.list') return { status:'OK',publications:[summary] };
    throw Error('文件缺失');
  };
  const request = (args: object) => service.forModel('m','test.publish.get',args,new AbortController().signal);
  const args = {specificationId:'case',publicationRevision:3};
  await assert.rejects(request(args),/文件缺失/);
  assert.equal((await request({...args,viewOnly:true})).publication.read_only_snapshot,true);
  await assert.rejects(request({...args,publicationRevision:4,viewOnly:true}),/文件缺失/);
  await assert.rejects(capturedView(scope,{...summary,snapshot_sha256:'other'},'fail'));
  await assert.rejects(capturedView({...scope,modelId:'other'},summary,'fail'));
  await assert.rejects(capturedView(scope,{...summary,specification_id:'../case'},'fail'));
}));

test('version notes survive reload, detect concurrent edits, never mutate or renumber snapshots', () => sample(async (scope,folder) => {
  const note = {label:'联试基线',gitRef:'v1.1',pinned:true};
  await saveNote(scope,summary,note);
  await assert.rejects(saveNote(scope,summary,note),/其他窗口/);
  const [row] = await withNotes(scope,'case',[summary]);
  assert.deepEqual(row.versionNote,note);
  await saveNote(scope,summary,{...note,previous:note,pinned:false});
  assert.deepEqual((await withNotes(scope,'case',[summary]))[0].versionNote,{...note,pinned:false});
  assert.deepEqual(JSON.parse(await readFile(path.join(folder,'rev-3.json'),'utf8')),original);
}));
test('publication deletion is UI-only, drops just its own note and never retries a committed removal', () => sample(async (scope, folder) => {
  const note = { label: '旧版', gitRef: 'v1', pinned: true };
  const other = { ...summary, publication_revision: 4, snapshot_sha256: '7'.repeat(64) };
  await writeFile(path.join(folder, 'rev-4.json'), JSON.stringify(other));
  await saveNote(scope, summary, note);
  await saveNote(scope, other, note);
  const args = { specificationId: 'case', publicationRevision: 3, expectedSnapshotSha256: summary.snapshot_sha256 };
  const signal = new AbortController().signal;
  let attempts = 0, lastSerial = 0;
  const call = async (method: string, input: { scope: NativeModelScope }) => {
    attempts++;
    assert.equal(method, 'test.publish.delete');
    const { accessSerial } = input.scope;
    assert.ok(typeof accessSerial === 'number' && Number.isSafeInteger(accessSerial) && accessSerial > lastSerial);
    lastSerial = accessSerial;
    assert.deepEqual(input, { ...args, modelId: 'm', scope: { accessSerial, modelId: 'm', rootPath: scope.rootPath,
      actor: { kind: 'ui' }, sources: [] } });
    if (attempts === 1) throw new Error('In use');
    await rm(path.join(folder, 'rev-3.json'));
    return { status: 'OK', deleted: true };
  };
  const runtime = { call, acquire: async () => () => {} };
  const library = {catalog: {load: async () => ({models:[{id:'m',rootPath:scope.rootPath}], sources:[]})}};
  const service = new TestingService(runtime as any, library as any);
  const remove = (): Promise<Record<string, unknown>> => service.forModel('m', 'test.publish.delete',
    { ...args, scope:{actor:{kind:'agent'}, accessSerial:-1}, modelId:'untrusted' }, signal);
  await assert.rejects(service.forAgent('test.publish.delete', args, 'agent', signal), {code:'TEST_METHOD_DENIED'});
  await assert.rejects(remove(), /In use/);
  assert.deepEqual((await withNotes(scope, 'case', [summary]))[0].versionNote, note);
  assert.equal((await remove()).deleted, true);
  assert.deepEqual((await withNotes(scope, 'case', [summary, other])).map(row => row.versionNote), [null, note]);
  await assert.rejects(saveNote(scope, summary, note), /不可用/);
  await writeFile(path.join(folder, 'rev-3.json'), JSON.stringify(original));
  await writeFile(path.join(folder, 'version-notes.json.lock'), '');
  const committed = await remove();
  assert.equal(committed.deleted, true);
  assert.match(String(committed.noteWarning), /备注/);
  assert.equal(attempts, 3);
  await service.dispose();
}));

test('quick versions retain latest, pinned and selected rows, with a readable date and Git label',()=>{
  const rows = [4,3,2,1].map(n=>({...summary, publication_revision:n, published_at_utc:new Date(2026,11,12,11,4).toISOString(),
    versionNote:{label:'联试',gitRef:'v0.6',pinned:n===2}}));
  assert.deepEqual(quickVersions(rows,1).map(r=>r.publication_revision),[4,2,1]);
  assert.match(versionTitle(rows[0],true),/最新.*联试.*2026-12-12 11:04.*v0\.6/);
});
test('published review keeps all repeated missing references visible, disables execution and preserves step numbering',()=>{
  const publication: Publication = { ...original, read_only_snapshot:true,source_error:'已失效' };
  const file = { id:steps[0].payload.bin_resource_id, missing:true, name:'lost.bin' };
  const index = binIssues([],binReferences(steps),new Map([[file.id,{file}]]));
  const markup = renderToStaticMarkup(React.createElement(Review, {
    dirty:false, busy:false, publication, publications:[summary], resources:{bins:[],protocols:[],firmware:[],
      binDiagnostics:{...index,loading:false,refresh(){},fileStamp:'test'}},
    onAuthor(){}, onCheck(){}, onApprove(){},onSelectPublication(){},onLaunch(){},onExportDelivery(){},
  }));
  assert.match(markup,/原发布快照/);
  assert.match(markup,/仅看问题步骤（2）/);
  assert.match(markup,/first.*文件缺失.*second.*文件缺失/s);
  assert.match(markup,/disabled="">直接执行/);
  assert.match(markup,/disabled="" title="导出测试细则/);
});

test('only the changed physical branch gets a bounded payload comparison with the first byte offset', () => {
  const branch = (hex: string) => ({linked_bin_updates:['p2'],frozen_steps:[{compiled_branches:[{compiled_commands:[
    {physical_step_id:'p1',command_payload_hex:'0102'}, {physical_step_id:'p2',command_payload_hex:hex},
  ]}]}]});
  const notes = payloadChanges(branch('000102'),branch('00FF03' + '00'.repeat(600)));
  assert.deepEqual(Object.keys(notes),['p2']);
  assert.match(notes.p2,/3 → 603 字节.*第 2 字节.*01 02 → FF 03/);
  assert.ok(notes.p2.length < 100);
});
