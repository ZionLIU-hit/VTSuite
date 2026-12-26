import test from 'node:test';
import assert from 'node:assert/strict';
import { WindowBridgeHost } from '../packages/vtsuite-library-ui/src/window-bridge-host.js';
import { createWindowBridge } from '../packages/vtsuite-library-ui/src/window-bridge-client.js';
import type { TelemetryBrowseRequest, VTSuiteWorkbench } from '../packages/vtsuite-library-ui/src/workbench.js';

function fixture() {
  let time = 0;
  const host = new WindowBridgeHost(() => time);
  const state = { activeModelId: 'A', backendInstanceId: 'host', modelRevision: 1, disposed: false,
    windows: ['telemetry', 'testing-run'].map(id => ({
      windowId: id, pluginId: 'vtsuite-' + id, modelId: 'A', ready: true,
    })) };
  const manager = { getSharedState: () => state,
    isOwner: (_panel: string, id: string, _backend: string, client: string) => client === id + '-client',
  };
  function client(windowId: string) {
    const context = () => ({ windowId, clientId: windowId + '-client',
      backendInstanceId: state.backendInstanceId, modelRevision: state.modelRevision });
    const detached = (panel: string) => state.windows.find(w => w.pluginId.replace(/-run$/, '') === panel);
    const request = (args: Record<string, unknown>) => host.handle({ ...context(), modelId: 'A', ...args }, manager);
    const messages: string[] = [];
    const workbench = { library: {
      getSnapshot: () => ({ selectedId: state.activeModelId }), windowContext: context,
      isPanelOwner: (panel: string) => (detached(panel)?.windowId ?? 'main') === windowId, detachedWindow: detached,
      call: async (name: string, args: Record<string, unknown>) => {
        assert.equal(name, 'window_bridge');
        const result = request(JSON.parse(JSON.stringify(args)));
        if (result.status !== 'OK') throw Error(String(result.message));
        return JSON.parse(JSON.stringify(result));
      },
    } } as unknown as VTSuiteWorkbench;
    const bridge = createWindowBridge(workbench, message => messages.push(message));
    return { ...bridge, request, messages, workbench };
  }
  return { state, advance: (ms: number) => { time += ms; }, main: client('main'),
    monitoring: client('monitoring'), telemetry: client('telemetry'), testing: client('testing-run') };
}

test('window bridge rejects unknown actions, stale clients, wrong model or host and duplicate requests', () => {
  const { main, telemetry, state } = fixture();
  const post = { id: 'once', kind: 'post', action: 'telemetryBrowse', payload: {} };
  for (const patch of [{ action: 'send' }, { action: 'run' }, { action: '__proto__' }, { modelId: 'B' },
    { backendInstanceId: 'old' }, { modelRevision: 0 }, { payload: { tooBig: 'a'.repeat(800000) } }])
    assert.equal(main.request({ ...post, ...patch }).status, 'WINDOW_ROUTING_ERROR');
  state.windows[0].ready = false;
  assert.equal(main.request(post).status, 'WINDOW_ROUTING_ERROR');
  state.windows[0].ready = true;
  assert.equal(main.request(post).status, 'OK');
  assert.equal(main.request(post).status, 'WINDOW_ROUTING_ERROR');
  assert.equal(telemetry.request({ kind: 'poll', clientId: 'spoof' }).status, 'WINDOW_ROUTING_ERROR');
  assert.ok(telemetry.request({ kind: 'poll' }).delivery);
  assert.equal(telemetry.request({ kind: 'poll' }).delivery, undefined);
  assert.equal(main.request({ kind: 'reply', id: 'once' }).status, 'WINDOW_ROUTING_ERROR');
});

test('pending edits become invalid on owner loss, model switch or expiry', () => {
  for (const change of ['owner', 'model', 'timeout']) {
    const { telemetry, main, state, advance } = fixture();
    assert.equal(telemetry.request({ id: 'once', kind: 'post', action: 'historyAppend', payload: {} }).status, 'OK');
    if (change === 'owner') state.windows.push({ windowId: 'history', pluginId: 'vtsuite-history', modelId: 'A', ready: true });
    if (change === 'model') state.modelRevision++;
    if (change === 'timeout') advance(20000);
    assert.equal(main.request({ kind: 'poll' }).delivery, undefined);
    if (change !== 'timeout') assert.match((telemetry.request({ kind: 'poll' }).reply as any).error, /已变化/);
  }
});

