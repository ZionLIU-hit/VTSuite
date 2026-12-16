import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SceneWorkspace } from '../packages/vtsuite-telecommand-ui/src/scene-workspace.js';
import type { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';

test('importing a simulator workbook keeps the active dynamics draft and other models untouched', async () => {
  const calls: string[] = [];
  const scenes=new SceneWorkspace({request:async (op:string,a:Record<string,string>,model:string)=>{
    assert.equal(op,'scene');
    assert.equal(model,'A');
    assert.equal(a.kind,'obd');
    calls.push(a.action);
    return a.action==='page' ? {rows:[{name:'second'}]} :
      {rows:[{name:'first'}],key:'loaded',baseName:'scene.xlsx',names:[],next:1};
  }} as unknown as TelecommandController);
  scenes.patch('A',{dirty:true,name:'unsaved'});
  const draft=scenes.get('A');
  assert.equal(await scenes.run('A','base',{},'obd'),true);
  assert.deepEqual(calls,['base','page']);
  assert.equal(scenes.get('A'),draft);
  assert.equal(scenes.get('B','obd').ready,false);
  scenes.choose('A','obd');
  assert.equal(scenes.get('A').baseName,'scene.xlsx');
  assert.equal(scenes.get('A').rows.length,2);
  await scenes.run('A','get');
  assert.deepEqual(calls,['base','page']);
});

test('cancelling or rejecting a workbook never replaces the current scene', async () => {
  let fail=false;
  const scenes=new SceneWorkspace({request:async ()=>{
    if(fail) throw Error('invalid workbook');
    return {cancelled:true};
  }} as unknown as TelecommandController);
  scenes.patch('A',{key:'old',name:'previous',dirty:true,edits:new Map([[0,'1']])});
  for(const rejected of [false,true]) {
    fail=rejected;
    assert.equal(await scenes.run('A','base',{},'dynamics'),undefined);
    const current=scenes.get('A');
    assert.equal(current.key,'old');
    assert.equal(current.dirty,true);
    assert.equal(current.edits.get(0),'1');
    assert.equal(current.busy,'');
    assert.equal(current.error,fail?'invalid workbook':'');
  }
});
