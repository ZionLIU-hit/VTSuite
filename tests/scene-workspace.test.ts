import assert from 'node:assert/strict';
import test from 'node:test';
import { SceneWorkspace } from '../packages/vtsuite-telecommand-ui/src/scene-workspace.js';
import type { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';

test('scene edits survive paging and switching, and save-as never authorizes replacing another scene',async()=>{
  const calls:Record<string,unknown>[]=[];
  const ws=new SceneWorkspace({request:async(_:string,p:Record<string,unknown>)=>{
    calls.push(p);
    if(p.action==='page')return {rows:[{base:'5',value:'5'}]};
    if(p.action==='save'){
      if(p.name==='B'&&!p.replace)throw Error('场景同名');
      return {names:['A','B']};
    }
    if(p.action==='preview')return {hash:'preview'};
    return {rows:[{base:'1',value:'1'}],next:1,key:'v1',names:['A','B']};
  }} as unknown as TelecommandController);
  await ws.run('m','restore',{name:'A'});
  assert.equal(ws.get('m').rows.length,2);
  ws.edit('m',1,'8');
  await ws.run('m','preview');
  assert.equal(ws.get('m').preview?.hash,'preview');
  ws.edit('m',1,'9');
  assert.equal(ws.get('m').preview,undefined);
  ws.choose('m','obd');
  assert.equal(ws.get('m').edits.size,0);
  ws.choose('m','dynamics');
  assert.equal(ws.get('m').edits.get(1),'9');
  await ws.run('m','save',{name:'B'});
  assert.match(ws.get('m').error,/同名/);
  assert.equal(ws.get('m').saved,'A');
  assert.equal(ws.hasChanges(),true);
  await ws.run('m','save',{name:'A'});
  assert.equal(calls.at(-1)?.replace,true);
  assert.deepEqual(calls.at(-1)?.changes,[[1,'9']]);
  assert.equal(ws.hasChanges(),false);
});
