import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { batchAssignment, envelopeLabel, pairOf, pickerBindings, resolvePair, routeChoices } from '../packages/vtsuite-telecommand-ui/src/route-pairs.js';
import { RouteSelectors } from '../packages/vtsuite-telecommand-ui/src/route-selectors.js';
import { acceptsContent, type PendingRoute } from '../packages/vtsuite-telecommand-ui/src/pending.js';
import { catalogDraft, catalogEditArgs } from '../packages/vtsuite-telecommand-ui/src/catalog-edit.js';

const control = { function_id: 5459, interface_id: 32, unit_id: 0 };
const base: PendingRoute = { targetType: 'standard', wrapStandard: true, standardEnvelope: 'sunwise_control',
  mode: 'simulation', enabled: true, host: '127.0.0.1', port: 50006, revision: 'rev1' };
const routes: PendingRoute[] = ['A','B'].flatMap(endpointId =>
  ['own','bin','file'].map(envelopeId => ({
    ...base, targetType: endpointId === 'B' ? 'dynamics' as const : 'standard' as const, interfaceId: endpointId + '-' + envelopeId,
    endpointId, endpointName: '终端' + endpointId, envelopeId,
    envelopeName: { own: '指令自带地址（不补前缀）', bin: 'B 令裸码', file: '闭环文件注入' }[envelopeId],
    controlNode: endpointId === 'A' ? 'VXWORK' : 'VXWORKBB',
    ...(envelopeId !== 'own' && {controlSplit994: false, controlDefaults:control,
      controlPrefixHex: envelopeId === 'bin' ? '001101' : '001104'}),
  })));

test('BIN routing presents independent endpoints and envelopes and does not infer compatibility from names', () => {
  assert.equal(routeChoices(routes, 'endpoint').length, 2);
  assert.equal(routeChoices(routes, 'envelope').length, 3);
  assert.equal(envelopeLabel(routes[0]), '主控封装（不补前后缀）');
  assert.equal(envelopeLabel({ ...routes[0], envelopeName: '主控封装（不补前后缀）' }), '主控封装（不补前后缀）');
  assert.equal(envelopeLabel({ ...routes[0], envelopeName: '主控 EB90（不补前后缀）' }), '主控 EB90（不补前后缀）');
  assert.equal(envelopeLabel({ ...routes[0], controlSuffixHex: 'ABCD' }), '主控封装（不补前缀 · 后缀 AB CD）');
  assert.equal(envelopeLabel({ ...base, wrapStandard: false, standardEnvelope: undefined, envelopeName: '直发' }), '直发（无封装）');
  assert.equal(envelopeLabel(routes[1]), 'B 令裸码（补 00 11 01）');
  assert.equal(envelopeLabel(routes[2]), '闭环文件注入（补 00 11 04）');
  const html = renderToStaticMarkup(React.createElement(RouteSelectors, {
    options: routes, active: routes[4], mode:'fields', onChange() {},
  }));
  assert.equal(html.match(/<select/g)?.length, 2);
  assert.equal(html.match(/<option/g)?.length, 5);
  assert.match(html, /value="B"[^>]*selected="">终端B/);
  assert.match(html, /value="bin"[^>]*selected="">B 令裸码/);
  assert.equal(resolvePair([...routes,routes[1]],pairOf(routes[1])), undefined);
  assert.equal(resolvePair(routes, { endpoint:'unknown',envelope:'bin' }), undefined);
  assert.equal(resolvePair(routes, { endpoint:'A',envelope:'file' }), routes[2]);
});

test('both dimensions are selectable in either order even for a sparse legacy catalog', () => {
  const render = (active?: PendingRoute) => renderToStaticMarkup(React.createElement(RouteSelectors, {
    options: [routes[0],routes[1],routes[5]], active, onChange() {},
  }));
  assert.doesNotMatch(render(), /先选接口|<select disabled/);
  for (const html of [render(),render(routes[0]),render(routes[5])]) {
    assert.match(html, /终端A.*终端B/);
    assert.match(html, /主控封装.*B 令裸码.*闭环文件注入/);
  }
  const single = renderToStaticMarkup(React.createElement(RouteSelectors, {
    options: [routes[0]], draft:{endpoint:'A',envelope:''}, onChange() {},
  }));
  assert.match(single, /value="A"[^>]*selected="">终端A/);
  assert.match(single, /请选择封装/);
  assert.doesNotMatch(single, /value="own"[^>]*selected/);
});

