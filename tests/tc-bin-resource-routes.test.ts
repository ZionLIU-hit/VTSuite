import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { TelecommandService } from '../packages/vtsuite-telecommand/src/service.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { loadBinFiles, initialCommandRoute } from '../packages/vtsuite-testing-ui/src/command-options.js';
import { pendingBin } from '../packages/vtsuite-telecommand-ui/src/pending.js';

const signal = new AbortController().signal;
const modelId = 'model', node = 'VXWORKBB', sha256 = 'a'.repeat(64);
const interfaceId = 'aeb41645-373d-4786-a49d-4c129d9a46b7';
const id = resourceId('bins','01/校时.bin');
const doc = { schemaVersion: 1, modelId, bindings: { [id]: { node, sha256, interfaceId } } };
const base = { vtcNode:node, catalogHash:sha256, sourceCommandId:'SW_1234', payloadSemantics:'command_payload',
  vtcControl:{node,function_id:221,interface_id:3,unit_id:2,split_994:true} };

async function fixture(t: test.TestContext) {
  const rootPath = await mkdtemp(path.join(os.tmpdir(), 'tc-bin-routes-'));
  t.after(() => rm(rootPath, {recursive:true, force:true}));
  const dir = path.join(rootPath, '.vtsuite'), file = path.join(dir, 'bin-resource-routes.json');
  await mkdir(dir);
  const metadata: Record<string, any> = {...base};
  const calls: any[] = [];
  const runtime = {
    status: () => ({state:'READY'}),
    async call(method: string, input: any) {
      calls.push({method,input});
      const row = {resourceId:id, name:'校时.bin', metadata};
      if (method === 'tc.bin.list') {
        const offset = input.offset ?? 0, count = Math.min(input.limit, 501-offset);
        const items = Array.from({length:count}, (_,i) => i+offset === 500 ? row :
          {...row,resourceId:resourceId('bins',i+offset+'/校时.bin')});
        return {status:'OK',items,total:501,nextOffset:offset+count<501 ? offset+count : null};
      }
      if (method === 'tc.bin.edit.open') return {status:'OK',resourceId:id,node,defaultInterfaceId:'',payloadHash:sha256};
      return {status:'OK',...row,file:{size:48,name:'校时.bin'},payloadHash:sha256};
    },
  };
  const library = {catalog:{load:async () => ({models:[{id:modelId,rootPath}],sources:[
    {id:'bins',modelId,resourceKind:'command_library',absolutePath:path.join(rootPath,'指令'),type:'directory'},
  ]})}};
  const service = new TelecommandService(runtime as never,library as never,{} as never);
  const request = (method:string) => service.forModel(method,{modelId,resourceId:id},signal) as Promise<any>;
  const options = () => loadBinFiles((method,args) => service.forModel(method,{...args,modelId},signal));
  return {dir,file,rootPath,metadata,service,calls,request,options};
}

test('BIN resource routes reach paged authoring, catalog, editor and pending without changing native state',async t => {
  const f = await fixture(t);
  assert.equal((await f.options()).length,501);
  assert.equal(f.calls[0].input.authoringSummary,true);
  await writeFile(f.file,JSON.stringify(doc));
  const options = await f.options();
  assert.equal(options.length,501);
  assert.deepEqual(f.calls.slice(1).map(c=>[c.input.offset,c.input.limit]),[[0,500],[500,500]]);
  assert.equal(options[500].defaultInterfaceId,interfaceId);
  assert.equal(options[0].defaultInterfaceId,undefined);
  const list = await f.service.forModel('tc.bin.list',{modelId,offset:500,limit:10},signal) as any;
  assert.equal(list.items[0].metadata.defaultInterfaceId,interfaceId);
  assert.equal((await f.request('tc.bin.describe')).metadata.defaultInterfaceId,interfaceId);
  assert.equal(pendingBin(modelId,id,await f.request('tc.bin.verify')).defaultInterfaceId,interfaceId);
  const scope = await f.service.access.forModel(modelId,signal);
  const edit = await f.service.editCatalogForOperator('open',scope,{resourceId:id},signal);
  assert.equal(edit.defaultInterfaceId,interfaceId);
  assert.equal(f.metadata.defaultInterfaceId,undefined);
  f.metadata.defaultInterfaceId='explicit';
  assert.equal((await f.request('tc.bin.verify')).metadata.defaultInterfaceId,'explicit');
});

test('content or control mismatches keep a blocked binding instead of selecting another route',async t => {
  const f=await fixture(t);
  await writeFile(f.file,JSON.stringify(doc));
  for(const change of [{catalogHash:'b'.repeat(64)},{vtcNode:'VXWORK'},{vtcNode:undefined},{editConflict:true}]) {
    Object.assign(f.metadata,base,change);
    const row = (await f.options())[500];
    assert.notEqual(row.defaultInterfaceId,interfaceId);
    assert.ok(row.defaultInterfaceId);
    const route = initialCommandRoute(row,[{interfaceId,controlNode:row.vtcNode,enabled:true,standardEnvelope:'sunwise_control'}]);
    assert.equal(route.interface_id,row.defaultInterfaceId);
  }
});

test('malformed or foreign model route files fail closed', async t => {
  const f=await fixture(t);
  for (const text of ['{',JSON.stringify({...doc,modelId:'another'}),JSON.stringify({...doc,bindings:{[id]:{node}}})]) {
    await writeFile(f.file,text);
    await assert.rejects(f.request('tc.bin.verify'),{code:'INVALID_BIN_RESOURCE_ROUTES'});
  }
  await rm(f.file);
  await mkdir(f.file);
  await assert.rejects(f.request('tc.bin.verify'),{code:'INVALID_BIN_RESOURCE_ROUTES'});
  assert.equal(f.calls.length,0);
});

test('a redirected private directory is rejected before the native call',async t => {
  const f=await fixture(t);
  await rm(f.dir,{recursive:true});
  const redirected=path.join(f.rootPath,'redirected');
  await mkdir(redirected);
  try { await symlink(redirected,f.dir,'junction'); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EPERM') return t.skip('Cannot create junctions in this environment');
    throw e;
  }
  await assert.rejects(f.request('tc.bin.describe'),{code:'INVALID_BIN_RESOURCE_ROUTES'});
  assert.equal(f.calls.length,0);
});
