import test,{after,afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import React from 'react';
import {JSDOM} from 'jsdom';
import {MonitorController,type MonitorState} from '../packages/vtsuite-monitoring/src/controller.js';
import {Modal,ProfileEditor,DialogErrorContext,type Picker} from '../packages/vtsuite-monitoring/src/editor.js';
import {Explorer} from '../packages/vtsuite-monitoring/src/explorer.js';
import {TemplateInsert} from '../packages/vtsuite-monitoring/src/template-insert.js';
import {copy,independent,newCriterion,newProfile,newRule,normalizeCriterion,persistableProfile,type Json} from '../packages/vtsuite-monitoring/src/model.js';
import {remediationFixture,field} from './monitoring-correctness-fixture.js';

const dom=new JSDOM('<!doctype html><html><body></body></html>',{url:'http://localhost/'});
Object.defineProperties(globalThis,{
 window:{value:dom.window,configurable:true},
 document:{value:dom.window.document,configurable:true},
 navigator:{value:dom.window.navigator,configurable:true},
 HTMLElement:{value:dom.window.HTMLElement,configurable:true},
 HTMLInputElement:{value:dom.window.HTMLInputElement,configurable:true},
 HTMLDialogElement:{value:dom.window.HTMLDialogElement,configurable:true},
 innerWidth:{get:()=>dom.window.innerWidth,configurable:true},
 innerHeight:{get:()=>dom.window.innerHeight,configurable:true},
 MutationObserver:{value:dom.window.MutationObserver,configurable:true},
 IS_REACT_ACT_ENVIRONMENT:{value:true,writable:true,configurable:true},
});
 (globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;(dom.window as any).IS_REACT_ACT_ENVIRONMENT=true;
let scrollTargets:HTMLElement[]=[];dom.window.HTMLElement.prototype.scrollIntoView=function(){scrollTargets.push(this as unknown as HTMLElement);};
dom.window.HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};
dom.window.HTMLDialogElement.prototype.close=function(){this.removeAttribute('open');};
const {render,screen,within,fireEvent,waitFor,cleanup,act}=await import('@testing-library/react');
afterEach(()=>cleanup());
after(()=>dom.window.close());

type ServiceCall={op:string;args:Json};
type TemplateComposition={resolve():void;done:Promise<Json>};
function makeProfile(criteria:Json[],options:{mode?:string;maxAge?:number;groupNames?:string[]}={}){
 const profile=newProfile();profile.profile_id='profile-current';profile.name='当前准则';
 const groups=(options.groupNames??['Group A']).map((name,index)=>({group_id:'group-'+index,name,rules:[] as Json[]}));
 const rule=newRule();rule.rule_id='rule-current';rule.name='Rule current';rule.judgement_interval.requirement=options.mode??'CHECK_ONCE';rule.assertion={logic:'AND',criteria:copy(criteria)};if(options.maxAge!==undefined)rule.timing.maximum_data_age_ms=options.maxAge;
 groups[0].rules=[rule];profile.groups=groups;profile.update_reminder={enabled:true,threshold_seconds:5};return profile;
}
function criterion(definition:Json,value:string|number,raw=false){
 if(raw)return normalizeCriterion({...newCriterion(definition),op:'equal',target_configured:true,value_source:'RAW',raw_target:String(value)},false,definition,[definition]);
 return normalizeCriterion({...newCriterion(definition),op:'equal',target_configured:true,value_source:'ENGINEERING',value},false,definition,[definition]);
}
function makeTemplate(templateId:string,name:string,definition:Json){
 const rule=newRule(definition);rule.rule_id='template-rule-'+templateId;rule.name='Template rule';rule.assertion.criteria=[criterion(definition,1)];
 const profile=newProfile();profile.profile_id='template-profile-'+templateId;profile.name=name;profile.groups[0].rules=[rule];
 return {templateId,name,folder:'Examples',description:'',profile};
}
function Harness({controller,picker,definitions}:{controller:MonitorController;picker:Picker;definitions:Json[]}){
 const state=React.useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getSnapshot) as MonitorState;
 const close=()=>controller.patch({dialog:undefined});
 const confirmation=state.dialog?.kind==='confirm'?state.dialog:undefined;
 const confirm=confirmation?React.createElement(Modal,{title:confirmation.title,onClose:close,children:React.createElement('p',null,confirmation.message),footer:React.createElement('button',{onClick:()=>{close();confirmation.action?.();}},'确定')}):null;
 return React.createElement(DialogErrorContext.Provider,{value:state.error},
  state.editor?React.createElement(ProfileEditor,{controller,state,picker}):null,
  state.dialog?.kind==='insert-templates'?React.createElement(TemplateInsert,{controller,state,definitions,onClose:close}):null,
  confirm);
}
function ExplorerTemplateDialogHost({controller}:{controller:MonitorController}){
 const state=React.useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getSnapshot);
 if(state.dialog?.kind!=='template-detail')return null;
 const close=()=>controller.patch({dialog:undefined});
 return React.createElement('div',{role:'dialog','aria-label':'监视模板'},React.createElement('p',null,state.dialog.template.name),React.createElement('button',{onClick:close},'关闭详情'));
}
async function createHarness(profile:Json,options:{runtime?:string;templates?:Json[];definitions?:Json[];deferTemplateCompose?:boolean;validation?:Json}={}){
 const definitions=options.definitions??[{id:'A',name:'Channel A',dataType:'Float64',unit:'V'},{id:'B',name:'Channel B',dataType:'Float64',unit:'V'}],templates=options.templates??[],calls:ServiceCall[]=[],saves:Json[]=[],templateCompositions:TemplateComposition[]=[];
 const call=async(op:string,args:Json):Promise<Json>=>{
  calls.push({op,args:copy(args)});
  if(op==='list')return {status:'OK',profiles:[],binding:{resource_id:'protocol-resource'},activeCount:0};
  if(op==='templates')return {status:'OK',templates:copy(templates),folders:['Examples']};
  if(op==='workspace')return {status:'OK',sessions:[],activeCount:0,activeAlarmCount:0};
  if(op==='events')return {status:'OK',events:[]};
  if(op==='validate')return {status:'OK',profile:args.profile,validation:options.validation??{status:'OK',errors:[],warnings:[]}};
  if(op==='save'){saves.push(copy(args.profile));return {status:'OK',profile:args.profile};}
  if(op==='template.compose'){
   const result=copy(args.profile),ids=(args.templateIds??[]) as string[];result.groups??=[];
   for(const id of ids){const selected=templates.find(t=>t.templateId===id);if(selected)result.groups.push(...independent(selected.profile).groups);}
   const response={status:'OK',profile:result};if(options.deferTemplateCompose){let finish!:(value:Json)=>void;const done=new Promise<Json>(resolve=>{finish=resolve;});templateCompositions.push({resolve:()=>finish(response),done});return await done;}return response;
  }
  return {status:'OK',profile:args.profile};
 };
 const controller=new MonitorController(call);controller.selectModel('model-current');
 await waitFor(()=>{assert.equal(controller.getSnapshot().phase,'ready');assert.equal(controller.getSnapshot().busy,'');});
 controller.patch({runtime:{state:'STOPPED',profileId:profile.profile_id},binding:{resource_id:'protocol-resource'},protocol:{resourceId:'protocol-resource'},templates,phase:'ready'});
 controller.open(profile);
 if(options.runtime)controller.patch({runtime:{state:options.runtime,profileId:profile.profile_id}});
 const picker:Picker={definitions:()=>definitions,browse:(max,ids,done)=>done(definitions.filter(def=>!max||ids.includes(def.id)).slice(0,max||undefined))};
 const ui=render(React.createElement(Harness,{controller,picker,definitions}));
 return {controller,calls,saves,definitions,templates,picker,templateCompositions,...ui};
}

