import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as drain } from 'node:timers/promises';
import { MonitorController } from '../packages/vtsuite-monitoring/src/controller.js';
import { TelemetryController } from '../packages/vtsuite-telemetry-ui/src/controller.js';
import type { LibraryController } from '../packages/vtsuite-library-ui/src/client.js';

function deferred<T>() {
  let resolve!: (value:T) => void, reject!: (error:Error) => void;
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
  return {promise, resolve, reject};
}

const blank = {status: 'OK', profiles: [], templates: [], folders: [], events: []};
for (const mode of ['save', 'template.save']) test(mode + ' acknowledgements preserve edits made in flight', async () => {
  const saved: any[] = [];
  const ack = deferred<any>();
  const c = new MonitorController(async (op, args) => {
    if (op !== mode) return blank;
    saved.push(args);
    if (saved.length === 1) await ack.promise;
    return { ...blank, profile: args.profile, template: { templateId: 'saved' } };
  });
  c.selectModel('A'); await drain();
  if (mode === 'save') c.open(); else c.openNewTemplate();
  c.modify(p => p.name = 'first');
  const first = c.save(true);
  c.modify(p => p.name = 'second');
  ack.resolve({}); await first;
  assert.equal(c.getSnapshot().editor?.profile.name, 'second');
  assert.equal(c.getSnapshot().editor?.dirty, true);
  await c.save(true);
  assert.deepEqual(saved.map(row => (row.profile ?? row.template.profile).name), ['first', 'second']);
  if (mode === 'template.save') assert.equal(saved[1].template.templateId,'saved');
  assert.equal(c.getSnapshot().editor, undefined);
});

for (const mode of ['failure','cancel','replace','release']) test('stale save cannot reopen or replace drafts: '+mode, async () => {
  const ack = deferred<any>();
  const c = new MonitorController(async op => op === 'save' ? ack.promise : blank);
  c.selectModel('A'); await drain(); c.open();
  c.modify(p => p.name = 'first');
  const saving = c.save();
  if (mode === 'failure') { c.modify(p => p.name = 'second'); ack.reject(Error('cannot write')); }
  else {
    if (mode === 'release') c.releaseWindow(); else c.patch({editor:undefined});
    if (mode === 'replace') { c.open(); c.modify(p=>p.name='new'); }
    ack.resolve({...blank,profile:{profile_id:'first'}});
  }
  await saving;
  const editor = c.getSnapshot().editor;
  if (mode === 'cancel' || mode === 'release') assert.equal(editor,undefined);
  else { assert.equal(editor?.profile.name,mode === 'replace'?'new':'second'); assert.ok(editor?.dirty); }
  if (mode === 'failure') assert.match(c.getSnapshot().error,/cannot write/);
});

for (const fails of [false,true]) test('release invalidates stale monitoring reads including errors: '+fails, async () => {
  const list = deferred<any>();
  const seen: any[] = [];
  let first = true;
  const c = new MonitorController(async op => {
    if (op !== 'list') return blank;
    if (first) { first = false; return list.promise; }
    return {...blank, profiles:[{profile_id:'current'}]};
  },(model,runtime) => seen.push([model,runtime]));
  c.selectModel('A'); c.releaseWindow();
  if (fails) list.reject(Error('obsolete'));
  else list.resolve({...blank,profiles:[{profile_id:'old',runtime:{state:'STOPPED'}}]});
  await drain();
  c.selectModel('A'); await drain();
  assert.equal(c.getSnapshot().modelId,'A');
  assert.equal(c.getSnapshot().selected,'current');
  assert.equal(c.getSnapshot().error,'');
  assert.deepEqual(seen,[]);
});

test('plot template writes drain across models before transfer and never patch the new view', async () => {
  let selectedId='A', changed = () => {};
  const library = {getSnapshot:()=>({selectedId}),subscribe:(f:()=>void)=>{changed=f;return ()=>{};}};
  const ack = deferred<void>();
  const writes:string[]=[];
  const c = new TelemetryController(library as unknown as LibraryController, async (_,args) => {
    if(args.method === 'tm.preferences.update') {
      writes.push(String(args.modelId));
      if (args.modelId === 'A') await ack.promise;
    }
    return {status:'OK',preferences:{},items:[],pages:[]};
  });
  const a=c.savePlotTemplates('A',[{id:'a'}]);
  selectedId='B'; changed(); await drain();
  await c.savePlotTemplates('B',[{id:'b'}]);
  let drained=false;
  const wait=c.flushPreferences().then(()=>{drained=true;});
  await drain(); assert.equal(drained,false);
  ack.resolve(); await a; await wait;
  assert.deepEqual(c.getSnapshot().plotTemplates,[{id:'b'}]);
  assert.deepEqual(writes,['A','B']);
  c.dispose();
});
