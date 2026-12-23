import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FixedValue, parameterIndex, parameterPage } from '../packages/vtsuite-testing-ui/src/parameter-pages.js';
import { inheritDraftRoutes, initialCommandRoute, loadCommandFiles, loadCommands } from '../packages/vtsuite-testing-ui/src/command-options.js';
import { commandStep } from '../packages/vtsuite-testing-ui/src/command-shelf.js';
import { StepEditor } from '../packages/vtsuite-testing-ui/src/step-editor.js';
import { makeSpecification, makeStep } from '../packages/vtsuite-testing-ui/src/model.js';

const fixed = { name: '保留', input_mode: 'fixed', input_type: 'hex', fixed_value: '00'.repeat(1380) };
const fields = [fixed, { name: '场景编号', metadata: { xlsx_initial_value: 3 } },
  ...Array.from({length: 162}, (_, i) => ({name:'通道' + i})),
  { name: '场景编号（字节 310）', metadata: { xlsx_initial_value: 4 } }, { name: '温度', unit: '°C' }];

test('scene pages share generation boundaries, even after a 160-field describe page', () => {
  const index = parameterIndex(fields, true);
  assert.deepEqual(index.groups.map(g => g.label), ['场景 3','场景 4']);
  const first = parameterPage(index, 0, '', 0);
  assert.equal(first.pages, 17);
  assert.equal(first.rows.length, 10);
  assert.equal(first.rows[0].field, fixed);
  assert.equal(parameterPage(index, 0, '', 100).rows.at(-1)?.index, 163);
  assert.equal(parameterPage(index, 0, '温度', 0).total, 0);
  assert.equal(parameterPage(index, 1, '温度 °C', 0).rows[0].index, 165);
  assert.equal(parameterPage(index, -1, '场景编号', 0).total, 2);
  const all = Array.from({ length: 17 }, (_, i) => parameterPage(index, -1, '', i).rows).flat();
  assert.deepEqual(all.map(row => row.field), fields);
  assert.deepEqual(parameterIndex(fields, false).groups, []);
});

test('fixed values expose exact length and bounded summary; ordinary short fields are unchanged', () => {
  const html = renderToStaticMarkup(React.createElement(FixedValue, {field:fixed,label:fixed.name}));
  assert.match(html, /1380 B/);
  assert.doesNotMatch(html, /0{40}|<textarea/);
  const short = renderToStaticMarkup(React.createElement(FixedValue, {field:{ ...fixed, fixed_value:'0000' },label:fixed.name}));
  assert.match(short, />0000</);
  assert.doesNotMatch(short, /查看/);
});

test('an unloaded protocol has paged stored values and a short display id without losing the reference', () => {
  const id='SW_'+'B'.repeat(32);
  const parameters = Object.fromEntries(Array.from({ length: 85 },(_,i)=>['input'+i,'100']));
  const step = { ...makeStep('COMMAND'), payload:{command_id:id, protocol_resource_id:'p', parameters} };
  const html = renderToStaticMarkup(React.createElement(StepEditor, { step,
    resources: { protocols: [], bins: [], firmware: [] }, definitions: [], update() {} }));
  assert.match(html, /<input[^>]*role="combobox"[^>]*value="SW_BBBB…BBBB[^"]*"/);
  assert.ok(html.includes('title="' + id));
  assert.equal(html.match(/移除字段 input/g)?.length, 10);
  assert.equal(Object.keys(step.payload.parameters).length, 85);
});

