import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { previewSequence } from '../packages/vtsuite-testing-ui/src/master-sequence.js';

const file = (nodes:string) => new File(['<?xml version="1.0"?><SequenceFileBean>'+nodes+'</SequenceFileBean>'],'演练.ts');
const bus = (index=1, timing='间隔执行') => '<NodeXmlBean Index="'+index+'" Name="测试 &amp; 采样" Type="TeleCmdBus" IsEnabled="true" IsParallel="false" DelayTime="1500" FailHandleType="停止序列" ExecuteType="'+timing+'">'+
  '<TeleControlBusItemXmlBean Bus="A" DelayTime="0"><IsSelected>true</IsSelected><ValueType>手动输入</ValueType><IsHighLowChange>否</IsHighLowChange>'+
  '<Value>AA 01</Value><ModelAddress>5</ModelAddress><Direction>BCRT</Direction><DisplayDirection>5459</DisplayDirection><RtAddr>1</RtAddr><SaAddr>4</SaAddr></TeleControlBusItemXmlBean></NodeXmlBean>';
const tc=bus(2).replace('Type="TeleCmdBus"','Type="TC"').replace(/<TeleControlBusItemXmlBean.*<\/TeleControlBusItemXmlBean>/,
  '<TCGridItemXmlBean RunType="前置站VX" BuJianId="42" GongNengId="5" Param1="8" Param2="" Param3="" DataStr="AA01" IsSelected="true" DelayTime="0"/>');
const item = (resourceId:string, isBus=true) => {
  const node=isBus?'VXWORKBB':'VXWORK';
  return {resourceId, metadata:{sourceCommandId:'SW_XLSX_MENU_0007',commandCode:'0007',vtcNode:node,vtcControl:{node,function_id:isBus?5459:42,interface_id:5,unit_id:isBus?0:8},
    payloadSemantics:'command_payload',catalogHash:createHash('sha256').update(Buffer.from(isBus?'000104aa01':'aa01','hex')).digest('hex')}};
};

test('master XML reads only catalog summaries, preserves order, original codes and both timing anchors',async()=>{
  const p=await previewSequence(file(bus()+tc+bus(7,'定时执行')),'model','',async(method,args)=>{
    assert.equal(method,'tc.bin.list');
    assert.equal(args.openedOnly,true);
    return args.offset===0?{items:[item('b')],nextOffset:1}:{items:[item('t',false)]};
  });
  assert.equal(p.draft.review_status,'DRAFT');
  assert.equal(p.draft.name,'演练');
  assert.deepEqual(p.rows.map(x=>x.index),['1','2','7']);
  assert.equal(p.rows[0].name,'测试 & 采样');
  assert.equal(p.rows[0].code,'0007');
  assert.deepEqual(p.draft.steps.map(x=>x.payload?.bin_resource_id),['b','t','b']);
  assert.deepEqual(p.draft.steps.map(x=>x.dispatch?.anchor),['TEST_STARTED','PREVIOUS_STEP','TEST_STARTED']);
  assert.deepEqual(p.draft.steps.map(x=>x.dispatch?.delay_ms),[1500,1500,1500]);
});

test('ambiguous, unknown, disabled, incompatible and parallel steps never become executable',async()=>{
  const p=await previewSequence(file(bus()+bus(2).replace('IsEnabled="true"','IsEnabled="false"')+
    bus(3).replace('IsParallel="false"','IsParallel="true"')+bus(4).replace('TeleCmdBus','future')+
    tc.replace('GongNengId="5"','GongNengId="8"')+tc.replace('停止序列','跳过继续')),'m','保留',async()=>({items:[item('a'),{...item('b'),metadata:{...item('b').metadata,commandCode:'0012'}},item('c',false)]}));
  assert.deepEqual(p.rows.map(x=>x.issue),['多个候选','已禁用，保留说明','并行或未知调度','需手动配置','未匹配','失败策略需核对']);
  assert.equal(p.rows[0].candidates, '0007、0012');
  assert.match(p.draft.steps[0].description!,/多个候选/);
  assert.equal(p.draft.steps[1].step_kind,'TEXT');
  for(const step of p.draft.steps.filter(x=>x.step_kind==='COMMAND')) assert.equal(step.payload?.bin_resource_id,'');
});

test('empty or malformed sequences, DTD and TypeScript are not imported', async()=>{
  for(const xml of ['<SequenceFileBean/>','<SequenceFileBean><NodeXmlBean></SequenceFileBean>','<!DOCTYPE SequenceFileBean><SequenceFileBean>'+bus()+'</SequenceFileBean>','throw Error(1)']) {
    await assert.rejects(previewSequence(new File([xml],'a.ts'),'m',''));
  }
});

test('streamed variable groups keep count without embedding raw tables, missing catalog is nonfatal',async()=>{
  const group='<MCZdyItems><Name>hidden</Name><Value>1</Value></MCZdyItems>'.repeat(6000);
  const p=await previewSequence(file('<NodeXmlBean Index="1" IsEnabled="true" Type="CRDS" Name="数据表" IsParallel="false" ExecuteType="间隔执行" DelayTime="0" FailHandleType="停止序列"><MCItemZdyBean>'+group+'</MCItemZdyBean></NodeXmlBean>'),'m','',async()=>{throw Error('offline')});
  assert.match(p.notice,/索引/);
  assert.match(p.draft.steps[0].description!,/6000/);
  assert.doesNotMatch(JSON.stringify(p.draft),/hidden/);
});

test('master XML resolves a unique original-node route, never an injection prefix or a guessed default',async()=>{
  const generic = {interfaceId:'named', interfaceName:'主控', enabled:true, wrapStandard:true,
    controlNode:'VXWORKBB', standardEnvelope:'sunwise_control'};
  const prefixed = {...generic,interfaceId:'injection',controlPrefixHex:'001104'};
  const load = async () => ({items:[item('b'),item('t',false)]});
  const p=await previewSequence(file(bus()+tc),'m','序列',load,undefined,undefined,[generic,prefixed]);
  assert.equal(p.draft.steps[0].payload?.interface_id,'named');
  assert.equal(p.draft.steps[0].payload?.target_type,undefined);
  assert.equal(p.draft.steps[1].payload?.interface_id,'');
  const duplicate=await previewSequence(file(bus()),'m','序列',load,undefined,undefined,[generic,{...generic,interfaceId:'other'}]);
  assert.equal(duplicate.draft.steps[0].payload?.interface_id,'');
});

test('sequence import applies a saved group before node recommendations and preserves a per-BIN override', async () => {
  const base = { controlNode:'VXWORKBB', enabled:true, revision:'rev', standardEnvelope:'sunwise_control', wrapStandard:true };
  const interfaces = ['node', 'group', 'single'].map(interfaceId =>
    ({ ...base, interfaceId, interfaceName:interfaceId, isEndpointDefault:interfaceId === 'node' }));
  const rules = [{ targetType:'standard', node:'VXWORKBB', payloadSemantics:'command_payload', interfaceId:'group' } as const];
  const source = item('source');
  const load = async () => ({items:[source]});
  const preview = () => previewSequence(file(bus()+tc),'m','序列',load,undefined,undefined,interfaces,rules);
  const viaGroup = await preview();
  assert.equal(viaGroup.draft.steps[0].payload?.interface_id,'group');
  assert.equal(viaGroup.draft.steps[1].payload?.interface_id,'');
  Object.assign(source.metadata, { defaultInterfaceId:'single' });
  assert.equal((await preview()).draft.steps[0].payload?.interface_id,'single');
});
