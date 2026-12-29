import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import test from 'node:test';
import {makeSpecification, withSteps, type Specification, type Step} from '../packages/vtsuite-testing-ui/src/model.js';
import {removeSteps, singleStep, stepReferenceWarning} from '../packages/vtsuite-testing-ui/src/step-selection.js';
import {
  canGroupSteps, createStepGroup, dissolveStepGroup, dropGroupedSteps, duplicateGroupedSteps,
  groupSelection, moveGroupedSteps, moveStepGroup, moveToStepGroup, renameStepGroup, stepGroups,
} from '../packages/vtsuite-testing-ui/src/step-groups.js';
import {TestingController} from '../packages/vtsuite-testing-ui/src/controller.js';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {Review} from '../packages/vtsuite-testing-ui/src/review.js';
import {tcFixture} from './tc-fixtures.js';

const rows=(names='ABCDEFG'):Step[]=>Array.from(names,(id,i)=>({
  step_kind:'TEXT',step_name:id,step_id:id,sequence:i+1,
}));
const select=(ids:string)=>({ids:new Set(ids),active:ids[0],anchor:ids[0]});
const order=(steps:Step[])=>steps.map(s=>s.step_name).join('');
const blocks=(steps:Step[])=>stepGroups(steps).map(g=>g.ids.join(''));
const grouped=()=>createStepGroup(createStepGroup(rows(),select('BC'),'电源').steps,select('DEF'),'姿态').steps;

test('group, rename, dissolve and remove annotations without changing the step order or ID',()=>{
  const list=rows(), before=structuredClone(list);
  assert.equal(canGroupSteps(list,select('AC')),false);
  assert.equal(canGroupSteps(list,singleStep('')),false);
  assert.equal(createStepGroup(list,select('AC'),'一').steps,list);
  assert.equal(createStepGroup(list,select('AB'),' ').steps,list);
  const {steps}=createStepGroup(list,select('DCB'),'  初始状态  ');
  const [group]=stepGroups(steps);
  assert.deepEqual(group,{name:'初始状态',id:group.id,start:1,end:3,ids:['B','C','D']});
  assert.deepEqual(groupSelection(steps,group.id),select('BCD'));
  assert.equal(renameStepGroup(steps,group.id,'').steps,steps);
  assert.equal(renameStepGroup(steps,'absent','新名').steps,steps);
  const renamed=renameStepGroup(steps,group.id,'初始化').steps;
  assert.ok(renamed.slice(1,4).every(s=>s.step_group?.name==='初始化' && s.step_group.id===group.id));
  assert.deepEqual(dissolveStepGroup(renamed,group.id).steps,list);
  assert.deepEqual(list,before);
  assert.equal(steps[1].step_group?.name,'初始状态');
  assert.deepEqual(blocks(removeSteps(steps,select('C')).steps),['BD']);
});

test('new rows inherit only an interior group, explicit splits receive distinct stable IDs',()=>{
  const original=createStepGroup(rows(),select('BCDEF'),'场景').steps;
  const spec=withSteps(makeSpecification('M'),original);
  const inside=withSteps(spec,[...original.slice(0,2),...rows('XY'),...original.slice(2)]);
  assert.deepEqual(blocks(inside.steps),['BXYCDEF']);
  const outside=withSteps(spec,[...original.slice(0,6),...rows('XY'),...original.slice(6)]);
  assert.deepEqual(blocks(outside.steps),['BCDEF']);
  const removed=withSteps(spec,moveToStepGroup(original,select('D'),'').steps);
  const [left,right]=stepGroups(removed.steps);
  assert.deepEqual(blocks(removed.steps),['BC','EF']);
  assert.equal(left.id,original[1].step_group?.id);
  assert.notEqual(left.id,right.id);
  assert.equal(right.name,'场景 2');
  assert.deepEqual(withSteps(removed,removed.steps),removed);
  const split=createStepGroup(original,select('DE'),'切换').steps;
  assert.deepEqual(blocks(split),['BC','DE','F']);
  assert.equal(new Set(stepGroups(split).map(g=>g.id)).size,3);
  assert.equal(order(split),'ABCDEFG');
  assert.deepEqual(removed.steps.map(s=>s.sequence),[1,2,3,4,5,6,7]);
  assert.deepEqual(blocks(original),['BCDEF']);
});