test('RAW UInt64 target remains exact in the rendered editor and formal save',async()=>{
 const definition={id:'U64',name:'Counter',dataType:'UInt64'};
 for(const rawTarget of ['9007199254740993','18446744073709551615','0xFFFFFFFFFFFFFFFF']){
  const profile=makeProfile([criterion(definition,rawTarget,true)]),h=await createHarness(profile,{definitions:[definition]});
  const table=screen.getByRole('table'),row=within(table).getAllByRole('row')[1];fireEvent.click(row);fireEvent.click(screen.getByRole('button',{name:'编辑'}));
  const dialog=screen.getByRole('dialog',{name:'编辑判据'}),target=within(dialog).getByLabelText('目标值') as HTMLInputElement;
  assert.equal(target.value,rawTarget);fireEvent.change(target,{target:{value:rawTarget}});fireEvent.click(within(dialog).getByRole('button',{name:'应用判据'}));
  assert.equal(h.controller.getSnapshot().editor?.profile.groups[0].rules[0].assertion.criteria[0].raw_target,rawTarget);
  fireEvent.click(screen.getByRole('button',{name:'保存'}));await waitFor(()=>assert.equal(h.saves.length,1));
  assert.equal(h.saves[0].groups[0].rules[0].assertion.criteria[0].raw_target,rawTarget);assert.equal(h.saves[0].groups[0].rules[0].assertion.criteria[0].value,undefined);cleanup();
 }
});

test('removing a group through the real editor dialog retains both rules in ungrouped',async()=>{
 const first=newRule(),second=newRule();first.rule_id='rule-one';second.rule_id='rule-two';
 const profile=makeProfile([],{groupNames:['Group A','Group B']});profile.groups[0].rules=[first,second];profile.groups[1].rules=[];
 const h=await createHarness(profile);const tree=screen.getByRole('navigation',{name:'监视规则树'}),group=within(tree).getByRole('button',{name:'Group A'});
 fireEvent.contextMenu(group);fireEvent.click(screen.getByRole('button',{name:'删除分组'}));fireEvent.click(screen.getByRole('button',{name:'确定'}));
 const saved=h.controller.getSnapshot().editor!.profile.groups.find((value:Json)=>value.group_id==='__vtm_internal_ungrouped__');
 assert.equal(saved.rules.length,2);assert.deepEqual(saved.rules.map((rule:Json)=>rule.rule_id),['rule-one','rule-two']);
});

