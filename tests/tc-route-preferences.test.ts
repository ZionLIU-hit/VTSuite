import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyInitialRoute, binRoute, groupRule, listGroups, type RouteGroup } from '../packages/vtsuite-telecommand-ui/src/route-defaults.js';
import { routeKey, routeLabel, validatePending, type PendingItem, type PendingRoute } from '../packages/vtsuite-telecommand-ui/src/pending.js';

const node = 'VXWORK', group: RouteGroup = {node,targetType:'standard',payloadSemantics:'command_payload',count:509};
const route: PendingRoute = { enabled:true, host:'test.invalid',port:15001,targetType:'standard',revision:'1',
  mode:'real',externalBlocked:true,interfaceName:'接口 A',interfaceId:'a',wrapStandard:true,standardEnvelope:'sunwise_control',controlNode:node };
const alternate = { ...route, interfaceId:'b',interfaceName:'接口 B',standardEnvelope:'zlq_eb90',controlNode:undefined };
const options = [route,alternate];
const meta = { targetType:'standard',payloadSemantics:'command_payload',vtcNode:node };
const rules = [groupRule(group,'b')];
const row: PendingItem = {key:'1',model:'m',name:'示例',code:'C1',size:4,hash:'h',target:'standard',
  semantics:'command_payload',controlNode:node,source:{kind:'bin',resourceId:'r'} };

test('an enabled offline choice remains available, and only a unique active match is recommended', () => {
  const inactive = {...route,enabled:false,interfaceId:'other'};
  assert.equal(binRoute([...options,inactive],[],meta).route,route);
  assert.equal(binRoute([...options,{...inactive,enabled:true}],[],meta).route,undefined);
  assert.doesNotMatch(routeLabel(route,row.semantics),/停用/);
  assert.match(routeLabel(inactive,row.semantics),/停用/);
});

test('single choice wins over group and group wins over automatic, independent of unrelated setting revisions', () => {
  assert.equal(binRoute(options,rules,meta,routeKey(route)).route,route);
  assert.equal(binRoute(options,rules,meta).route,alternate);
  assert.equal(binRoute(options.map(r=>({...r,revision:'2'})),rules,meta).route?.interfaceId,'b');
  assert.equal(binRoute(options,rules,{...meta,vtcNode:'VXWORKC'}).route,undefined);
  const staged = applyInitialRoute(row,options,rules);
  assert.equal(staged.interfaceId,'b');
  assert.equal(applyInitialRoute(staged,options,[],routeKey(route)),staged);
  const generated = {...row,source:{kind:'command' as const,protocolResourceId:'p',protocolVersion:'1',commandId:'C1',parameters:{}}};
  assert.equal(applyInitialRoute(generated,options,rules).interfaceId,'b');
});

test('a missing destination is never silently replaced, and obsolete groups can be cleared', async () => {
  assert.equal(binRoute([route],rules,meta).route,undefined);
  const missing = applyInitialRoute(row,[route],rules);
  assert.equal(missing.needsInterface,true);
  await assert.rejects(validatePending(missing,'m',async()=>{throw Error('unexpected lookup');}),/选择发送接口/);
  assert.equal(listGroups([],rules)[0].count,0);
  assert.deepEqual(listGroups([group],rules),[group]);
});

test('ordinary sources use independent target and content groups, preserving full datagrams', () => {
  const plain = {...row,controlNode:undefined};
  const ordinaryRules = [groupRule({...group,node:''},'b')];
  assert.equal(applyInitialRoute(plain,options,ordinaryRules).interfaceId,'b');
  const datagram = {...plain,semantics:'full_datagram' as const};
  assert.equal(applyInitialRoute(datagram,options,ordinaryRules),datagram);
  const dynamics = {...plain,target:'dynamics' as const};
  assert.equal(applyInitialRoute(dynamics,options,ordinaryRules),dynamics);
});
