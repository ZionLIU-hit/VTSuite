import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { commandStep, catalogRows } from '../packages/vtsuite-testing-ui/src/command-shelf.js';
import { loadCommands } from '../packages/vtsuite-testing-ui/src/command-options.js';
import { StepEditor } from '../packages/vtsuite-testing-ui/src/step-editor.js';
import { reviewParameters } from '../packages/vtsuite-testing-ui/src/review-fields.js';
import { makeStep, type Payload } from '../packages/vtsuite-testing-ui/src/model.js';
import { specialPatch } from '../packages/vtsuite-testing-ui/src/special-commands.js';
import { parseJsonSpecification } from '../packages/vtsuite-testing-ui/src/json-import.js';

const files = {protocols:[{id:'p',label:'动力学接口及单机控制协议集_版本2026.json'}],firmware:[],bins:[]};
const show = (payload:Payload,offline=false)=>renderToStaticMarkup(createElement(StepEditor,{
  step:{...makeStep('COMMAND'),payload},definitions:[],update(){},resources:{...files,offline}
}));

test('the generator metadata selects the memory editor when a command is dropped',async()=>{
  const commands=await loadCommands(async()=>({commands:[{command_id:'MEM',name:'变量改写',generator_type:'memory_write'}]}),'p');
  const step=commandStep({kind:'command',modelId:'m',resourceId:'p',commandId:'MEM',name:'变量改写'},files,commands);
  assert.equal(step.payload?.command_source,'memory_write');
  assert.deepEqual(step.payload?.memory_writes,[]);
  const html=show({...step.payload,memory_writes:[{qualifiedName:'Demo.X',values:['1','2'],elementCount:2}]});
  assert.match(html,/内存指令.*固件.*包头设置.*写入项.*<th>变量名<\/th><th>写入值<\/th>.*Demo.X.*1, 2/s);
  assert.deepEqual(reviewParameters({command_source:'memory_write',memory_writes:[{qualifiedName:'Demo.X',values:['1','2']}]},[],[]).rows,
    [{name:'Demo.X',value:'1, 2'}]);
});

test('duplicate command labels keep the protocol in the picker tooltip only',()=>{
  const commands=[{id:'C1',label:'设定模式'}];
  const rows=catalogRows([files.protocols[0],{id:'q',label:'另一份协议'}].map(protocol=>({protocol,commands})));
  const html=renderToStaticMarkup(createElement(StepEditor,{
    step:{...makeStep('COMMAND'),payload:{command_source:'protocol_command',protocol_resource_id:'p',command_id:'C1',
      parameters:{engine_id:1,fault_mode:'FORCE_ZERO'}}},definitions:[],update(){},resources:{...files,catalog:{rows}}
  }));
  assert.match(html,/role="combobox".*?title="[^"]*动力学接口[^"]*".*?value="设定模式".*?vt-draft-grid.*?engine_id.*?fault_mode/s);
  assert.doesNotMatch(html,/所属协议|<output[^>]*>动力学接口/);
  assert.doesNotMatch(html,/value="设定模式 · |vt-param-chip/);
});

test('special drafts display structured rows without a protocol lookup and survive native JSON import',()=>{
  const cases=[
    specialPatch({header:'01'},{kind:'parameter_injection',revision:'',items:[{
      field:{row:1,name:'温度',code:'0F00',type:'int16',little:true,variable:'',symbol:'T',initial:'',group:'',options:[],description:'',unit:'℃'},value:'-2'}]}),
    specialPatch({header:'01'},{kind:'telemetry_replacement',rows:[{address:'0x101',offset:'-2',length:'4'},{address:'0x102',length:'8',offset:''}]})
  ];
  const steps=cases.map(data=>({...makeStep('COMMAND'),payload:{command_source:'protocol_command',...data}}));
  const imported=parseJsonSpecification(JSON.stringify({steps}),'demo.vtspec.json','model').draft;
  for(const [i,step] of imported.steps.entries()){
    assert.deepEqual(step.payload,steps[i].payload);
    for(const offline of [true,false]){
      const html=show(step.payload!,offline);
      assert.match(html,i===0?/本次注入.*温度 本次值.*0F00FEFF/s:/替换项.*包 4 偏移.*自动 2/s);
      assert.doesNotMatch(html,/本步取值 (遥测替换数据|参数注入数据)/);
    }
  }
});

test('offline step fields cover resource references and address-only writes without a firmware selector',()=>{
  const html=show({command_source:'memory_write',addresses:[{address:'0x2000',value:'3',dataType:'uint16'}]},true);
  assert.match(html,/发令接口.*指令 ID.*协议 ID.*写入字节序.*0x2000.*uint16.*写入值 1/s);
  assert.doesNotMatch(html,/固件标识|检索符号/);
});

test('special command bars keep binding and search together without an extra firmware switch',()=>{
  const readCommand=async()=>({}); // no service is contacted by server-side rendering
  for (const kind of ['memory_write','telemetry_replacement','parameter_injection'] as const) {
    const payload:Payload=kind==='memory_write'?{command_source:kind,memory_writes:[]}:
      {command_source:'protocol_command',special_command:kind==='parameter_injection'?{kind,revision:'',items:[]}:{kind,rows:[]}};
    const html=renderToStaticMarkup(createElement(StepEditor,{
      step:{...makeStep('COMMAND'),payload},definitions:[],update(){},resources:{...files,readCommand,firmware:[{id:'a',label:'test.elf'}]}
    }));
    assert.doesNotMatch(html,/所属协议|从固件选择|收起变量|>固件</);
    assert.equal(html.match(/role="combobox"/g)?.length,1);
    assert.match(html,/vt-command-strip.*vt-draft-tools.*vt-command-picker.*type="search"/s);
    if(kind!=='parameter_injection')assert.match(html,/aria-label="固件".*选择 ELF \/ OUT.*搜索固件变量.*检索符号/s);
  }
});