test('RUNNING and PAUSED disable every visible profile and rule edit entry',async()=>{
 for(const runtime of ['RUNNING','PAUSED']){
  const profile=makeProfile([criterion({id:'A',name:'Channel A',dataType:'Float64'},2)],{maxAge:1500}),h=await createHarness(profile);
  fireEvent.contextMenu(screen.getByRole('button',{name:'Rule current'}));act(()=>h.controller.patch({runtime:{state:runtime,profileId:profile.profile_id}}));assert.equal(h.controller.getSnapshot().runtime.state,runtime);assert.equal(document.querySelector('.vtsm-editor-fields')?.hasAttribute('disabled'),true,runtime+' editor fieldset lock');
  for(const name of ['监视准则','说明','启用无更新提醒','规则名称','判读模式','数据有效期']){const controls=screen.getAllByLabelText(name) as (HTMLInputElement|HTMLSelectElement)[];assert.ok(controls.length>0,runtime+': '+name+' is rendered');for(const control of controls)assert.equal(control.matches(':disabled'),true,runtime+': '+name);}
  for(const name of ['新增分组','新增规则','插入模板…','应用当前规则','另存为','保存']){const buttons=screen.getAllByRole('button',{name}) as HTMLButtonElement[];assert.ok(buttons.length>0,runtime+': '+name+' is rendered');for(const button of buttons)assert.equal(button.disabled,true,runtime+': '+name);}
  const ruleButton=screen.getByRole('button',{name:'Rule current'});fireEvent.contextMenu(ruleButton);
  for(const name of ['复制规则','删除规则','上移','下移']){const buttons=screen.getAllByRole('button',{name}) as HTMLButtonElement[];assert.ok(buttons.length>0,runtime+': '+name+' is rendered');for(const button of buttons)assert.equal(button.disabled,true,runtime+': '+name);}
  cleanup();
 }
});

test('record-changes mode keeps editable data-validity age and wheel does not change it',async()=>{
 const definition={id:'A',name:'Channel A',dataType:'Float64'},recordCriterion=normalizeCriterion({...newCriterion(definition),content_type:'CHANGE_EVENT',target_configured:false},true,definition,[definition]);
 const profile=makeProfile([recordCriterion],{mode:'RECORD_CHANGES',maxAge:1500}),h=await createHarness(profile,{definitions:[definition]});
 const age=screen.getByLabelText('数据有效期') as HTMLInputElement;assert.equal(age.disabled,false);assert.equal(age.value,'1.5');
 fireEvent.focus(age);fireEvent.wheel(age,{deltaY:120});assert.notEqual(document.activeElement,age);
 fireEvent.change(age,{target:{value:'2.75'}});assert.equal(h.controller.getSnapshot().editor!.profile.groups[0].rules[0].timing.maximum_data_age_ms,2750);
});

test('criterion mode drafts and nested tolerance modal keep cancellation isolated',async()=>{
 const definition={id:'A',name:'Channel A',dataType:'Float64'},profile=makeProfile([criterion(definition,4)]),h=await createHarness(profile,{definitions:[definition]});
 const mode=screen.getByLabelText('判读模式');fireEvent.change(mode,{target:{value:'RECORD_CHANGES'}});fireEvent.change(mode,{target:{value:'CHECK_ONCE'}});
 assert.equal(h.controller.getSnapshot().editor!.profile.groups[0].rules[0].assertion.criteria[0].value,4);
 const row=within(screen.getByRole('table')).getAllByRole('row')[1];fireEvent.click(row);fireEvent.click(screen.getByRole('button',{name:'编辑'}));
 const criterionDialog=screen.getByRole('dialog',{name:'编辑判据'});fireEvent.click(within(criterionDialog).getByRole('button',{name:'容差…'}));
 const tolerance=screen.getByRole('dialog',{name:'容差'});fireEvent.change(within(tolerance).getByLabelText('容差类型'),{target:{value:'percentage'}});fireEvent.change(within(tolerance).getByLabelText('容差（0 表示不设置）'),{target:{value:'15'}});fireEvent.click(within(tolerance).getByRole('button',{name:'取消'}));
 fireEvent.click(within(criterionDialog).getByRole('button',{name:'应用判据'}));
 const saved=h.controller.getSnapshot().editor!.profile.groups[0].rules[0].assertion.criteria[0];assert.equal(saved.tolerance_mode,'none');assert.equal(saved.relative_tolerance,undefined);
});

test('condition and criterion dialogs cancel one level at a time and block Ctrl+S',async()=>{
 const definition={id:'A',name:'Channel A',dataType:'Float64'},startCriterion=criterion(definition,5),profile=makeProfile([criterion(definition,2)]),rule=profile.groups[0].rules[0];rule.judgement_interval.start.type='CONDITION';rule.judgement_interval.start.criteria=[startCriterion];
 const h=await createHarness(profile,{definitions:[definition]}),before=h.calls.filter(call=>['save','validate'].includes(call.op)).length;
 fireEvent.click(screen.getByRole('button',{name:'编辑条件'}));const boundary=screen.getByRole('dialog',{name:'编辑开始条件'});fireEvent.click(within(boundary).getByRole('button',{name:/^新增$/}));const criterionDialog=screen.getByRole('dialog',{name:'新增判据'});
 fireEvent.keyDown(window,{key:'s',ctrlKey:true});await new Promise(resolve=>setTimeout(resolve,0));assert.ok(screen.getByRole('dialog',{name:'新增判据'}));assert.equal(h.calls.filter(call=>['save','validate'].includes(call.op)).length,before);
 fireEvent(criterionDialog,new dom.window.Event('cancel',{bubbles:true,cancelable:true}));await waitFor(()=>assert.equal(screen.queryByRole('dialog',{name:'新增判据'}),null));
 assert.ok(screen.getByRole('dialog',{name:'编辑开始条件'}));assert.equal(h.controller.getSnapshot().editor!.profile.groups[0].rules[0].judgement_interval.start.criteria.length,1);
 const openBoundary=screen.getByRole('dialog',{name:'编辑开始条件'});fireEvent(openBoundary,new dom.window.Event('cancel',{bubbles:true,cancelable:true}));await waitFor(()=>assert.equal(screen.queryByRole('dialog',{name:'编辑开始条件'}),null));
 assert.ok(screen.getByRole('dialog',{name:'监视准则编辑器'}));assert.equal(h.controller.getSnapshot().editor!.boundary,undefined);assert.equal(h.calls.filter(call=>['save','validate'].includes(call.op)).length,before);
});