test('new protocol and BIN steps resolve named defaults once; unavailable inputs remain explicit', async () => {
  const id='f631ec2b-bcb3-4993-8fb9-135839b10243';
  const commands=await loadCommands(async()=>({commands:[{command_id:'A',defaultInterfaceId:id}]}),'p');
  const files=await loadCommandFiles(async method=>method==='tc.bin.list'
    ? { items:[{resourceId:'b', name:'sample.bin', metadata:{targetType:'standard',defaultInterfaceId:id}}] }
    : { protocols:[{resourceId:'p', name:'sample.json'}] });
  const entry={modelId:'demo',name:'sample'};
  const interfaces=[{interfaceId:id,interfaceName:'示例接口',targetType:'standard'}];
  const item=commandStep({...entry,kind:'command',commandId:'A',resourceId:'p'},{...files,interfaces},commands);
  const bin=commandStep({...entry,kind:'bin',resourceId:'b'},files,[]);
  assert.equal(item.payload?.interface_id,id);
  assert.equal(item.payload?.interface_name,'示例接口');
  assert.equal(bin.payload?.interface_id,id);
  assert.deepEqual(initialCommandRoute({defaultInterfaceId:'dynamics'}),{interface_id:''});
  const alias = { ...interfaces[0], legacyTarget: 'dynamics' };
  assert.deepEqual(initialCommandRoute({defaultInterfaceId:'dynamics'}, [alias]),
    { interface_id:id, interface_name:'示例接口' });
  assert.equal(initialCommandRoute({targetType:'dynamics'}, [alias]).interface_id,'');
  const automatic = { interfaceId:'generic', interfaceName:'系统管理单元', enabled:true, isEndpointDefault:true,
    controlNode:'VXWORKBB', wrapStandard:true, standardEnvelope:'sunwise_control' };
  const prefixed = { ...automatic, interfaceId:'raw', controlPrefixHex:'001101' };
  const incoming = {vtcNode:'VXWORKBB'};
  assert.equal(initialCommandRoute(incoming,[prefixed,automatic]).interface_id,'');
  assert.equal(initialCommandRoute(incoming,[prefixed]).interface_id,'');
  assert.equal(initialCommandRoute({...incoming,defaultInterfaceId:'prior'},[automatic]).interface_id,'prior');
  const html=renderToStaticMarkup(React.createElement(StepEditor, {step:item,definitions:[],update(){},
    resources:{...files,firmware:[],interfaces:[{...interfaces[0],enabled:false}]}}));
  assert.match(html,/发送接口<\/small>示例接口（不可用）/);
  assert.equal(item.payload?.interface_id,id);
});

test('legacy drafts display only their original alias without mutating the old payload', () => {
  const route = {interfaceId:'e57cebfe-fa55-4882-bb8d-664216e5558d', interfaceName:'原工位', targetType:'standard',
    enabled:true, revision:'r1', legacyTarget:'dynamics', host:'127.0.0.1', port:6000};
  const step = {...makeStep('COMMAND'), payload:{command_source:'bin', bin_resource_id:'b', target_type:'dynamics'}};
  const render = (legacyTarget: string, extra = {}) => renderToStaticMarkup(React.createElement(StepEditor, {
    step: {...step, payload: {...step.payload, ...extra}}, definitions:[], update(){assert.fail('display must not mutate the draft');},
    resources: {protocols:[], bins:[{id:'b',label:'旧文件',targetType:'dynamics'}], firmware:[], interfaces:[{...route, legacyTarget}]}
  }));
  assert.match(render('dynamics'), /发送接口<\/small>原工位/);
  assert.match(render('dynamics',{target_type:undefined}), /发送接口<\/small>原工位/);
  assert.match(render('standard'), /原接口（不可用）/);
  assert.match(render('dynamics',{interface_id:'removed'}), /removed（不可用）/);
  assert.doesNotMatch(render('dynamics',{interface_id:''}), /发送接口<\/small>原工位/);
  assert.doesNotMatch(render('standard'), /标准通道|动力学通道/);
});