test('only the owner processes transferred telemetry, local callbacks stay synchronous', async () => {
  const { main, telemetry, testing } = fixture();
  const received: string[] = [];
  main.workbench.history = { append: rows => received.push(rows[0].telemetryId), fromEvent: () => {} };
  const rows = [{ telemetryId: 'T01', sourceId: 's', packetId: 'p' }];
  main.links.history!.append(rows);
  assert.deepEqual(received, ['T01']);
  telemetry.links.history!.append(rows);
  await testing.poll();
  await main.poll(); await main.poll(); await telemetry.poll();
  assert.deepEqual(received, ['T01', 'T01']);
  assert.match(telemetry.messages[0], /已转交/);
});

test('testing-run and testing share one destination, revalidated before appending draft commands', async () => {
  const { main, testing } = fixture();
  let steps = 0;
  testing.workbench.testing = {
    commandDestination: () => ({ modelId: 'A', name: 'draft', newDraft: false, stepCount: steps }),
    addCommands: rows => ({ ok: true, count: steps += rows.length }), addTelemetry() {}, addCommand() {},
  };
  const bridge = main.links.testing!;
  const lookup = bridge.commandDestination();
  await testing.poll(); await main.poll();
  const expected = await lookup;
  const added = bridge.addCommands([{ name: 'draft only' }], expected);
  await testing.poll(); await main.poll();
  assert.equal((await added).ok, true);
  const stale = assert.rejects(Promise.resolve(bridge.addCommands([{}], expected)), /目标细则已变化/);
  await testing.poll(); await main.poll(); await stale;
  assert.equal(steps, 1);
});

test('remote telemetry chooser completes or cancels exactly once in initiating window', async () => {
  const { main, telemetry } = fixture();
  const seen: string[] = [];
  let pending!: TelemetryBrowseRequest;
  telemetry.workbench.telemetrySelection = { definitions: () => [{}], browse: request => { pending = request; } };
  for (const cancel of [true, false]) {
    main.links.telemetrySelection!.browse({ max: 3, ids: [], completed: rows => seen.push(rows[0].id), cancelled: () => seen.push('cancel') });
    await telemetry.poll();
    if (cancel) pending.cancelled(); else pending.completed([{ id: 'x' }]);
    await new Promise(resolve => setImmediate(resolve));
    await main.poll(); await main.poll();
  }
  assert.deepEqual(seen, ['cancel', 'x']);
});