test('advanced-settings cancel does not apply changes to the outer criterion draft',async()=>{
 const definitions=[{id:'A',name:'Channel A',dataType:'Float64'},{id:'B',name:'Channel B',dataType:'Float64'}],calculated=normalizeCriterion({...newCriterion(),calculation:{method:'SUM',telemetry_ids:['A','B']},op:'equal',target_configured:true,value:3},false,undefined,definitions),profile=makeProfile([calculated]),h=await createHarness(profile,{definitions});
 const row=within(screen.getByRole('table')).getAllByRole('row')[1];fireEvent.click(row);fireEvent.click(screen.getByRole('button',{name:'编辑'}));const criterionDialog=screen.getByRole('dialog',{name:'编辑判据'});
 fireEvent.click(within(criterionDialog).getByRole('button',{name:'高级设置…'}));const advanced=screen.getByRole('dialog',{name:'高级设置'}),skew=within(advanced).getByLabelText(/最大采样时差/);fireEvent.change(skew,{target:{value:'250'}});
 fireEvent.click(within(advanced).getByRole('button',{name:'关闭高级设置'}));await waitFor(()=>assert.equal(screen.queryByRole('dialog',{name:'高级设置'}),null));
 fireEvent.click(within(criterionDialog).getByRole('button',{name:'应用判据'}));assert.equal(h.controller.getSnapshot().editor!.profile.groups[0].rules[0].assertion.criteria[0].calculation.maximum_skew_ms,undefined);
});

test('criterion context actions and Delete key operate on the selected row; invalid target focuses its field',async()=>{
 const definition={id:'A',name:'Channel A',dataType:'Float64'},profile=makeProfile([criterion(definition,2)]),h=await createHarness(profile,{definitions:[definition]});
 let row=within(screen.getByRole('table')).getAllByRole('row')[1];fireEvent.contextMenu(row);assert.ok(screen.getByRole('button',{name:'删除判据'}));fireEvent.click(screen.getByRole('button',{name:'复制判据'}));
 assert.equal(h.controller.getSnapshot().editor!.profile.groups[0].rules[0].assertion.criteria.length,2);row=within(screen.getByRole('table')).getAllByRole('row')[1];row.focus();fireEvent.keyDown(row,{key:'Delete'});
 assert.equal(h.controller.getSnapshot().editor!.profile.groups[0].rules[0].assertion.criteria.length,1);cleanup();
 const invalid=makeProfile([newCriterion(definition)]),invalidHarness=await createHarness(invalid,{definitions:[definition]});
 row=within(screen.getByRole('table')).getAllByRole('row')[1];fireEvent.click(row);fireEvent.click(screen.getByRole('button',{name:'编辑'}));const dialog=screen.getByRole('dialog',{name:'编辑判据'}),target=within(dialog).getByLabelText('目标值');fireEvent.click(within(dialog).getByRole('button',{name:'应用判据'}));
 await waitFor(()=>assert.equal(document.activeElement,target));assert.ok(screen.getAllByRole('alert').every((alert:HTMLElement)=>/目标值/.test(alert.textContent??'')));cleanup();
});

