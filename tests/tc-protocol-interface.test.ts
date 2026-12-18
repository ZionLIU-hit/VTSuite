import {test} from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {TelecommandController} from '../packages/vtsuite-telecommand-ui/src/controller.js';
import {ProtocolRoutes,ProtocolInterface} from '../packages/vtsuite-telecommand-ui/src/protocol-interface.js';
import {pendingBin,pendingStep,requiresRoute,routeKey,validatePending,type PendingRoute} from '../packages/vtsuite-telecommand-ui/src/pending.js';
import {binRoute,applyInitialRoute,type RouteRule} from '../packages/vtsuite-telecommand-ui/src/route-defaults.js';
import {createProtocolDraft} from '../packages/vtsuite-telecommand-ui/src/protocol-draft.js';
import {protocolStructures} from '../packages/vtsuite-telecommand-ui/src/protocol-structures.js';

const builtin: PendingRoute={interfaceId:'migrated',legacyTarget:'standard',targetType:'standard',enabled:true,revision:'1',host:'test.invalid',port:1234};
const selected={...builtin,legacyTarget:undefined,interfaceId:'opt',interfaceName:'示例接口'};
const fallback={...builtin,legacyTarget:undefined,interfaceId:'group',interfaceName:'按组分配'};
const routes=[builtin,fallback,selected];
const rules: RouteRule[]=[{targetType:'standard',node:'',payloadSemantics:'command_payload',interfaceId:'group'}];
const metadata={targetType:'standard',payloadSemantics:'command_payload',defaultInterfaceId:'opt'};
const result={status:'OK',metadata,file:{name:'b',size:1},resourceId:'b',payloadHash:'hash'};
const row=pendingBin('m','b',result);

test('a saved BIN inherits its protocol preference before group defaults, and a manual choice supersedes both', async ()=>{
  assert.equal(binRoute(routes,rules,metadata).route,selected);
  assert.equal(binRoute(routes,rules,metadata,routeKey(builtin)).route,builtin);
  assert.equal(binRoute(routes,rules,{...metadata,defaultInterfaceId:'standard'}).route,builtin);
  assert.equal(binRoute(routes,rules,{...metadata,defaultInterfaceId:undefined}).route,fallback);
  assert.equal(requiresRoute(row),true);
  const bound=applyInitialRoute(row,routes,rules);
  assert.equal(bound.interfaceId,'opt');
  assert.equal(bound.interfaceName,'示例接口');
  assert.equal(pendingStep(bound).interface_id,'opt');
  assert.equal(requiresRoute(bound),false);
  const manual=applyInitialRoute(row,routes,rules,routeKey(builtin));
  assert.equal(manual.selectedRouteKey,routeKey(builtin));
  assert.equal(applyInitialRoute(manual,routes,rules),manual);
  await assert.rejects(validatePending(bound,'m',async method=>method==='tc.interface.describe'
    ? {status:'OK',configuration:selected}
    : {...result,metadata:{...metadata,defaultInterfaceId:'group'}}),/已改变/);
});

test('missing, disabled, removed and incompatible defaults never fall back to an unrelated endpoint',async ()=>{
  for (const patch of [{interfaceId:'renamed'}, {enabled:false}, {deleted:true}, {completeDatagramOnly:true}]) {
    const changed=[builtin,fallback,{...selected,...patch}];
    assert.equal(binRoute(changed,rules,metadata).route,undefined);
    const blocked=applyInitialRoute(row,changed,rules);
    assert.equal(blocked.needsInterface,true);
    assert.equal(requiresRoute(blocked),true);
    await assert.rejects(validatePending(blocked,'m',async()=>{throw Error('unexpected runtime request');}),/请选择发送接口/);
    assert.equal(applyInitialRoute(row,changed,rules,routeKey(fallback)).interfaceId,'group');
  }
});

test('protocol edits preserve other metadata, direct generation inherits the id and the selected route reaches the draft',async t=>{
  const controller=new TelecommandController({getSnapshot:()=>({selectedId:'m'}),subscribe:()=>()=>{}} as any,
    async()=>{throw Error('unexpected request');});
  t.after(()=>controller.dispose());
  const command={command_id:'id',name:'example',metadata:{existing:true},parameters:[]};
  const draft=createProtocolDraft({resourceId:'p',version:'v',commands:[command]});
  controller.patch({protocolDraft:draft,protocol:{status:'OK',resourceId:'p',version:'v'},commandId:'id',
    definition:command,page:'edit',commandPatch:{metadata:{existing:true,default_interface_id:'opt'}},dirty:true});
  const saved=controller.snapshotForExport().commands[0];
  assert.deepEqual(saved.metadata,{existing:true,default_interface_id:'opt'});
  controller.patch({protocolDraft:createProtocolDraft({resourceId:'p',version:'v2',commands:[saved]}),
    protocol:{status:'OK',resourceId:'p',version:'v2'},page:'generate',definition:saved,commandPatch:{},dirty:false,
    preview:{status:'OK',protocolResourceId:'p',protocolVersion:'v2',commandId:'id',payloadHash:'h',targetType:'standard',totalBytes:1}});
  controller.enqueueGenerated();
  const generated=controller.getSnapshot().pending[0];
  assert.equal(generated.defaultInterfaceId,'opt');
  assert.equal(requiresRoute(generated),true);
  const ready=applyInitialRoute(generated,routes,rules);
  assert.equal(ready.interfaceId,'opt');
  assert.equal(pendingStep(ready).interface_id,'opt');
  controller.patch({pending:[ready]});
  controller.setPendingInterface(ready.key,fallback);
  assert.equal(controller.getSnapshot().pending[0].interfaceId,'group');
});

test('editor lists compatible routes, marks stale choices, and defaults do not split preset groups',()=>{
  const view=(id:string)=>renderToStaticMarkup(React.createElement(ProtocolRoutes.Provider,
    {value:{routes:[...routes,{...selected,interfaceName:'原命名接口',interfaceId:'other',targetType:'dynamics'}],loadError:''}},
    React.createElement(ProtocolInterface,{metadata:{default_interface_id:id},onChange:()=>{}})));
  assert.match(view('opt'),/value="opt"[^>]* selected="">示例接口/);
  assert.match(view('opt'),/原命名接口/);
  assert.match(view('standard'),/value="migrated"[^>]* selected=""/);
  assert.match(view('removed'),/默认接口不可用，需重选/);
  const commands=['one','two'].map(id=>({name:'演示',command_id:id,packet_format:'sunwise_control',
    metadata:{sunwise_control:{node:'VXWORK'},default_interface_id:id},
    parameters:[{name:'v',metadata:{xlsx_initial_value:'1'}}]}));
  assert.equal(protocolStructures(commands).length,1);
});
