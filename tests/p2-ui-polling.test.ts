import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as drain } from 'node:timers/promises';
import { MonitorController, type Call as MonitorCall } from '../packages/vtsuite-monitoring/src/controller.js';
import { ReportController } from '../packages/vtsuite-testing-ui/src/report-controller.js';
import { RunBoundaryStore } from '../packages/vtsuite-events/src/run-sends.js';
import type { VTSuiteEvent } from '../packages/vtsuite-events/src/types.js';
import type { Call } from '../packages/vtsuite-testing-ui/src/model.js';

async function monitor(host: object, read: MonitorCall, model = 'm', sessionId = 's', instance = 'i') {
  const runtime = {profileId:'p',sessionId,state:'RUNNING'};
  const c = new MonitorController(async (op, args) => {
    if (op === 'list') return {status:'OK',profiles:[{profile_id:'p',runtime}]};
    if (op === 'templates') return {status:'OK',templates:[],folders:[]};
    return read(op,args);
  },undefined,host,()=>instance);
  c.selectModel(model);
  await drain();
  return c;
}

test('ordinary monitoring reads status only and an unavailable history is independently retryable', async () => {
  let status = 0, events = 0;
  const c = await monitor({}, async (op,args) => {
    if (op === 'events') {
      events++;
      if (events === 1) throw Error('history unavailable');
      return {status:'OK',events:[{sessionId:args.sessionId}]};
    }
    assert.equal(op,'status');
    return {status:'OK',runtime:{profileId:'p',sessionId:'s',sequence:++status}};
  });
  await c.poll();
  assert.equal(events,0);
  assert.equal(c.getSnapshot().runtime.sequence,2);
  await assert.rejects(c.request('events',{profileId:'p',sessionId:'s'}), /history unavailable/);
  await c.poll();
  assert.equal(c.getSnapshot().runtime.sequence,3);
  assert.deepEqual((await c.request('events',{profileId:'p',sessionId:'s'})).events,[{sessionId:'s'}]);
  assert.equal(events,2);
});

test('same-key views share status at the fastest cadence and stop on last release', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date'],now:1000});
  const host = {};
  let reads = 0;
  const read = async () => ({status:'OK',runtime:{profileId:'p',sessionId:'s',sequence:++reads}});
  const a = await monitor(host,read), b = await monitor(host,read);
  reads = 0;
  const slow = a.watchStatus(900), fast = b.watchStatus(600);
  await drain();
  assert.equal(reads,1);
  t.mock.timers.tick(599); await drain(); assert.equal(reads,1);
  t.mock.timers.tick(1); await drain(); assert.equal(reads,2);
  assert.equal(a.getSnapshot().runtime.sequence,2);
  assert.equal(b.getSnapshot().runtime.sequence,2);
  fast();
  t.mock.timers.tick(899); await drain(); assert.equal(reads,2);
  t.mock.timers.tick(1); await drain(); assert.equal(reads,3);
  assert.equal(b.getSnapshot().runtime.sequence,2);
  slow();
  t.mock.timers.tick(9000); await drain(); assert.equal(reads,3);
});

test('status isolation includes instance, model, session and profile, with no late results after a move', async () => {
  const host = {};
  let reads = 0, block = false;
  let release!: () => void;
  const gate = new Promise<void>(resolve => {release=resolve;});
  const read: MonitorCall = async (_op,args) => {
    if (block) { reads++; await gate; }
    return {status:'OK',runtime:{profileId:args.profileId}};
  };
  const views = await Promise.all([
    monitor(host,read),monitor(host,read),monitor(host,read,'other'),monitor(host,read,'m','s','next'),
    monitor({},read),monitor(host,read,'m','s2'),monitor(host,read),
  ]);
  views[5].patch({runtime:{profileId:'p',sessionId:'s2'}});
  views[6].patch({selected:'other'});
  block = true;
  const pending = views.map(c => c.poll());
  assert.equal(reads,6);
  views[0].patch({selected:'other',runtime:{}});
  views[1].releaseWindow();
  release(); await Promise.all(pending);
  assert.deepEqual(views[0].getSnapshot().runtime,{});
  assert.equal(views[1].getSnapshot().modelId,'');
  assert.equal(views[6].getSnapshot().runtime.profileId,'other');
});