test('template search, telemetry reference filtering and insertion preserve separate identities',async()=>{
 const definition={id:'A',name:'Channel Alpha',dataType:'Float64'},template=makeTemplate('template-alpha','Alpha monitor',definition),profile=makeProfile([criterion(definition,2)]),h=await createHarness(profile,{templates:[template],definitions:[definition],deferTemplateCompose:true});
 act(()=>h.controller.patch({dialog:{kind:'insert-templates',ids:[]}}));
 const templateSearch=screen.getByLabelText('搜索模板名称或文件夹');fireEvent.change(templateSearch,{target:{value:'Alpha'}});
 const checkbox=screen.getByRole('checkbox',{name:/Alpha monitor/}) as HTMLInputElement;fireEvent.click(checkbox);await waitFor(()=>assert.equal((screen.getByRole('checkbox',{name:/Alpha monitor/}) as HTMLInputElement).checked,true));await waitFor(()=>assert.equal(h.templateCompositions.length,1));const previewRequest=h.templateCompositions[0];await act(async()=>{previewRequest.resolve();await previewRequest.done;await new Promise(resolve=>setTimeout(resolve,0));});await waitFor(()=>assert.ok(screen.getByText(/Template rule/)));
 fireEvent.click(screen.getByRole('tab',{name:'涉及遥测'}));
 const refs=screen.getByLabelText('搜索涉及遥测');assert.ok(document.querySelector('.vtsm-template-list'));assert.ok(document.querySelector('.vtsm-template-insert-preview'));assert.ok(document.querySelector('.vtsm-telemetry-references'));
 assert.equal(document.querySelectorAll('.vtsm-telemetry-references article').length,1);fireEvent.change(refs,{target:{value:'no match'}});assert.equal(document.querySelectorAll('.vtsm-telemetry-references article').length,0);
 fireEvent.change(refs,{target:{value:'A'}});fireEvent.click(screen.getByRole('button',{name:'插入当前准则'}));await waitFor(()=>assert.equal(h.templateCompositions.length,2));const insertRequest=h.templateCompositions[1];await act(async()=>{insertRequest.resolve();await insertRequest.done;await new Promise(resolve=>setTimeout(resolve,0));await waitFor(()=>assert.equal(h.controller.getSnapshot().editor!.profile.groups.length,2));await waitFor(()=>assert.equal(h.controller.getSnapshot().busy,''));});
 assert.equal(h.controller.getSnapshot().editor!.profile.profile_id,'profile-current');assert.equal(h.templates[0].profile.profile_id,'template-profile-template-alpha');assert.notEqual(h.controller.getSnapshot().editor!.profile.groups[1].group_id,h.templates[0].profile.groups[0].group_id);
});

test('template insertion X close discards the picker state without changing the editor profile',async()=>{
 const definition={id:'A',name:'Channel A',dataType:'Float64'},template=makeTemplate('template-close','Template Close',definition),profile=makeProfile([criterion(definition,2)]),h=await createHarness(profile,{templates:[template],definitions:[definition]});act(()=>h.controller.patch({dialog:{kind:'insert-templates',ids:[]}}));
 fireEvent.change(screen.getByLabelText('搜索模板名称或文件夹'),{target:{value:'Template'}});assert.ok(screen.getByRole('checkbox',{name:/Template Close/}));fireEvent.click(screen.getByRole('button',{name:'关闭插入监视模板'}));
 assert.equal(h.controller.getSnapshot().dialog,undefined);assert.equal(h.controller.getSnapshot().editor!.profile.groups.length,1);assert.equal(h.controller.getSnapshot().editor!.profile.groups[0].rules.length,1);assert.equal(h.calls.some(call=>call.op==='template.compose'),false);assert.ok(screen.getByRole('dialog',{name:'监视准则编辑器'}));
});

test('actual Explorer left-click closes its template context menu before opening details',async()=>{
 const definition={id:'A',name:'Channel A',dataType:'Float64'},template=makeTemplate('template-menu','Alpha template',definition),profile=makeProfile([criterion(definition,1)]),h=await createHarness(profile,{templates:[template],definitions:[definition]});cleanup();h.controller.setExplorer('templates');
 render(React.createElement(React.Fragment,null,React.createElement(Explorer,{controller:h.controller}),React.createElement(ExplorerTemplateDialogHost,{controller:h.controller})));
 const row=screen.getByRole('button',{name:/Alpha template/});fireEvent.contextMenu(row);assert.ok(document.querySelector('.vtsm-context[role="menu"]'));
 fireEvent.click(row);assert.equal(h.controller.getSnapshot().dialog?.kind,'template-detail');assert.ok(screen.getByRole('dialog',{name:'监视模板'}));assert.equal(Boolean(document.querySelector('.vtsm-context[role="menu"]')),false,'template context menu remained under the detail dialog');
 fireEvent.click(screen.getByRole('button',{name:'关闭详情'}));assert.equal(h.controller.getSnapshot().dialog,undefined);assert.equal(screen.queryByRole('dialog',{name:'监视模板'}),null);assert.equal(document.querySelector('.vtsm-context[role="menu"]'),null);
});