test('authoring uses command and group assignments without silently replacing stale IDs', async () => {
  const indexed = { interfaceId:'auto', interfaceName:'主控', revision:'r', enabled:true, targetType:'standard',
    controlNode:'VXWORKBB', wrapStandard:true, standardEnvelope:'sunwise_control' };
  const overrides = { ...indexed, interfaceId:'override', interfaceName:'备用', controlNode:'VXWORK' };
  const rules = [{node:'VXWORKBB', targetType:'standard', payloadSemantics:'command_payload', interfaceId:'override'}] as const;
  const row = { vtcNode:'VXWORKBB' };
  const interfaces = [indexed, overrides];
  assert.equal(initialCommandRoute(row, interfaces, [...rules]).interface_id, 'override');
  assert.equal(initialCommandRoute({...row, defaultInterfaceId:'auto'}, interfaces, [...rules]).interface_id, 'auto');
  assert.equal(initialCommandRoute(row, [indexed], [...rules]).interface_id, 'override');
  assert.equal(initialCommandRoute(row, [indexed, {...overrides, enabled:false}], [...rules]).interface_id, 'override');
  const raw = [{...rules[0],node:''}];
  assert.equal(initialCommandRoute({}, interfaces, raw, 'protocol').interface_id, '');
  assert.equal(initialCommandRoute({}, interfaces, raw, 'bin').interface_id, 'override');
  const files = await loadCommandFiles(async method => method === 'tc.bin.list'
    ? { items:[{ resourceId:'bin', name:'demo', metadata:{vtcControl:{function_id:1},payloadSemantics:'command_payload'} }] }
    : { protocols:[] });
  const step = commandStep({kind:'bin',modelId:'m',name:'demo',resourceId:'bin'}, {
    ...files,interfaces,routeRules:[{...rules[0],node:'',hasControl:true}]
  },[]);
  assert.equal(step.payload?.interface_id, 'override');
});

test('draft commands and branches follow the catalog, preserving missing resources, reviewed versions and scene frames', () => {
  const unassigned = {command_source:'bin',bin_resource_id:'b',interface_id:''};
  const branches = [{branch_id:'one',payload:{command_source:'protocol_command',command_id:'C',protocol_resource_id:'p',interface_id:''}},
    {branch_id:'two',payload:{...unassigned,interface_id:'manual'}}];
  const steps = [
    {...makeStep('COMMAND'),payload:unassigned},
    {...makeStep('CONDITIONAL_SINGLE'),payload:{conditional_branches:branches}},
    {...makeStep('COMMAND'),payload:{...unassigned,interface_id:'missing'}},
    {...makeStep('COMMAND'),payload:{...unassigned,interface_id:undefined,target_type:'dynamics'}},
    {...makeStep('COMMAND'),payload:{...unassigned,bin_resource_id:'unloaded'}},
  ];
  const spec = {...makeSpecification('m'),steps};
  const resources = { interfaces:[{interfaceId:'b-route',interfaceName:'BIN 设备',enabled:true,mode:'real'},
    {interfaceId:'manual',enabled:true,mode:'real'},{interfaceId:'c-route',interfaceName:'协议设备',enabled:true,mode:'real'}],
    bins:[{id:'b',label:'示例',defaultInterfaceId:'b-route'}],
    catalog:{rows:[
      {id:'C',label:'同名',protocolResourceId:'other',defaultInterfaceId:'other'},
      {id:'C',label:'示例',protocolResourceId:'p',defaultInterfaceId:'c-route'},
    ]} };
  assert.equal(inheritDraftRoutes(spec,{...resources,interfaces:undefined}),spec);
  const reviewed = {...spec,review_status:'PENDING_REVIEW'};
  assert.equal(inheritDraftRoutes(reviewed,resources),reviewed);
  const changed = inheritDraftRoutes(spec,resources);
  assert.equal(unassigned.interface_id,'');
  assert.equal(changed.steps[0].payload?.interface_id,'b-route');
  assert.equal(changed.steps[0].payload?.interface_name,'BIN 设备');
  assert.equal(changed.steps[1].payload?.conditional_branches?.[0].payload?.interface_id,'c-route');
  assert.equal(changed.steps[1].payload?.conditional_branches?.[1].payload?.interface_id,'b-route');
  assert.equal(changed.steps[2],steps[2]);
  assert.equal(changed.steps[3],steps[3]);
  assert.equal(changed.steps[4], steps[4]);
  const scene = {...spec, steps:[{...steps[0],payload:{...unassigned,interface_id:'scene',scene_frame:{number:1,total:1,sha256:'0'.repeat(64)}}}]};
  assert.equal(inheritDraftRoutes(scene,resources),scene);
  const cleared = inheritDraftRoutes(changed,{...resources,bins:[{id:'b',label:'示例'}]});
  assert.equal(cleared,changed, 'removing a catalog preference must not wipe a saved step');
  assert.equal(inheritDraftRoutes(cleared,{...resources,bins:[{id:'b',label:'示例'}]}),cleared);
  assert.equal(inheritDraftRoutes(changed,resources),changed);
});

