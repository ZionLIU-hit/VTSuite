import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { LibraryController } from '../packages/vtsuite-library-ui/src/client.js';
import { FeatureMark } from '../packages/vtsuite-library-ui/src/icons.js';
import { WorkbenchHeader } from '../packages/vtsuite-library-ui/src/workbench-header.js';
import { TelemetryController } from '../packages/vtsuite-telemetry-ui/src/controller.js';
import type { TmResult } from '../packages/vtsuite-telemetry-ui/src/remote.js';

test('telemetry reception dot fits the original glyph on the rail and detached header', () => {
  for (const receiving of [true, false, undefined]) {
    const rail = renderToStaticMarkup(React.createElement(FeatureMark, { kind:'telemetry', size:24, receiving }));
    const header = renderToStaticMarkup(React.createElement(WorkbenchHeader, { kind:'telemetry', receiving, children:null }));
    assert.match(rail, /width="24" height="24"/);
    assert.match(header, /width="20" height="20"/);
    for (const html of [rail,header]) {
      if (receiving === undefined) assert.doesNotMatch(html, /<circle|遥测接收/);
      else {
        assert.match(html, receiving ? /遥测接收中/ : /遥测接收已停止/);
        assert.match(html, receiving ? /<circle .*fill="#16b572"/ : /<circle .*fill="#e45151"/);
      }
    }
  }
  assert.doesNotMatch(renderToStaticMarkup(React.createElement(FeatureMark, { kind:'history', receiving:true })), /<circle|遥测接收/);
});

function fixture(owner = true) {
  let notify = () => {};
  let selectedId = 'M';
  const library = {
    getSnapshot: () => ({selectedId}),
    subscribe(fn:()=>void) { notify = fn; return () => {}; },
    isPanelOwner: () => owner,
    detachedWindow: () => owner ? undefined : {ready:true,windowId:'child'},
  } as unknown as LibraryController;
  const calls: string[] = [];
  const feed = { read: async ():Promise<TmResult> => ({status:'OK',running:true,receivedDatagrams:0}) };
  const controller = new TelemetryController(library, async (_,args) => {
    const method = String(args.method);
    calls.push(method);
    return ['tm.runtime.status','tm.source.status'].includes(method) ? feed.read() : {status:'OK'};
  });
  return { controller, calls, feed, change(id:string, owns:boolean) { selectedId=id; owner=owns; notify(); } };
}

test('background status uses the live receiver, regardless of packet count, paused display and replay', async t => {
  const {controller,calls,feed,change} = fixture();
  t.after(() => controller.dispose());
  assert.equal(controller.getReception(), undefined);
  controller.patch({paused:true, historyReplay:true});
  await controller.poll(true,false);
  assert.equal(controller.getReception(), true);
  await controller.checkReception();
  assert.equal(calls.filter(m => m.endsWith('.status')).length,1);
  feed.read = async () => ({status:'OK',running:false,receivedDatagrams:150});
  await controller.readReception('tm.source.status','M');
  assert.equal(controller.getReception(),false);
  feed.read = async () => {throw Error('offline');};
  await controller.poll(true,false);
  assert.equal(controller.getReception(),undefined);
  feed.read = async () => ({status:'OK',running:'false'});
  await controller.poll(true,false);
  assert.equal(controller.getReception(),undefined);
  feed.read = async () => ({status:'OK',running:true});
  await controller.poll(true,false);
  assert.equal(controller.getReception(),true);
  const now = Date.now();
  t.mock.method(Date,'now',()=>now+9000);
  await controller.checkReception();
  assert.equal(controller.getReception(),undefined);
  await controller.poll(true,false);
  change('N',true);
  change('M',true);
  assert.equal(controller.getReception(),undefined);
});

test('detached rail reads only status and drops stale replies after a model switch or reattachment', async t => {
  const {controller,calls,feed,change} = fixture(false);
  t.after(() => controller.dispose());
  await controller.checkReception();
  assert.equal(controller.getReception(),true);
  assert.equal(controller.getSnapshot().status,undefined);
  await controller.checkReception();
  assert.deepEqual(calls,['tm.source.status']);
  change('N',false);
  assert.equal(controller.getReception(),undefined);
  let finish!: (status:TmResult)=>void;
  feed.read = () => new Promise(resolve=>{finish=resolve;});
  const pending=controller.checkReception();
  await controller.checkReception();
  assert.deepEqual(calls,['tm.source.status','tm.source.status']);
  feed.read = async () => ({status:'OK',running:false});
  change('N',true);
  await controller.poll(true,false);
  assert.equal(controller.getReception(),false);
  finish({status:'OK',running:true});
  await pending;
  assert.equal(controller.getReception(),false);
});