test('running summary and automatic reports share one read, never a detail or a stale connection', async t => {
  t.mock.timers.enable({apis:['Date'],now:1000});
  let calls = 0;
  const call = (async (op:string,args?:{runId?:string}) => {
    assert.equal(op,'test.run.snapshot'); assert.equal(args,undefined);
    calls++;
    return {runs:[]};
  }) as Call;
  const reports = new ReportController({call:()=>call,show:()=>assert.fail(),notify:()=>assert.fail(),renderPlot:async()=>assert.fail()});
  reports.select('m');
  reports.setPolicy('auto');
  assert.ok(reports.needsFallback('m',false));
  await Promise.all([reports.readSummary('m'),reports.readSummary('m')]);
  assert.equal(calls,1);
  for(let i=0;i<6;i++) {
    t.mock.timers.tick(750);
    assert.ok(!reports.needsFallback('m',true));
    await reports.readSummary('m');
  }
  assert.equal(calls,7);
  t.mock.timers.tick(2000);
  assert.ok(reports.needsFallback('m',false));
  const stale = reports.readSummary('m');
  reports.suspend();
  await assert.rejects(stale,/过期/);
  assert.ok(!reports.needsFallback('m',true));
  reports.select('m'); await drain();
  assert.equal(calls,9);
  reports.dispose();
});

function event(seq: number, type: string, runId = 'r'): VTSuiteEvent {
  return {modelId:'m',seq,eventId:String(seq),timestampUtc:'',runId,type,source:'test',severity:'info',summary:'',status:'OK'};
}
const spans = [{runId:'r',first:10,last:13}];
test('five event panels share boundaries, pause without listeners and resume once from cursor', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const calls: unknown[] = [];
  const feed = new RunBoundaryStore(async (op,args) => {
    calls.push(args.after);
    assert.equal(op,'query');
    if (args.latest) return {status:'OK',events:args.type === 'test.run.started' ? [event(9,'test.run.started')] : []};
    if (args.after === 13) return {status:'OK',events:[event(18,'test.run.finished','unrelated')],cursor:18};
    return {status:'OK',events:[event(22,'test.run.finished')],cursor:22};
  },'m');
  const releases = Array.from({length:4},()=>feed.subscribe(spans,()=>{}));
  t.mock.timers.tick(1); await drain();
  let start: number | undefined;
  releases.push(feed.subscribe(spans,rows=>{ start=rows.get('r')?.start?.seq; }));
  assert.equal(start,9);
  t.mock.timers.tick(1); await drain();
  assert.deepEqual(calls,[0,0]);
  t.mock.timers.tick(1800); await drain();
  assert.deepEqual(calls,[0,0,13]);
  releases.forEach(release=>release());
  t.mock.timers.tick(9000); await drain();
  assert.equal(calls.length,3);
  let end: number | undefined;
  const release = feed.subscribe(spans,rows=>{ end=rows.get('r')?.end?.seq; });
  t.mock.timers.tick(1); await drain();
  assert.equal(end,22);
  t.mock.timers.tick(9000); await drain();
  assert.deepEqual(calls,[0,0,13,18]);
  release();
});

test('hidden event panels cancel boundary retries and cannot be repopulated by late reads', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  let calls=0, notifications=0;
  const feed = new RunBoundaryStore(async () => {calls++; throw Error('offline');},'m');
  const off = feed.subscribe(spans,()=>{notifications++;});
  t.mock.timers.tick(1); await drain(); off();
  t.mock.timers.tick(5001); await drain();
  assert.equal(calls,2);
  assert.equal(notifications,1);
});

test('background summary recovery handles each completed run revision once', async t => {
  let revision = 1, exports = 0;
  const terminal = () => ({runId:'r',mode:'JUDGE',status:'FAIL',publicationRevision:revision,
    finishedAtUtc:new Date(Date.now()+1000).toISOString(),archiveStatus:'ARCHIVED'});
  const call = (async (method:string) => {
    if (method === 'test.run.snapshot') return {runs:[terminal()]};
    if (method === 'test.record.get') return {
      summary:{modelId:'m',...terminal()},run:{},evidenceSha256:'b'.repeat(64),
      stepTotal:0,abnormalTotal:0,monitorEventTotal:0,steps:[],monitorEvents:[],abnormalities:[],nextOffset:null,
    };
    if (method === 'test.report.begin') return {uploadId:'upload'};
    if (method === 'test.report.chunk') return {};
    if (method === 'test.report.finish') { exports++; return {path:'demo.docx'}; }
    throw Error(method);
  }) as Call;
  const c = new ReportController({call:()=>call,show:()=>assert.fail(),notify:()=>{},renderPlot:async()=>assert.fail()});
  t.after(()=>c.dispose());
  c.select('m'); c.setPolicy('auto');
  for (revision of [1,1,2,2]) {
    c.suspend(); c.select('m');
    await c.readSummary('m');
    await drain();
    assert.equal(exports,revision);
  }
});
