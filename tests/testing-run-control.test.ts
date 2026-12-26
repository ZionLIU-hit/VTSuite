import test from 'node:test';
import assert from 'node:assert/strict';
import type { Call, Json, Run } from '../packages/vtsuite-testing-ui/src/model.js';
import { RunStops, queueDecision } from '../packages/vtsuite-testing-ui/src/run-control.js';
import { TestingController } from '../packages/vtsuite-testing-ui/src/controller.js';

const task: Run = { runId: 'A', mode: 'EXECUTE', status: 'RUNNING', steps: [], abnormals: [] };
const other: Run = { ...task, runId: 'B', mode: 'JUDGE' };

test('stopping an execution is single-flight until its own terminal snapshot, even after early acceptance', async () => {
  const stops = new RunStops();
  let accept!: (result: Json) => void;
  const reply = new Promise<Json>(resolve => { accept = resolve; });
  const calls: unknown[] = [];
  const call = (async (method, args) => { calls.push([method,args]); return reply; }) as Call;
  const pending = stops.request(task,call);
  assert.match(stops.getSnapshot().get('A')!.message, /停止请求中/);
  await stops.request(task,call);
  accept({stopPending:true,runId:'A'});
  assert.equal(await pending,undefined);
  assert.equal(stops.getSnapshot().get('A')!.message,'停止已受理，等待当前指令结束');
  const rows = stops.reconcile([{ ...other, status:'STOPPED' }]);
  assert.equal(rows.find(run => run.runId === 'A')?.status, 'RUNNING');
  stops.reconcile([{...task, status:'UNKNOWN'}]);
  await stops.request(task,call);
  assert.deepEqual(calls,[['test.execute.stop',{runId:'A', acceptPending:true}]]);
  assert.equal(stops.getSnapshot().size,1);
  stops.reconcile([{...task,status:'FAIL',failureCode:'STATE_UNCERTAIN'}]);
  assert.equal(stops.getSnapshot().size,0);
});

test('a rejected stop can be requested manually again, but wrong-task acknowledgements never replace state', async () => {
  const stops = new RunStops();
  await assert.rejects(stops.request(other,async () => { throw Error('offline'); }), /offline/);
  assert.equal(stops.getSnapshot().size,0);
  await assert.rejects(stops.request(other,(async () => ({run:{...task,status:'STOPPED'}})) as Call), /不一致/);
  const end = {...other,status:'STOPPED'};
  const result = await stops.request(other,(async (method,args) => {
    assert.equal(method,'test.judge.stop');
    assert.deepEqual(args,{runId:'B'});
    return {run:end};
  }) as Call);
  assert.equal(result,end);
  assert.equal(stops.getSnapshot().size,0);
});

test('the testing controller blocks new starts while a stop is pending but can still read snapshots', async () => {
  const calls: string[] = [];
  const c = new TestingController(async (_,method) => { calls.push(method); return {}; },
    async (_,method) => { calls.push(method); return {}; });
  c.selectModel('demo');
  const stops = c.getSnapshot().stops;
  await stops.request(task,(async () => ({stopPending:true,runId:'A'})) as Call);
  await assert.rejects(c.ui('demo','startExecution',{}),/停止/);
  await assert.rejects(c.ui('demo','confirmStep',{runId:'A'}),/停止/);
  await assert.rejects(c.call('demo')('test.judge.start'),/停止/);
  await assert.rejects(c.call('demo')('test.execute.resume',{runId:'A'}),/停止/);
  await c.call('demo')('test.run.snapshot');
  assert.deepEqual(calls.filter(method => !method.endsWith('.list')),['test.run.snapshot']);
  stops.reconcile([{...task,status:'STOPPED'}]);
  await c.ui('demo','startExecution',{});
  assert.equal(calls.at(-1),'startExecution');
});

test('automatic sequences require positive completion evidence and honor the ordinary failure preference', () => {
  for (const run of [undefined,task,{...task,status:'UNKNOWN'}]) assert.equal(queueDecision(run,false),'wait');
  assert.equal(queueDecision({...task,status:'STOPPED'},false),'stopped');
  assert.equal(queueDecision({...task,status:'FAIL',failureCode:'STATE_UNCERTAIN'},false),'uncertain');
  assert.equal(queueDecision({...task,status:'FAIL'},false),'advance');
  assert.equal(queueDecision({...task,status:'FAIL'},true),'failed');
  assert.equal(queueDecision({...task,status:'PASS'},true),'advance');
});

test('a late stop error cannot supersede a terminal snapshot or unlock another run', async () => {
  const stops = new RunStops();
  let reject!: (reason: Error) => void;
  const pending = stops.request(task, () => new Promise((_, fail) => { reject = fail; }));
  await stops.request(other, (async () => ({ run: other })) as Call);
  stops.reconcile([{...task,status:'STOPPED'},other]);
  reject(Error('delayed transport error'));
  assert.equal(await pending,undefined);
  assert.deepEqual([...stops.getSnapshot().keys()], ['B']);
  assert.equal(stops.reconcile([{ ...other, status:'UNKNOWN' }])[0].status,'RUNNING');
});