test('bulk assignment preserves every other axis and never falls back to a default on missing pairs', () => {
  assert.equal(batchAssignment(routes, pairOf()), undefined);
  assert.deepEqual(batchAssignment(routes, pairOf(routes[4])), { defaultInterfaceId:'B-bin' });
  assert.deepEqual(batchAssignment(routes,{endpoint:'B',envelope:''})?.routeMap, routes.map(r =>
    ({ from: r.interfaceId, to: 'B-' + r.envelopeId })));
  assert.deepEqual(batchAssignment(routes,{endpoint:'',envelope:'file'})?.routeMap, routes.map(r =>
    ({ from: r.interfaceId, to: r.endpointId + '-file' })));
  const missing = routes.map((r,i)=> i === 5 ? {...r,enabled:false} : r);
  assert.deepEqual(batchAssignment(missing,{endpoint:'',envelope:'file'})?.routeMap, routes.slice(0,3).map(r =>
    ({ from: r.interfaceId, to: 'A-file' })));
  assert.equal(batchAssignment(missing, pairOf(routes[5])), undefined);
  const builtIn = { ...base, endpointId:'standard', envelopeId:'file' };
  assert.equal(batchAssignment([builtIn],pairOf(builtIn)), undefined);
});

test('single-edit selected pair is exactly the binding saved and previewed, with no extra fields on the command', () => {
  const original = { name:'示例', hex:'AB', node:'', revision:'version', resourceId:'id', defaultInterfaceId:'A-file',
    targetType:'standard',payloadSemantics:'command_payload',commandCode:'X',isB:false };
  const edit = { model:'m',routes,original,saved(){} };
  for (const pair of [{endpoint:'A',envelope:'bin'}, {endpoint:'B',envelope:'file'}, {endpoint:'B',envelope:'bin'}]) {
    const selected = resolvePair(routes,pair)!;
    const draft = catalogDraft(edit, { ...original,defaultInterfaceId:selected.interfaceId! });
    assert.equal(draft.issue,'');
    assert.equal(draft.dirty,true);
    assert.equal(draft.selected, selected);
    assert.deepEqual(catalogEditArgs(edit,draft), { resourceId:'id',revision:'version',name:'示例',hex:'AB',node:'',
      defaultInterfaceId:selected.interfaceId, interfaceRevision:'rev1' });
  }
  assert.deepEqual(routes.filter(r => acceptsContent(r,'command_payload','VXWORKBB',true)),[routes[0],routes[3]]);
  assert.equal(routes.filter(r => acceptsContent(r,'full_datagram')).length,0);
});

test('old address aliases present one destination without changing the saved combination', () => {
  const a={...routes[0],interfaceId:'old',endpointId:'A',envelopeId:'wire'};
  const b={...routes[1],interfaceId:'alias',endpointId:'B',envelopeId:'wire',pickerEndpointId:'A'};
  const c={...b,interfaceId:'eb90',envelopeId:'outer'};
  const available=pickerBindings([a,b,c]);
  assert.equal(routeChoices(available,'endpoint').length,1);
  assert.equal(resolvePair(available,{endpoint:'A',envelope:'outer'})?.interfaceId,'eb90');
  assert.equal(resolvePair(pickerBindings([a,b,c],b),{endpoint:'A',envelope:'wire'})?.interfaceId,'alias');
  assert.equal(c.endpointId,'B');
  const primary = {...a, interfaceId:'primary'};
  const alias = {...b, endpointId:'A'};
  for (const items of [[primary,alias,c],[alias,primary,c]]) {
    assert.equal(resolvePair(pickerBindings(items),{endpoint:'A',envelope:'wire'})?.interfaceId,'primary');
    assert.equal(resolvePair(pickerBindings(items,alias),{endpoint:'A',envelope:'wire'})?.interfaceId,'alias');
    assert.equal(batchAssignment(items,{endpoint:'A',envelope:'wire'})?.defaultInterfaceId,'primary');
    assert.equal(batchAssignment(items,{endpoint:'A',envelope:''})?.routeMap?.find(x=>x.from==='alias')?.to,'alias');
    assert.equal(batchAssignment(items,{endpoint:'',envelope:'outer'})?.routeMap?.find(x=>x.from==='alias')?.to,'eb90');
  }
});
