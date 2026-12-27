import test from 'node:test';
import assert from 'node:assert/strict';
import type { TelemetryBrowseRequest } from '../packages/vtsuite-library-ui/src/workbench.js';
import { authoringSelection, processRuleBrowser } from '../packages/vtsuite-testing-ui/src/authoring-selection.js';
import { makeSpecification } from '../packages/vtsuite-testing-ui/src/model.js';

function setup() {
  const origin = {modelId:'M', phase:'author' as const, draft:makeSpecification('M'), authorStepId:'S1'};
  const live = {...origin};
  const actions: string[] = [];
  const req = authoringSelection(origin, () => live, rows => actions.push(rows.map(r=>r.id).join(',')),
    () => actions.push('restore'), 2, '选择判据遥测');
  return {live, actions, req};
}

test('浏览已添加的单参后只回填原行一次，并按选择次序返回', () => {
  const {req,actions}=setup();
  assert.deepEqual(req.ids, []);
  assert.equal(req.max, 2);
  req.completed([{id:'B'},{id:'A'}]);
  req.completed([{id:'C'}]);
  req.cancelled();
  assert.deepEqual(actions,['B,A','restore']);
});

test('主动离开遥测面板不抢焦点，取消和超限均不改稿', () => {
  for (const mode of ['leave','cancel','empty','oversize']) {
    const {req,actions}=setup();
    if (mode==='oversize') req.completed([{},{},{}]);
    else if (mode==='empty') req.completed([]);
    else if (mode==='leave') req.cancelled(false);
    else req.cancelled();
    req.completed([{id:'B'}]);
    assert.deepEqual(actions,mode==='leave'?[]:['restore']);
  }
});

test('切换型号、步骤、编辑阶段或重新打开草稿后忽略迟到的选取结果', () => {
  for (const change of [{modelId:'N'},{authorEntry:2},{authorStepId:'S2'},{phase:'review'},{draft:makeSpecification('M')}]) {
    const {req,actions,live}=setup();
    Object.assign(live,change);
    req.completed([{id:'A'}]);
    assert.deepEqual(actions,[]);
  }
});

function processSetup(remote = false) {
  const origin = {modelId:'M', phase:'author' as const, draft:makeSpecification('M'), authorStepId:'S1',
    authorEntry:3, showMonitor:true};
  const live = {...origin};
  const results: (string[] | null)[] = [];
  let request!: TelemetryBrowseRequest, restored = 0;
  const browse = processRuleBrowser(origin, () => live, {
    remote, definitions: model => remote || model !== 'M' ? [] : [{id:'A'}, {id:'B'}],
    browse: req => { request = req; },
  }, () => { restored++; });
  const open = (max = 2, ids = ['B'], title?: string) => {
    browse(max, ids, rows => results.push(rows && rows.map(row => String(row.id))), title);
    return request;
  };
  return {open, results, live, restored: () => restored};
}

test('过程判读同窗和跨窗复用遥测显示，预选已有变量并保留差值顺序', () => {
  for (const remote of [false,true]) {
    const {open,results,restored} = processSetup(remote);
    const request = open();
    assert.deepEqual(request.ids,['B']);
    assert.equal(request.max,2);
    assert.equal(request.allowEmpty,true);
    request.completed([{id:'B'},{id:'A'}]);
    request.cancelled();
    assert.deepEqual(results,[['B','A']]);
    assert.equal(restored(),1);
  }
});

test('判据清空、取消及主动离开有别，对比曲线沿用独立的数量限制', () => {
  const {open,results,restored} = processSetup();
  open(1).completed([]);
  open(1).cancelled();
  open(0).cancelled(false);
  const report = open(30,[], '选择对比曲线');
  assert.equal(report.allowEmpty,false);
  assert.equal(report.max,30);
  assert.equal(report.title,'选择对比曲线');
  report.completed([{id:'A'}]);
  assert.deepEqual(results,[[],null,null,['A']]);
  assert.equal(restored(),3);
});

test('离开原规则或切换型号后，迟到结果只释放选取状态', () => {
  for (const change of [{modelId:'N'},{showMonitor:false},{authorEntry:4},{draft:makeSpecification('M')}]) {
    const {open,results,restored,live} = processSetup();
    const request = open();
    Object.assign(live,change);
    request.completed([{id:'A'}]);
    assert.deepEqual(results,[null]);
    assert.equal(restored(),0);
  }
});

test('协议缺失、遥测忙碌或同步取消均只结束一次选取', () => {
  const {live} = processSetup();
  for (const mode of ['empty','busy','cancel']) {
    let calls = 0;
    const browse = processRuleBrowser(live, () => live, {
      definitions: () => mode === 'empty' ? [] : [{id:'A'}],
      browse: request => {
        assert.notEqual(mode,'empty');
        if (mode === 'cancel') request.cancelled();
        return '正在选取';
      },
    }, () => {});
    const error = browse(1,[], rows => { assert.equal(rows,null); calls++; });
    assert.match(error || '', mode === 'empty' ? /加载协议/ : /正在选取/);
    assert.equal(calls,1);
  }
});