test('detached telemetry search ranks exact matches without navigating or caching suggestions', async t => {
  const { testing, telemetry } = fixture();
  let focused = 0;
  const prior = (globalThis as any).window;
  (globalThis as any).window = { focus: () => { focused++; } };
  t.after(() => {
    if (prior === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = prior;
  });
  const exact = { id: 'TM_1', name: '温度', variableName: 'boardTemp', aliases: ['机箱'],
    packetBindings: [{ sourceId: 'A', packetId: '1' }, { sourceId: 'B', packetId: '2' }],
    enumEntries: [{ value: 1, label: '正常' }] };
  const items = [...Array.from({ length: 200 }, (_, index) => ({ id: 'TM_1_' + index })),
    { id: 'alias', name: 'TM_1' }, { id: 'variable', variableName: 'tm_1' }, exact];
  telemetry.workbench.telemetrySelection = {
    definitions(modelId) { assert.equal(modelId, 'A'); return items; },
    browse() { assert.fail('search must not open the telemetry chooser'); },
  };
  assert.equal(telemetry.links.telemetrySelection?.search, undefined);
  const remote = testing.links.telemetrySelection!;
  const search = remote.search!;
  const query = async (term: string) => {
    const result = search(term);
    await telemetry.poll(); await testing.poll();
    return result;
  };
  assert.deepEqual(await search('   '), []);
  const matches = await query('tm_1');
  assert.equal(matches.length, 51);
  assert.deepEqual(matches.slice(0, 3).map(row => row.id), ['TM_1', 'alias', 'variable']);
  const [definition] = await query('  TEMP   温度 机箱 ');
  assert.deepEqual(definition, exact);
  assert.deepEqual(remote.definitions(), []);
  search.remember!(definition);
  assert.deepEqual(remote.definitions(), [exact]);
  assert.equal(focused, 0);
  assert.deepEqual(telemetry.messages, []);
  assert.deepEqual(testing.messages, []);
});

test('selected definitions retain distinct packet identities and stale results cannot enter a new model or window', async () => {
  const { state, main, telemetry } = fixture();
  const items = [{ telemetryId: 'A', sourceId: 'one', packetId: '1' },
    { telemetryId: 'A', sourceId: 'two', packetId: '2' }];
  telemetry.workbench.telemetrySelection = { definitions: () => items, browse() {} };
  const remote = main.links.telemetrySelection!, search = remote.search!;
  const query = async () => {
    const result = search('A');
    await telemetry.poll(); await main.poll();
    return result;
  };
  const matches = await query();
  for (const row of matches) search.remember!(row);
  assert.deepEqual(remote.definitions(), items);
  state.modelRevision++;
  search.remember!(matches[0]);
  assert.deepEqual(remote.definitions(), []);
  const next = await query();
  state.windows[0].windowId = 'replacement';
  search.remember!(next[0]);
  assert.deepEqual(remote.definitions(), []);
});

test('a size limit never turns two matching telemetry definitions into one auto-selectable result', async () => {
  const { main, telemetry } = fixture();
  const items = [{ id: 'one', name: '重名' }, { id: 'two', name: '重名', description: '量'.repeat(180000) }];
  telemetry.workbench.telemetrySelection = { definitions: () => items, browse() {} };
  const remote = main.links.telemetrySelection!;
  const rejected = assert.rejects(remote.search!('重名'), /细化搜索词/);
  await telemetry.poll(); await main.poll();
  await rejected;
  assert.deepEqual(remote.definitions(), []);
});

test('report chooser can send archive references without a live protocol or caching them as live definitions', async () => {
  const { testing, telemetry } = fixture();
  const chosen: string[] = [];
  let pending!: TelemetryBrowseRequest;
  const archived = [{telemetryId:'TEMP', packetId:'历史分包', sourceId:'历史来源'}];
  telemetry.workbench.telemetrySelection = { definitions: () => [], browse: request => { pending = request; } };
  testing.links.telemetrySelection!.browse({max:30, ids:[], comparison:{archived, excluded:[]},
    completed: rows => chosen.push(rows[0].id), cancelled: () => chosen.push('cancel')});
  await telemetry.poll();
  assert.deepEqual(pending.comparison?.archived, archived);
  pending.completed([{id:'TEMP',identity:archived[0]}]);
  await new Promise(resolve => setImmediate(resolve));
  await testing.poll();
  assert.deepEqual(chosen, ['TEMP']);
  assert.deepEqual(testing.links.telemetrySelection!.definitions(), []);
});

test('record links are delivered once to the history owner with their frozen scope', async () => {
  const { main, telemetry, testing } = fixture();
  const received: unknown[] = [];
  main.workbench.history = {append() {}, fromEvent: event => received.push(event)};
  const event = {modelId:'A', recordingContext:{recordingId:'R'}, beforeNs:'1800000000000000000',
    afterNs:'1800000005000000000', evidence:{criteria:[{telemetryId:'A',packetId:'P'}]}};
  testing.links.history!.fromEvent(event);
  await telemetry.poll(); await main.poll(); await main.poll(); await testing.poll();
  assert.deepEqual(received, [event]);
});

test('detached search removes source hashes before the reply limit while keeping selected metadata', async () => {
  const { testing, telemetry } = fixture();
  const sourceId = 'ff80ee11-1234-1234-1234-000000000000';
  const match = { id: 'A780', name: '实际温度', aliases: [sourceId + '/A780'], sourceId };
  const rows = [...Array.from({length: 70}, (_, index) => ({
    id: 'T' + index, sourceId, aliases: [sourceId.replaceAll('-', '_') + '.T' + index]
  })), match];
  telemetry.workbench.telemetrySelection = { definitions: () => rows, browse() {} };
  const search = testing.links.telemetrySelection!.search!;
  const result = search('80');
  await telemetry.poll();
  await testing.poll();
  assert.deepEqual(await result, [match]);
});

for (const detachedMonitor of [false, true]) for (const detachedTesting of [false, true]) {
  test(`monitor reports route once to testing owner (monitor detached=${detachedMonitor}, testing detached=${detachedTesting})`, async () => {
    const { main, monitoring, testing, state } = fixture();
    if (!detachedTesting) state.windows.pop();
    if (detachedMonitor) state.windows.push({ windowId:'monitoring', pluginId:'vtsuite-monitoring', modelId:'A', ready:true });
    const origin = detachedMonitor ? monitoring : main, target = detachedTesting ? testing : main;
    const calls: unknown[][] = [];
    target.workbench.monitoringReport = async (...args) => { calls.push(args); };
    const deliver = async (automatic: boolean) => {
      const pending = origin.links.monitoringReport!('A','profile','session',automatic);
      if (origin !== target) {
        await target.poll();
        await new Promise(resolve => setImmediate(resolve));
        await origin.poll();
      }
      await pending;
    };
    await deliver(false);
    await deliver(true);
    await assert.rejects(origin.links.monitoringReport!('B','profile','session',false), /型号/);
    assert.deepEqual(calls, [['A','profile','session',false],['A','profile','session',true]]);
    if (detachedMonitor) assert.equal(main.request({kind:'post',id:'wrong',action:'monitoringReport',
      payload:{profileId:'profile',sessionId:'session',automatic:true}}).status, 'WINDOW_ROUTING_ERROR');
  });
}
