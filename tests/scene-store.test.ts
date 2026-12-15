import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {decodeResourceId} from '../packages/vtsuite-library/src/search/resources.js';
import type {NativeModelScope} from '../packages/vtsuite-runtime-host/src/access.js';
import {writeDynamicsWorkbook, type DynamicsRow} from '../packages/vtsuite-telecommand-ui/src/dynamics-workbook.js';
import {readSimulatorWorkbook, writeSimulatorWorkbook} from '../packages/vtsuite-telecommand-ui/src/simulator-workbook.js';
import {SceneStore, type ScenePart} from '../packages/vtsuite-telecommand-ui/src/scene-store.js';

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const row = (index: number, offset: number, group: string, value: string, type = 'BYTE'): DynamicsRow =>
  ({index, offset, group, value, name:'测试量', type, unit:'', note:'', options:[]});

async function fixture(t: TestContext, kind: 'dynamics' | 'obd') {
  const rootPath = await mkdtemp(path.join(tmpdir(), 'vt-scene-'));
  t.after(() => rm(rootPath, {force:true, recursive:true}));
  const absolutePath = path.join(rootPath, '指令');
  await mkdir(absolutePath);
  const scope: NativeModelScope = {modelId:'m', rootPath, actor:{kind:'ui'}, sources:[
    {absolutePath, id:'cmd', modelId:'m', type:'directory', category:'指令', displayName:'指令', resourceKind:'command_library'},
  ]};
  const file = path.join(rootPath, 'base.xlsx');
  const base = kind === 'dynamics'
    ? await writeDynamicsWorkbook({totalBytes:51000, rows:[row(1,0,'甲','2'), row(2,50999,'乙','7')]})
    : await writeSimulatorWorkbook({totalBytes:8, rows:[row(1,4,'模拟源','2','int16')], connection:{host:'localhost', port:'1234'}});
  await writeFile(file, base);
  const registered: {parts:ScenePart[]; target:string}[] = [];
  const signal = new AbortController().signal;
  let store = new SceneStore(), key: string | undefined;
  async function req(action: string, args: Record<string,unknown> = {}, files: string[] = []) {
    const result = await store.request(scope, {key, kind, name:'样例', action, ...args}, signal, async multiple => {
      if (files.length > 1) assert.ok(multiple);
      return files;
    }, async (parts, target) => { registered.push({parts,target}); });
    if (result.key) key = result.key;
    return result;
  }
  return {scope, absolutePath, base, file, req, registered, restart() { store = new SceneStore(); key = undefined; }};
}

for (const kind of ['dynamics','obd'] as const) {
  test(kind + ' stores an edited scenario, reloads, round-trips XLSX and registers the exact previewed bytes', async t => {
    const f = await fixture(t,kind);
    const {req} = f;
    assert.equal((await req('get')).empty, true);
    const loaded = await req('base',{},[f.file]);
    const before = await req('preview');
    const changes = [[0,'4']];
    const edited = await req('preview',{changes});
    assert.notEqual(edited.hash,before.hash);
    assert.equal(edited.count,kind === 'dynamics' ? 52 : 1);
    assert.equal(edited.bytes,kind === 'dynamics' ? 52560 : 38);
    await req('save',{changes});
    await assert.rejects(req('save',{changes}),/同名/);
    f.restart();
    const fresh = await req('get');
    assert.deepEqual(fresh.names,['样例']);
    await assert.rejects(req('restore',{key:loaded.key}),/已变化/);
    const restored = await req('restore');
    assert.equal(restored.rows[0].value,'4');
    assert.equal(restored.rows[0].base,'2');
    assert.equal((await req('preview')).hash,edited.hash);
    const full = await req('export');
    assert.notEqual((await req('export')).path,full.path);
    if (kind === 'obd') {
      const book = await readSimulatorWorkbook(await readFile(full.path));
      assert.deepEqual(book.connection,{host:'localhost',port:'1234'});
    }
    await req('restore',{name:''});
    assert.equal((await req('preview')).hash,before.hash);
    await req('merge',{},[full.path]);
    assert.equal((await req('preview')).hash,edited.hash);
    await assert.rejects(req('generate',{hash:before.hash}),/重新预览/);
    assert.equal(f.registered.length,0);
    assert.deepEqual(await readdir(f.absolutePath),[]);
    const result = await req('generate',{hash:edited.hash});
    assert.deepEqual(f.registered,[{target:kind === 'dynamics' ? 'dynamics' : 'standard',parts:result.parts}]);
    const chunks: Buffer[] = [];
    for (const [i,p] of f.registered[0].parts.entries()) {
      const [id,relative] = decodeResourceId(p.resourceId);
      assert.equal(id,'cmd');
      const bin = await readFile(path.join(f.absolutePath,relative));
      assert.equal(bin.length,p.size);
      assert.equal(sha(bin),p.hash);
      assert.equal(bin.readUInt32LE(10),edited.count);
      assert.equal(bin.readUInt32LE(14),i+1);
      if (i === 0) assert.equal(bin.subarray(0,48).toString('hex').toUpperCase(),edited.first);
      chunks.push(bin.subarray(26,-4));
    }
    assert.equal(chunks.length,edited.count);
    const payload = Buffer.concat(chunks);
    assert.equal(payload.length,edited.length);
    assert.equal(sha(payload),edited.hash);
    assert.equal(sha(await readFile(f.file)),sha(f.base));
    const first = path.join(result.path,'0001.bin');
    await writeFile(first,'conflict');
    await assert.rejects(req('generate',{hash:edited.hash}),/未覆盖/);
    assert.equal(f.registered.length,1);
    assert.equal(await readFile(first,'utf8'),'conflict');
  });
}

test('group merge preserves the other group, and failed imports leave the draft unchanged', async t => {
  const {req,file} = await fixture(t,'dynamics');
  await req('base',{},[file]);
  const a = await req('export',{group:'甲',changes:[[0,'8']]});
  const b = await req('export',{group:'乙',changes:[[1,'9']]});
  await assert.rejects(req('base',{},[a.path]),/完整底表/);
  await assert.rejects(req('merge',{group:'甲'},[b.path]),/分组/);
  const partial = await req('merge',{group:'甲'},[a.path]);
  assert.deepEqual(partial.rows.map((r:DynamicsRow)=>r.value),['8','7']);
  const merged = await req('merge',{},[a.path,b.path]);
  assert.deepEqual(merged.rows.map((r:DynamicsRow)=>r.value),['8','9']);
  const preview = await req('preview');
  await assert.rejects(req('merge',{},[file,'broken.txt']),/XLSX/);
  assert.equal((await req('preview')).hash,preview.hash);
});

test('reject unsafe scene names, invalid values, missing registrations and an altered base copy', async t => {
  const f = await fixture(t,'dynamics');
  await f.req('base',{},[f.file]);
  await assert.rejects(f.req('save',{name:'../escape'}),/场景名/);
  await assert.rejects(f.req('preview',{changes:[[0,'256']]}),/范围/);
  const preview = await f.req('preview');
  f.scope.sources = [];
  await assert.rejects(f.req('generate',{hash:preview.hash}),/登记/);
  await writeFile(path.join(f.scope.rootPath!,'.vtsuite','scenes','dynamics',sha(f.base)+'.xlsx'),'altered');
  f.restart();
  await assert.rejects(f.req('get'),/底表已改变/);
});