test('moving into another group preserves adjacent order and only relocates the selected outsiders',()=>{
  const before=grouped();
  const [x,y]=stepGroups(before);
  const adjacent=moveToStepGroup(before,select('C'),y.id).steps;
  assert.equal(order(adjacent),'ABCDEFG');
  assert.deepEqual(blocks(adjacent),['B','CDEF']);
  const next=moveToStepGroup(before,select('GEB'),x.id).steps;
  assert.equal(order(next),'ABCEGDF');
  assert.deepEqual(blocks(next),['BCEG','DF']);
  assert.equal(moveToStepGroup(before,select('BC'),x.id).steps,before);
  assert.equal(moveToStepGroup(before,select('A'),'missing').steps,before);
  assert.deepEqual(blocks(before),['BC','DEF']);
});

test('whole-group nudges cross an entire neighbour, partial drags adopt the destination or leave the group',()=>{
  const before=grouped();
  const [x,y]=stepGroups(before);
  const first=moveStepGroup(before,x.id,-1);
  assert.equal(order(first.steps),'BCADEFG');
  assert.equal(moveStepGroup(first.steps,x.id,-1).steps,first.steps);
  const second=moveStepGroup(before,y.id,-1);
  assert.equal(order(second.steps),'ADEFBCG');
  assert.deepEqual(second.selection,select('DEF'));
  assert.deepEqual(stepGroups(second.steps).map(g=>g.id),[y.id,x.id]);
  assert.equal(order(moveStepGroup(before,x.id,1).steps),'ADEFBCG');
  assert.deepEqual(blocks(moveGroupedSteps(before,select('E'),-1).steps),['BC','EDF']);
  assert.deepEqual(blocks(dropGroupedSteps(before,select('B'),4).steps),['C','DBEF']);
  assert.deepEqual(blocks(dropGroupedSteps(before,select('B'),7).steps),['C','DEF']);
  assert.equal(dropGroupedSteps(before,select('BC'),2).steps,before);
  const split=dropGroupedSteps(before,select('BC'),4).steps;
  assert.equal(order(split),'ADBCEFG');
  assert.deepEqual(blocks(split),['D','BC','EF']);
  assert.equal(new Set(stepGroups(split).map(g=>g.id)).size,3);
});

test('copy forks a complete group and preserves jump targets, anchor semantics and payload independence',()=>{
  const list=grouped();
  Object.assign(list[1],{step_kind:'JUMP',target_step_id:'C'});
  Object.assign(list[2],{step_kind:'COMMAND',establishes_anchor:'T0',payload:{parameters:{count:42}}});
  const original=structuredClone(list);
  const {steps,selection}=duplicateGroupedSteps(list,select('CB'));
  assert.equal(order(steps),'ABCBCDEFG');
  const [x,y]=stepGroups(steps);
  assert.notEqual(x.id,y.id);
  assert.equal(y.name,'电源 副本');
  const again=duplicateGroupedSteps(steps,select('BC'));
  assert.deepEqual(stepGroups(again.steps).map(g=>g.name),['电源','电源 副本 2','电源 副本','姿态']);
  assert.deepEqual(selection.ids,new Set(y.ids));
  assert.equal(steps[3].target_step_id,steps[4].step_id);
  assert.equal(steps[4].establishes_anchor,undefined);
  assert.equal(stepReferenceWarning(steps,[]),'');
  steps[4].payload!.parameters!.count=30;
  assert.deepEqual(list,original);
  const part=duplicateGroupedSteps(list,select('B')).steps;
  assert.equal(stepGroups(part)[0].ids.length,3);
  assert.equal(stepGroups(part)[0].id,x.id);
});

