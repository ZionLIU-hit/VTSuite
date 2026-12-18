import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FixedValue, parameterIndex, parameterPage } from '../packages/vtsuite-testing-ui/src/parameter-pages.js';
import { initialCommandRoute, loadCommandFiles, loadCommands } from '../packages/vtsuite-testing-ui/src/command-options.js';
import { commandStep } from '../packages/vtsuite-testing-ui/src/command-shelf.js';
import { StepEditor } from '../packages/vtsuite-testing-ui/src/step-editor.js';
import { makeStep } from '../packages/vtsuite-testing-ui/src/model.js';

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
  assert.equal(initialCommandRoute(incoming,[prefixed,automatic]).interface_id,'generic');
  assert.equal(initialCommandRoute(incoming,[prefixed]).interface_id,'');
  assert.equal(initialCommandRoute({...incoming,defaultInterfaceId:'prior'},[automatic]).interface_id,'prior');
  const html=renderToStaticMarkup(React.createElement(StepEditor, {step:item,definitions:[],update(){},
    resources:{...files,firmware:[],interfaces:[{...interfaces[0],enabled:false}]}}));
  assert.match(html,/disabled="" selected="">示例接口（不可用）/);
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
  assert.match(render('dynamics'), /selected="">原工位/);
  assert.match(render('dynamics',{target_type:undefined}), /selected="">原工位/);
  assert.match(render('standard'), /原接口（不可用）/);
  assert.match(render('dynamics',{interface_id:'removed'}), /removed（不可用）/);
  assert.doesNotMatch(render('dynamics',{interface_id:''}), /selected="">原工位/);
  assert.doesNotMatch(render('standard'), /标准通道|动力学通道/);
});
