import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyInitialRoute, binRoute, groupRule, groupSelection, groupKey, updateGroupRules, listGroups, type RouteGroup } from '../packages/vtsuite-telecommand-ui/src/route-defaults.js';
import { routeKey, routeLabel, validatePending, type PendingItem, type PendingRoute } from '../packages/vtsuite-telecommand-ui/src/pending.js';

const node = 'VXWORK', group: RouteGroup = {node,targetType:'standard',payloadSemantics:'command_payload',count:509};
const route: PendingRoute = { enabled:true, host:'test.invalid',port:15001,targetType:'standard',revision:'1',
  mode:'real',interfaceName:'接口 A',interfaceId:'a',wrapStandard:true,standardEnvelope:'sunwise_control',controlNode:node };
const alternate = { ...route, interfaceId:'b',interfaceName:'接口 B',standardEnvelope:'eb65',controlNode:undefined };
const options = [route,alternate];
const meta = { targetType:'standard',payloadSemantics:'command_payload',vtcNode:node };
const rules = [groupRule(group,'b')];
const row: PendingItem = {key:'1',model:'m',name:'示例',code:'C1',size:4,hash:'h',target:'standard',
  semantics:'command_payload',controlNode:node,source:{kind:'bin',resourceId:'r'} };

test('a unique endpoint or an old endpoint default does not assign an envelope to an unassigned command', () => {
  const inactive = {...route,enabled:false,interfaceId:'other'};
  assert.equal(binRoute([...options,inactive],[],meta).route,undefined);
  const legacy = {...route, isEndpointDefault:true};
  assert.equal(binRoute([legacy], [], meta).route, undefined);
  assert.equal(applyInitialRoute(row,[legacy],[]).needsInterface, true);
  assert.equal(applyInitialRoute(row,[legacy],[]).interfaceId, undefined);
  assert.equal(binRoute([legacy], [], {...meta,defaultInterfaceId:'a'}).route, legacy);
  assert.equal(binRoute([...options,{...inactive,enabled:true}],[],meta).route,undefined);
  assert.doesNotMatch(routeLabel(route,row.semantics),/停用/);
  assert.match(routeLabel(inactive,row.semantics),/停用/);
});

test('single choice wins over group, independent of unrelated setting revisions', () => {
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

test('legacy source-specific rules still resolve as saved without affecting full datagrams', () => {
  const plain = {...row,controlNode:undefined};
  const ordinaryRules = [groupRule({...group,node:''},'b')];
  assert.equal(applyInitialRoute(plain,options,ordinaryRules).interfaceId,'b');
  const datagram = {...plain,semantics:'full_datagram' as const};
  assert.equal(applyInitialRoute(datagram,options,ordinaryRules),datagram);
  const dynamics = {...plain,target:'dynamics' as const};
  assert.equal(applyInitialRoute(dynamics,options,ordinaryRules),dynamics);
});

test('a single content row combines old source counts, preserves conflicts and updates both aliases on explicit changes', () => {
  const legacy = {...group, targetType:'dynamics' as const, count:10};
  const sources = [group, legacy];
  const content = {...group, node:'', payloadSemantics:'full_datagram' as const};
  const saved = [...rules, groupRule(legacy,'a'), groupRule(content,'b')];
  const combined = listGroups(sources, saved);
  assert.equal(combined.length, 2);
  assert.equal(combined[0].count, 519);
  assert.equal(groupSelection(group, sources, saved).mixed, true);
  assert.equal(groupSelection(group, sources, rules).mixed, true);
  assert.deepEqual(updateGroupRules(combined, saved, new Map()), saved);
  const updated = updateGroupRules(combined, saved, new Map([[groupKey(group),'b']]));
  assert.deepEqual(groupSelection(group, sources, updated), {mixed:false,id:'b'});
  for (const g of sources) assert.equal(binRoute(options,updated,{...meta,targetType:g.targetType}).route, alternate);
  assert.deepEqual(updateGroupRules(combined, saved, new Map([[groupKey(group),'']])), [saved[2]]);
});

test('an unbound source has no implicit transport, explicit old aliases must resolve to exactly one migrated endpoint', () => {
  const raw = {targetType:'dynamics', payloadSemantics:'command_payload'};
  const migrated = {...alternate, legacyTarget:'dynamics' as const};
  assert.equal(binRoute([migrated],[],raw).route,undefined);
  const assigned = {...raw, defaultInterfaceId:'dynamics'};
  assert.equal(binRoute([migrated],[],assigned).route,migrated);
  assert.equal(binRoute([migrated,{...migrated,interfaceId:'other'}],[],assigned).route,undefined);
  assert.equal(binRoute([alternate],[],assigned).route,undefined);
});

test('scene frames inherit only explicit compatible complete datagram settings', () => {
  const frame = {...row, controlNode: undefined, sceneFrame: {number: 1, total: 2}, semantics:'full_datagram' as const};
  const direct = {...alternate, wrapStandard:false, completeDatagramOnly:true};
  const settings = [groupRule({...group, node:'', payloadSemantics:frame.semantics},'b')];
  assert.equal(applyInitialRoute(frame, [direct], []), frame);
  assert.equal(applyInitialRoute(frame, [direct], settings).interfaceId, 'b');
  assert.equal(applyInitialRoute({...frame, defaultInterfaceId:'b'}, [direct], []).interfaceId, 'b');
  assert.equal(applyInitialRoute({...frame, defaultInterfaceId:'a'}, [route,direct], settings).needsInterface, true);
});