test('native save, reopen, review and publication preserve group metadata on ordinary TEXT steps', {
  timeout:30000, skip:!existsSync(process.env.VTSUITE_TEST_RUNTIME ?? 'packages/vtsuite-all/runtime/vtsuite-runtime.exe'),
},async t=>{
  const f=await tcFixture().catch(error=>{
    if (error?.code==='RUNTIME_START_FAILED' && /IPC_LISTEN_FAILED/.test(error.message)) {
      t.skip('The host denied the isolated native IPC listener.');
      return undefined;
    }
    throw error;
  });
  if (!f) return;
  t.after(()=>f.dispose());
  await f.manager.acquire('step-groups-test',['test']);
  const scope={...f.scope,actor:{kind:'ui'}};
  const call=(method:string,args:Record<string,unknown>)=>f.manager.call(method,{scope,modelId:scope.modelId,...args});
  const spec=withSteps(makeSpecification(scope.modelId,'分组往返'),grouped());
  const specificationId=spec.specification_id;
  const saved=(await call('test.spec.saveDraft',{specification:spec})).specification as Specification;
  const reopened=(await call('test.spec.get',{specificationId})).specification as Specification;
  const pending=(await call('test.spec.submitReview',{specificationId,expectedRevision:saved.revision})).specification as Specification;
  const args={specificationId,expectedRevision:pending.revision};
  const review=await call('test.publish.review',args);
  const approved=(await f.manager.confirmOperatorAction('test.publish.approve',{
    scope,modelId:scope.modelId,...args,bindingMessage:review.bindingMessage,
  })).publication as {publication_revision:number};
  const publication=(await call('test.publish.get',{specificationId,publicationRevision:approved.publication_revision,viewOnly:true}))
    .publication as {specification:Specification};
  for (const snapshot of [saved,reopened,pending,publication.specification]) {
    assert.deepEqual(stepGroups(snapshot.steps),stepGroups(spec.steps));
    assert.deepEqual(snapshot.steps.map(s=>s.step_id),spec.steps.map(s=>s.step_id));
  }
});

test('the testing controller submits flat grouped steps unchanged and retains the serialized response',async()=>{
  const draft=withSteps(makeSpecification('M','分组保存'),grouped());
  let saved:Specification|undefined;
  const controller=new TestingController(async (_,method,args)=>{
    if (method==='test.spec.list') return {specifications:[]};
    if (method==='test.publish.list') return {publications:[]};
    assert.equal(method,'test.spec.saveDraft');
    saved=JSON.parse(JSON.stringify(args.specification));
    return {specification:saved};
  },async()=>{throw Error('unexpected action');});
  controller.selectModel('M');
  controller.patch({draft,dirty:true});
  await controller.save();
  assert.deepEqual(saved,draft);
  assert.deepEqual(controller.getSnapshot().draft,draft);
  assert.equal(controller.getSnapshot().dirty,false);
});

test('preview, preflight and publication render one heading per run without adding executable steps',()=>{
  const specification=withSteps(makeSpecification('M','查看'),grouped());
  const publication={specification,publication_revision:1,specification_id:specification.specification_id};
  for (const variant of [{specification,browsing:true},{specification,preflight:{errors:[],warnings:[],frozen_steps:[]}},{publication}]) {
    const html=renderToStaticMarkup(React.createElement(Review,{
      dirty:false,busy:false,publications:[],onAuthor(){},onCheck(){},onApprove(){},onSelectPublication(){},onLaunch(){},
      ...variant,
    }));
    assert.equal(html.match(/class="vt-review-group-tag">阶段</g)?.length,2);
    assert.equal(html.match(/class="vt-review-group-tag">结束</g)?.length,1);
    assert.equal(html.match(/aria-label="展开第 \d+ 步"/g)?.length,7);
    assert.equal(html.match(/<strong>结束条件<\/strong>/g)?.length,1);
    assert.match(html,/<strong>A<\/strong>.*电源.*<strong>B<\/strong>.*姿态.*<strong>D<\/strong>.*<strong>G<\/strong>/s);
    assert.doesNotMatch(html,/step-group-[0-9a-f]{20}/);
  }
});
