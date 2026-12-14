import test from 'node:test';
import assert from 'node:assert/strict';
import { authoringSelection } from '../packages/vtsuite-testing-ui/src/authoring-selection.js';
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
  for (const change of [{modelId:'N'},{authorStepId:'S2'},{phase:'review'},{draft:makeSpecification('M')}]) {
    const {req,actions,live}=setup();
    Object.assign(live,change);
    req.completed([{id:'A'}]);
    assert.deepEqual(actions,[]);
  }
});
