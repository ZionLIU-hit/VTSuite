import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { listProtocolFolders, protocolDestination } from '../packages/vtsuite-telecommand/src/protocol-folder.js';
import type { NativeModelScope } from '../packages/vtsuite-runtime-host/src/access.js';

async function fixture(t: TestContext) {
  const rootPath = await mkdtemp(path.join(tmpdir(),'tc-protocol-folder-'));
  t.after(() => rm(rootPath, { recursive: true, force: true }));
  const scope: NativeModelScope = { modelId: 'test', rootPath, actor: { kind: 'ui' }, sources: [] };
  const signal = new AbortController().signal;
  const protocol = path.join(rootPath, '协议');
  return { scope, signal, protocol, rootPath };
}

test('protocol import defaults to the model folder and creates child folders only on commit', async t => {
  const { scope, signal, protocol, rootPath } = await fixture(t);
  const list = await listProtocolFolders(scope,'','',signal);
  assert.equal(list.roots[0].path, protocol);
  assert.deepEqual(await readdir(rootPath), []);
  const target = await protocolDestination(scope,list.id,'场景/初始','sample.json', signal);
  assert.equal(target.registration.absolutePath, path.join(protocol,'场景','初始','sample.json'));
  assert.equal((await stat(path.join(protocol,'场景','初始'))).isDirectory(), true);
  assert.equal(target.scope.sources[0].resourceKind,'tc_protocol');
  assert.equal(target.scope.sources[0].id,target.destination.sourceId);
  assert.equal(scope.sources.length,0);
  await writeFile(path.join(protocol,'ignore.json'),'{}');
  assert.deepEqual((await listProtocolFolders(scope,list.id,'',signal)).children,['场景']);
  assert.deepEqual((await listProtocolFolders(scope,list.id,'场景',signal)).children,['初始']);
});

test('shared protocol tree has one default, does not change TM labels and supports registered TC locations', async t => {
  const { scope, signal, protocol, rootPath } = await fixture(t);
  await mkdir(protocol);
  const folder = path.join(rootPath,'自定义目录');
  await mkdir(folder);
  const shared = { modelId:scope.modelId, type:'directory' as const, displayName:'协议', category:'协议与配置', absolutePath:protocol };
  scope.sources.push({ ...shared, id:'tm', resourceKind:'tm_protocol' },
    { ...shared, id:'external', displayName:'自定义目录', resourceKind:'tc_protocol',absolutePath:folder });
  const list = await listProtocolFolders(scope,'','',signal);
  assert.deepEqual(list.roots.map(root=>root.name),['协议','自定义目录']);
  await protocolDestination(scope,list.id,'','new.json',signal);
  assert.equal(scope.sources[0].resourceKind,'tm_protocol');
  await assert.rejects(protocolDestination(scope,'tm','','x.json',signal),{code:'RESOURCE_NOT_REGISTERED'});
  const noRoot = { ...scope, rootPath:undefined };
  assert.equal((await listProtocolFolders(noRoot,'','',signal)).id,'external');
  await assert.rejects(listProtocolFolders({...noRoot,sources:[]},'','',signal), {code:'ROOT_REQUIRED'});
  scope.sources[0].resourceKind='unspecified';
  assert.equal((await listProtocolFolders(scope,'','',signal)).roots.length,2);
  assert.equal((await protocolDestination(scope,'tm','','old.json',signal)).registration.absolutePath,path.join(protocol,'old.json'));
});

test('protocol folders reject traversal, invalid names, cross-model roots and redirected or non-directory targets', async t => {
  const { scope, signal, protocol, rootPath } = await fixture(t);
  const { id } = await listProtocolFolders(scope,'','',signal);
  for (const folder of ['..','a/../b','\\bad','C:/dir','a/.','a//b','abc. ','COM1']) {
    await assert.rejects(protocolDestination(scope,id,folder,'file.json',signal),{code:'INVALID_ARGUMENT'});
  }
  for (const name of ['..\\test.json','folder/file.json','foo.json:stream','a.xml','NUL.json']) {
    await assert.rejects(protocolDestination(scope,id,'',name,signal),{code:'INVALID_ARGUMENT'});
  }
  scope.sources.push({id:'external',modelId:'another',resourceKind:'tc_protocol',category:'协议与配置',
    absolutePath:rootPath,type:'directory',displayName:'other'});
  await assert.rejects(protocolDestination(scope,'external','','file.json',signal),{code:'RESOURCE_NOT_REGISTERED'});
  assert.deepEqual(await readdir(rootPath),[]);
  await mkdir(protocol);
  const other = path.join(rootPath,'other');
  await mkdir(other);
  await symlink(other,path.join(protocol,'link'),'junction').catch(async e => {
    if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
    t.diagnostic('Junction creation unavailable, checking non-directory replacement instead.');
    await writeFile(path.join(protocol,'link'),'not a directory');
  });
  await assert.rejects(protocolDestination(scope,id,'link/child','file.json',signal),{code:'OUTSIDE_REGISTERED_SCOPE'});
  assert.deepEqual(await readdir(other),[]);
});
