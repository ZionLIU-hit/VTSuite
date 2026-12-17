import test from 'node:test';
import assert from 'node:assert/strict';
import { TelecommandService } from '../packages/vtsuite-telecommand/src/service.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';

test('composition is bound to the selected protocol and updates only its model after a local BIN save', async () => {
  const log: string[] = [];
  const runtime = {
    status: () => ({ state: 'READY' }),
    call: async (method: string, input: any) => {
      log.push(method);
      assert.equal(input.scope.modelId, 'local');
      assert.equal(input.modelId, 'local');
      assert.equal(input.scope.actor.kind, 'ui');
      if (method !== 'tc.composition.list') {
        assert.equal(input.scope.interfaceConfigurations.standard.revision, 'v1');
        assert.deepEqual(input.slots, [null, Array(38).fill('1')]);
      }
      return {status:'OK'};
    },
  };
  const library = {catalog:{load:async () => ({models:[{id:'local'},{id:'other'}],sources:[
    {id:'p',modelId:'local',resourceKind:'tc_protocol',absolutePath:'p.json',type:'file'},
  ]})}};
  const service = new TelecommandService(runtime as never, library as never, {} as never);
  Object.assign(service.communications, {get:async () => ({settings:{revision:'v1',standard:{},dynamics:{}}})});
  const signal = new AbortController().signal;
  const args = {modelId:'local', protocolResourceId:resourceId('p',''), commandId:'demo', expectedVersion:'v0'};
  const revision = async (modelId='local') => (await service.synchronize({modelId},signal)).revision;
  const initial = await revision(), other = await revision('other');
  await service.forModel('tc.composition.list',args,signal);
  const preview = {...args,slots:[null, Array(38).fill('1')]};
  await service.forModel('tc.composition.preview',preview,signal);
  assert.equal(await revision(),initial);
  await assert.rejects(service.forModel('tc.composition.save',{...preview,modelId:'other'},signal),{code:'MODEL_SCOPE_DENIED'});
  await assert.rejects(service.forModel('tc.composition.send',preview,signal),{code:'METHOD_NOT_FOUND'});
  await service.forModel('tc.composition.save',{...preview,name:'sample',expectedHash:'a'.repeat(64)},signal);
  assert.notEqual(await revision(),initial);
  assert.equal(await revision('other'),other);
  assert.deepEqual(log,['tc.composition.list','tc.composition.preview','tc.composition.save']);
});