test('monitoring editor CSS keeps template telemetry multi-column, previews bounded, and rows separated',async()=>{
 const cssDom=new JSDOM('<!doctype html><html><head></head><body></body></html>'),cssDocument=cssDom.window.document,stylesheet=await readFile(new URL('../packages/vtsuite-monitoring/src/styles.css',import.meta.url),'utf8'),style=cssDocument.createElement('style'),dialog=cssDocument.createElement('dialog');style.textContent=stylesheet;cssDocument.head.append(style);dialog.className='vtsm-dialog wide';
 const bodyRegion=cssDocument.createElement('div');bodyRegion.className='vtsm-dialog-body';const footer=cssDocument.createElement('footer'),actions=cssDocument.createElement('div'),save=cssDocument.createElement('div');actions.className='vtsm-editor-action-row';save.className='vtsm-editor-save-row';footer.append(actions,save);dialog.append(bodyRegion,footer);
 const template=cssDocument.createElement('div'),section=cssDocument.createElement('section'),preview=cssDocument.createElement('div'),references=cssDocument.createElement('div');template.className='vtsm-template-insert';section.className='vtsm-template-section';preview.className='vtsm-template-insert-preview';references.className='vtsm-telemetry-references';
 const tablist=cssDocument.createElement('div');tablist.setAttribute('role','tablist');section.append(tablist,preview);preview.append(references);template.append(section);
 for(let i=0;i<120;i++){const item=cssDocument.createElement('article'),id=cssDocument.createElement('strong'),name=cssDocument.createElement('span');id.textContent='LONG_TELEMETRY_REFERENCE_'+i;name.textContent='Long telemetry name '+i;item.append(id,name);references.append(item);}
 const tree=cssDocument.createElement('nav');tree.className='vtsm-rule-tree';const groupRow=cssDocument.createElement('div');groupRow.className='vtsm-group-row';const toggle=cssDocument.createElement('button');toggle.className='vtsm-group-toggle';const groupName=cssDocument.createElement('button');groupRow.append(toggle,groupName);tree.append(groupRow);
 const criteria=cssDocument.createElement('div');criteria.className='vtsm-criteria-scroll';const table=cssDocument.createElement('table'),body=cssDocument.createElement('tbody'),row=cssDocument.createElement('tr'),cell=cssDocument.createElement('td'),name=cssDocument.createElement('span'),id=cssDocument.createElement('small');name.textContent='Very long telemetry name';id.textContent='VERY_LONG_ID';cell.append(name,id);row.append(cell);body.append(row);table.append(body);criteria.append(table);dialog.append(template,tree,criteria);cssDocument.body.append(dialog);
 try{const computed=cssDom.window.getComputedStyle;const referenceStyle=computed(references),footerStyle=computed(footer),dialogStyle=computed(dialog),bodyStyle=computed(bodyRegion);assert.equal(references.querySelectorAll('article').length,120);assert.equal(referenceStyle.display,'grid');assert.match(referenceStyle.gridTemplateColumns,/repeat\(auto-fill/);assert.equal(computed(preview).overflow,'auto');assert.match(computed(preview).maxHeight,/55vh/);assert.equal(footerStyle.flexDirection,'column');assert.equal(dialogStyle.maxWidth,'calc(100vw - 24px)');assert.equal(dialogStyle.maxHeight,'calc(100vh - 32px)');assert.equal(bodyStyle.overflow,'auto');assert.equal(bodyStyle.maxHeight,'calc(100vh - 140px)');assert.equal(computed(groupRow).display,'flex');assert.equal(computed(name).display,'block');assert.equal(computed(id).display,'block');}
 finally{style.remove();dialog.remove();cssDom.window.close();}
});

test('save locates an invalid target in the last rule and focuses it after opening the criterion editor',async()=>{
 const definition={id:'A',name:'Channel A',dataType:'Float64'},profile=makeProfile([criterion(definition,1)]);profile.groups[0].rules[0].rule_id='rule-0';profile.groups[0].rules[0].name='Rule 0';
 for(let i=1;i<39;i++){const rule=newRule(definition);rule.rule_id='rule-'+i;rule.name='Rule '+i;rule.assertion.criteria[0]=criterion(definition,i);profile.groups[0].rules.push(rule);}
 const invalidRule=newRule(definition);invalidRule.rule_id='rule-last';invalidRule.name='Final invalid rule';invalidRule.assertion.criteria[0]={...criterion(definition,1),criterion_id:'criterion-last',value:Number.NaN,target_configured:true};profile.groups[0].rules.push(invalidRule);
 const h=await createHarness(profile,{definitions:[definition]});scrollTargets=[];
 await act(async()=>{fireEvent.click(screen.getByRole('button',{name:'保存'}));await new Promise(resolve=>setTimeout(resolve,0));});
 await waitFor(()=>assert.equal(h.controller.getSnapshot().editor?.selected,'rule-last'));
 const dialog=screen.getByRole('dialog',{name:'编辑判据'}),target=within(dialog).getByLabelText('目标值') as HTMLInputElement;
 assert.equal(h.controller.getSnapshot().editor?.criterion?.ruleId,'rule-last');assert.equal(h.controller.getSnapshot().editor?.criterion?.value.criterion_id,'criterion-last');assert.equal(document.activeElement,target);assert.ok(scrollTargets.includes(target));
});

test('Native missing-telemetry validation locates the rule and focuses its telemetry field',async()=>{
 const f=await remediationFixture(),definition=field('A','Float64',{declaredLength:8,name:'Channel A'});let controller:MonitorController|undefined;
 try{
  const modelId=f.modelA.id,resourceId=await f.open(modelId,[definition]),profile=makeProfile([criterion(definition,1)]);profile.groups[0].rules[0].rule_id='rule-0';profile.groups[0].rules[0].name='Rule 0';
  for(let i=1;i<39;i++){const rule=newRule(definition);rule.rule_id='rule-'+i;rule.name='Rule '+i;rule.assertion.criteria[0]=criterion(definition,i);profile.groups[0].rules.push(rule);}
  const invalidRule=newRule(definition);invalidRule.rule_id='rule-last';invalidRule.name='Final invalid reference';invalidRule.assertion.criteria[0]={...criterion(definition,1),criterion_id:'criterion-last',telemetry_id:'MISSING'};profile.groups[0].rules.push(invalidRule);
  controller=new MonitorController(async(op,args)=>f.call(modelId,'monitor.'+op,args));controller.selectModel(modelId);await waitFor(()=>{assert.equal(controller!.getSnapshot().phase,'ready');assert.equal(controller!.getSnapshot().busy,'');});controller.open(profile);let saveTask=Promise.resolve();const run=controller.run.bind(controller);controller.run=((label,fn,requestModelId)=>{const task=run(label,fn,requestModelId);if(label==='保存准则')saveTask=task;return task;}) as MonitorController['run'];
  const picker:Picker={definitions:()=>[definition],browse:(max,ids,done)=>done([definition])};render(React.createElement(Harness,{controller,picker,definitions:[definition]}));scrollTargets=[];
  await act(async()=>{fireEvent.click(screen.getByRole('button',{name:'保存'}));await saveTask;});
  assert.equal(controller.getSnapshot().editor?.selected,'rule-last');assert.equal(controller.getSnapshot().editor?.criterion?.ruleId,'rule-last');assert.equal(controller.getSnapshot().busy,'');
  const dialog=screen.getByRole('dialog',{name:'编辑判据'}),telemetry=within(dialog).getByLabelText('搜索遥测变量') as HTMLInputElement;
  assert.equal(controller.getSnapshot().editor?.criterion?.value.criterion_id,'criterion-last');assert.equal(controller.getSnapshot().errorLocation?.field,'telemetry');assert.equal(controller.getSnapshot().errorLocation?.telemetryId,'MISSING');assert.equal(document.activeElement,telemetry);assert.ok(scrollTargets.includes(telemetry));
 }finally{cleanup();await f.dispose();}
});

test('Native validation issues target the exact second rule when rule names are duplicated',async()=>{
 const definition={id:'A',name:'Channel A',dataType:'Float64'},profile=makeProfile([criterion(definition,1)]),first=profile.groups[0].rules[0];first.rule_id='duplicate-first';first.name='Duplicate rule';
 const second=newRule(definition);second.rule_id='duplicate-second';second.name='Duplicate rule';second.assertion.criteria[0]={...criterion(definition,1),criterion_id:'criterion-second',telemetry_id:'MISSING'};profile.groups[0].rules=[first,second];
 const message='Duplicate rule：遥测不存在或不唯一：MISSING',h=await createHarness(profile,{definitions:[definition],validation:{status:'ERROR',errors:[message],warnings:[],issues:[{severity:'error',message,location:{ruleId:'duplicate-second',ruleName:'Duplicate rule',criterionId:'criterion-second',section:'assertion',field:'telemetry',telemetryId:'MISSING'}}]}});scrollTargets=[];let saveTask=Promise.resolve();const run=h.controller.run.bind(h.controller);h.controller.run=((label,fn,modelId)=>{const task=run(label,fn,modelId);if(label==='保存准则')saveTask=task;return task;}) as MonitorController['run'];
 await act(async()=>{fireEvent.click(screen.getByRole('button',{name:'保存'}));await saveTask;});
 assert.equal(h.controller.getSnapshot().editor?.selected,'duplicate-second');assert.equal(h.controller.getSnapshot().editor?.criterion?.ruleId,'duplicate-second');assert.equal(h.controller.getSnapshot().editor?.criterion?.value.criterion_id,'criterion-second');
 const dialog=screen.getByRole('dialog',{name:'编辑判据'}),telemetry=within(dialog).getByLabelText('搜索遥测变量');assert.equal(document.activeElement,telemetry);assert.ok(scrollTargets.includes(telemetry));
});

test('timing error on rule 150 keeps a NaN data-age draft enabled and focuses it after save',async()=>{
 const definition={id:'A',name:'Channel A',dataType:'Float64'},profile=makeProfile([criterion(definition,1)]),rules:Json[]=[];
 for(let i=1;i<=150;i++){const rule=newRule(definition);rule.rule_id=`rule-${String(i).padStart(3,'0')}`;rule.name=`Rule ${String(i).padStart(3,'0')}`;rule.assertion.criteria[0]=criterion(definition,i);rules.push(rule);}profile.groups[0].rules=rules;
 const h=await createHarness(profile,{definitions:[definition]});let saveTask=Promise.resolve();const run=h.controller.run.bind(h.controller);h.controller.run=((label,fn,modelId)=>{const task=run(label,fn,modelId);if(label==='保存准则')saveTask=task;return task;}) as MonitorController['run'];fireEvent.click(screen.getByRole('button',{name:'Rule 150'}));
 const toggle=screen.getByLabelText('启用数据有效期') as HTMLInputElement;fireEvent.click(toggle);let age=screen.getByLabelText('数据有效期') as HTMLInputElement;assert.equal(age.disabled,false);fireEvent.change(age,{target:{value:''}});
 assert.ok(Number.isNaN(h.controller.getSnapshot().editor!.profile.groups[0].rules[149].timing.maximum_data_age_ms));fireEvent.click(screen.getByRole('button',{name:'Rule 001'}));scrollTargets=[];
 await act(async()=>{fireEvent.click(screen.getByRole('button',{name:'保存'}));await saveTask;});
 assert.equal(h.controller.getSnapshot().editor?.selected,'rule-150');assert.equal(h.controller.getSnapshot().errorLocation?.field,'maximum_data_age_ms');
 const enabled=screen.getByLabelText('启用数据有效期') as HTMLInputElement;age=screen.getByLabelText('数据有效期') as HTMLInputElement;assert.equal(enabled.checked,true);assert.equal(age.disabled,false);assert.equal(document.activeElement,age);assert.ok(scrollTargets.includes(age));
});

test('successful telemetry polling does not clear an editor validation error',async()=>{
 const definition={id:'A',name:'Channel A',dataType:'Float64'},profile=makeProfile([criterion(definition,1)]),h=await createHarness(profile,{definitions:[definition]});
 act(()=>h.controller.patch({selected:profile.profile_id,runtime:{state:'STOPPED'},error:'规则“Rule current”的目标值错误'}));
 await act(async()=>h.controller.poll());assert.equal(h.controller.getSnapshot().error,'规则“Rule current”的目标值错误');assert.ok(screen.getByRole('alert').textContent?.includes('目标值错误'));
});

test('seven calculation methods generated by the rendered editor pass Native validation and live judgment',async()=>{
 const f=await remediationFixture();let controller:MonitorController|undefined;
 try{
  const definitions=[field('A','Float64',{streamPosition:0,declaredLength:8,name:'Channel A',unit:'V'}),field('B','Float64',{streamPosition:8,declaredLength:8,name:'Channel B',unit:'V'})],resourceId=await f.open(f.modelA.id,definitions);
  controller=new MonitorController(async(op,args)=>f.call(f.modelA.id,'monitor.'+op,args));controller.selectModel(f.modelA.id);await waitFor(()=>assert.equal(controller!.getSnapshot().phase,'ready'));
  controller.open();const picker:Picker={definitions:()=>definitions,browse:(max,ids,done)=>done(definitions.filter(def=>!max||ids.includes(def.id)).slice(0,max||undefined))};
  render(React.createElement(Harness,{controller,picker,definitions}));
  const cases:[string,string[],string,string][]=[['SUM',['A','B'],'3','greater_equal'],['DIFFERENCE',['A','B'],'-1','greater_equal'],['NORM',['A','B'],'2.2','greater_equal'],['ABS',['A'],'1','greater_equal'],['MAX',['A','B'],'2','greater_equal'],['MIN',['A','B'],'1','greater_equal'],['SPREAD',['A','B'],'1','less_equal']];
  for(const [method,telemetryIds,targetValue,operator] of cases){
   fireEvent.click(screen.getByRole('button',{name:'新增规则'}));fireEvent.click(screen.getByRole('button',{name:/^新增$/}));
   const criterionDialog=screen.getByRole('dialog',{name:'新增判据'});fireEvent.change(within(criterionDialog).getByLabelText('判读方式'),{target:{value:method}});
   for(const id of telemetryIds){fireEvent.change(within(criterionDialog).getByLabelText('搜索遥测变量'),{target:{value:id}});fireEvent.click(within(criterionDialog).getByRole('button',{name:`${id} · Channel ${id}`}));fireEvent.click(within(criterionDialog).getByRole('button',{name:'添加'}));}
   fireEvent.change(within(criterionDialog).getByLabelText('目标值'),{target:{value:targetValue}});
   assert.equal((within(criterionDialog).getByLabelText('判据') as HTMLSelectElement).value,operator,method+' UI operation');
   fireEvent.click(within(criterionDialog).getByRole('button',{name:'应用判据'}));
   const rule:Json=controller.getSnapshot().editor!.profile.groups[0].rules.at(-1),criterionValue:Json=rule.assertion.criteria[0];
   assert.equal(criterionValue.calculation.method,method);assert.deepEqual(criterionValue.calculation.telemetry_ids,telemetryIds);assert.equal(criterionValue.telemetry_type,'Double');assert.equal(criterionValue.value,Number(targetValue));assert.equal(criterionValue.op,operator);
  }
  const modelId=f.modelA.id,profile=persistableProfile(controller.getSnapshot().editor!.profile),profileId=profile.profile_id;let validation:Json;
  await act(async()=>{validation=await controller!.request('validate',{profile},modelId);await controller!.save(false);});assert.equal(validation!.validation.status,'OK',JSON.stringify(validation!.validation));
  const saved=await f.call(modelId,'monitor.get',{profileId});assert.equal(saved.status,'OK');
  assert.equal(saved.profile.groups.flatMap((group:Json)=>group.rules).length,7);
  assert.equal((await controller.request('start',{profileId},modelId)).status,'OK');
  const bytes=new Uint8Array(16),view=new DataView(bytes.buffer);view.setFloat64(0,1,false);view.setFloat64(8,2,false);const hex=[...bytes].map(value=>value.toString(16).padStart(2,'0')).join('').toUpperCase();
  assert.equal((await f.call(modelId,'decode',{resourceId,hex,apply:true})).applied,true);
  const status=await f.call(modelId,'monitor.status',{profileId});
  for(const rule of saved.profile.groups.flatMap((group:Json)=>group.rules)){const item=status.runtime.rules.find((entry:Json)=>entry.ruleId===rule.rule_id);assert.ok(item,rule.name+' runtime entry');assert.equal(item.state,'PASSED',rule.name+': '+JSON.stringify(item.evidence));}
  assert.equal((await controller.request('stop',{profileId},modelId)).status,'OK');
 }finally{cleanup();await f.dispose();}
});