test('catalog updates cannot redirect removed, disabled or simulated draft routes to a live destination', () => {
  const route = {enabled:true,mode:'real',revision:'r'};
  const interfaces = [
    {...route,interfaceId:'live'},
    {...route,interfaceId:'disabled',enabled:false},
    {...route,interfaceId:'deleted',deleted:true},
    {...route,interfaceId:'sim',mode:'simulation',legacyTarget:'dynamics'},
    {...route,interfaceId:'previous',legacyTarget:'standard'},
  ];
  const resources = {interfaces,bins:[{id:'bin',label:'A',defaultInterfaceId:'live'}],
    catalog:{rows:[{id:'c',protocolResourceId:'p',label:'C',defaultInterfaceId:'live'}]}};
  const source = {command_source:'bin',bin_resource_id:'bin'};
  const steps = [
    ...['sim','unknown','disabled','deleted','dynamics'].map(interface_id =>
      ({...makeStep('COMMAND'),payload:{...source,interface_id}})),
    {...makeStep('COMMAND'),payload:{...source,interfaceId:'sim'}},
    {...makeStep('COMMAND'),payload:{...source,target_type:'dynamics'}},
    {...makeStep('CONDITIONAL_SINGLE'),payload:{conditional_branches:[{
      branch_id:'sim',payload:{command_source:'protocol_command',protocol_resource_id:'p',command_id:'c',interface_id:'sim'}
    }]}},
  ];
  const draft = {...makeSpecification('m'),steps};
  assert.equal(inheritDraftRoutes(draft,resources),draft);
  assert.equal(inheritDraftRoutes(draft,{...resources,interfaces:interfaces.slice(0,1)}),draft);
  const live = {...draft,steps:[{...makeStep('COMMAND'),payload:{...source,target_type:'standard'}}]};
  assert.equal(inheritDraftRoutes(live,resources).steps[0].payload?.interface_id,'live');
});

test('a step shows the effective endpoint and envelope as read-only text without alternate choices', () => {
  const route = { enabled:true,revision:'1',host:'127.0.0.1',port:5001 };
  const resources = {protocols:[],bins:[],firmware:[],interfaces:[
    {...route,endpointId:'a',endpointName:'设备 A',envelopeId:'old',envelopeName:'封装 A',interfaceId:'first'},
    {...route,endpointId:'b',endpointName:'设备 B',envelopeId:'one',envelopeName:'封装 B1',interfaceId:'second'},
    {...route,endpointId:'b',endpointName:'设备 B',envelopeId:'two',envelopeName:'封装 B2',interfaceId:'third'},
  ]};
  const step = {...makeStep('COMMAND'),payload:{interface_id:'second'}};
  const html = renderToStaticMarkup(React.createElement(StepEditor,{step,resources,definitions:[],update(){}}));
  assert.match(html,/发送接口<\/small>设备 B.*封装<\/small>封装 B1/s);
  assert.doesNotMatch(html,/设备 A|封装 A|封装 B2|<select[^>]*aria-label="(?:发送接口|封装)"|vtc-route-confirm/);
});
