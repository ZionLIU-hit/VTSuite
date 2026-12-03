import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { randomUUID, randomBytes } from 'node:crypto';
import { RuntimeManager, RuntimeFailure } from '../packages/vtsuite-runtime-host/src/manager.js';

const executable = path.resolve(process.env.VTSUITE_TEST_RUNTIME ?? 'packages/vtsuite-all/runtime/vtsuite-runtime.exe');
async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'vtsuite-runtime-'));
  const manager = new RuntimeManager({ executable, stateDirectory: directory, timeoutMs: 8000 });
  return { directory, manager, async dispose() { await manager.stop(); await rm(directory, { recursive: true, force: true }); } };
}
test('real native Runtime handshake, health, version and graceful stop from packaged dependencies', async () => {
  const f = await fixture();
  try {
    assert.equal(f.manager.status().state, 'STOPPED');
    await f.manager.start();
    assert.equal(f.manager.status().state, 'READY');
    const version = await f.manager.call('runtime.version');
    assert.equal(version.version, '0.6.1'); assert.equal(version.protocolVersion, 1);
    assert.equal(version.pid, f.manager.status().pid);
    assert.equal((await f.manager.call('runtime.health')).status, 'OK');
    assert.ok((await f.manager.call('runtime.capabilities')).capabilities);
    await f.manager.stop(); assert.equal(f.manager.status().state, 'STOPPED');
    assert.equal(JSON.parse(await readFile(path.join(f.directory, 'run-state.json'), 'utf8')).cleanShutdown, true);
    const data = await readFile(path.join(f.directory, 'events.sqlite'));
    assert.equal(data.subarray(0, 15).toString(), 'SQLite format 3');
  } finally { await f.dispose(); }
});
test('same Profile rejects duplicate process; different Profiles are isolated; crash is visible', async () => {
  const first = await fixture(), second = await fixture();
  const duplicate = new RuntimeManager({ executable, stateDirectory: first.directory, timeoutMs: 5000 });
  try {
    await first.manager.start(); await second.manager.start();
    const a = await first.manager.call('runtime.version'), b = await second.manager.call('runtime.version');
    assert.notEqual(a.profileId, b.profileId); assert.notEqual(a.pid, b.pid);
    await assert.rejects(duplicate.start(), (e: Error) => /同一 Profile|RUNTIME_ALREADY_RUNNING/.test(e.message));
    assert.equal((await first.manager.call('runtime.health')).status, 'OK');
    process.kill(first.manager.status().pid!);
    await new Promise<void>(resolve => { const until = Date.now() + 5000; const timer = setInterval(() => { if (first.manager.status().state === 'FAILED' || Date.now() > until) { clearInterval(timer); resolve(); } }, 20); });
    assert.equal(first.manager.status().state, 'FAILED');
    await assert.rejects(first.manager.call('runtime.health'), (e: RuntimeFailure) => e.code === 'RUNTIME_UNAVAILABLE');
    assert.equal((await second.manager.call('runtime.health')).status, 'OK');
    await first.manager.start(); assert.equal(first.manager.status().state, 'READY');
  } finally { await duplicate.stop(); await first.dispose(); await second.dispose(); }
});
test('RPC structured errors, resource scope, request size, timeouts and cancellation', async () => {
  const f = await fixture();
  try {
    await f.manager.start();
    await assert.rejects(f.manager.call('missing.method'), (e: RuntimeFailure) => e.code === 'METHOD_NOT_FOUND');
    await assert.rejects(f.manager.call('event.query', { modelId: 'other', scope: { modelId: 'current' } }), (e: RuntimeFailure) => e.code === 'MODEL_SCOPE_DENIED');
    assert.deepEqual((await f.manager.call('event.query', { modelId: 'current', scope: { modelId: 'current' } })).events, []);
    await assert.rejects(f.manager.call('runtime.health', { large: 'x'.repeat(1024 * 1024) }), (e: RuntimeFailure) => e.code === 'IPC_FRAME_TOO_LARGE');
    const abort = new AbortController(); abort.abort();
    assert.throws(() => f.manager.call('runtime.health', {}, abort.signal), /abort/i);
    await assert.rejects(f.manager.call('runtime.health', {}, undefined, -1), (e: RuntimeFailure) => e.code === 'REQUEST_TIMEOUT');
    assert.equal((await f.manager.call('runtime.health')).status, 'OK');
  } finally { await f.dispose(); }
});
test('native IPC rejects wrong credentials, Profile and protocol; frame reads are bounded', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'vtsuite-auth-'));
  const socketName = 'vtsuite-test-' + randomUUID(), token = randomBytes(32).toString('hex'), profileId = randomUUID();
  const child = spawn(executable, [], { windowsHide: true, env: { ...process.env, PATH: `${process.env.SystemRoot}\\System32;${process.env.SystemRoot}`, QT_PLUGIN_PATH: path.join(path.dirname(executable), 'plugins') } });
  let socket: ReturnType<typeof createConnection> | undefined;
  try {
    const ready = new Promise<void>((resolve, reject) => { child.once('error', reject); child.stdout.on('data', b => { if (String(b).includes('READY')) resolve(); }); child.once('exit', c => reject(new Error(`Native failed ${c}`))); });
    child.stdin.end(JSON.stringify({ socketName, token, profileId, parentPid: process.pid, stateDirectory: directory }) + '\n');
    await ready;
    socket = createConnection('\\\\.\\pipe\\' + socketName);
    await new Promise<void>((resolve, reject) => { socket!.once('connect', resolve); socket!.once('error', reject); });
    const call = (params: Record<string, unknown>, method = 'runtime.hello') => new Promise<any>((resolve, reject) => {
      let buffer = ''; const receive = (b: Buffer) => { buffer += b; if (buffer.includes('\n')) { socket!.off('data', receive); resolve(JSON.parse(buffer)); } };
      socket!.on('data', receive); socket!.once('error', reject);
      socket!.write(JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params }) + '\n');
    });
    assert.equal((await call({ protocolVersion: 1, profileId, token: 'wrong' })).error.data.code, 'IPC_UNAUTHORIZED');
    assert.equal((await call({ protocolVersion: 1, profileId: 'another', token })).error.data.code, 'IPC_UNAUTHORIZED');
    assert.equal((await call({ protocolVersion: 2, profileId, token })).error.data.code, 'IPC_VERSION_MISMATCH');
    assert.equal((await call({ protocolVersion: 1, profileId, token })).result.pid, child.pid);
    assert.equal((await call({ protocolVersion: 1, deadlineUtcMs: Date.now() - 60000 }, 'runtime.health')).error.data.code, 'REQUEST_TIMEOUT');
    const disconnected = new Promise<void>(resolve => socket!.once('close', () => resolve()));
    const exited = once(child, 'exit', { signal: AbortSignal.timeout(5000) });
    socket.on('error', () => {}); socket.write('x'.repeat(1024 * 1024 + 1)); await disconnected;
    assert.deepEqual(await exited, [0, null]);
    assert.equal(JSON.parse(await readFile(path.join(directory, 'run-state.json'), 'utf8')).cleanShutdown, true);
  } finally {
    socket?.destroy(); if (child.exitCode === null) { const exit = new Promise<void>(resolve => child.once('exit', () => resolve())); child.kill(); await exit; }
    await rm(directory, { recursive: true, force: true });
  }
});
test('event-only consumer keeps TC unloaded; a later TC consumer activates the same native process', async () => {
  const f = await fixture();
  try {
    await f.manager.acquire('events-only', []); const pid = f.manager.status().pid;
    assert.equal(((await f.manager.call('runtime.capabilities')).capabilities as any).tc.loaded, false);
    await f.manager.acquire('tc-consumer', ['tc']); assert.equal(f.manager.status().pid, pid);
    assert.equal(((await f.manager.call('runtime.capabilities')).capabilities as any).tc.loaded, true);
    await f.manager.release('tc-consumer'); assert.equal(f.manager.status().state, 'READY');
    await f.manager.release('events-only'); assert.equal(f.manager.status().state, 'STOPPED');
  } finally { await f.dispose(); }
});

 test('Runtime observes Host process exit and saves clean state independently of the Host console', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'vtsuite-parent-exit-'));
  const { pathToFileURL } = await import('node:url');
  const helper = path.join(directory, 'host.mjs');
  await writeFile(helper, `import { RuntimeManager } from ${JSON.stringify(pathToFileURL(path.resolve('packages/vtsuite-runtime-host/src/manager.ts')).href)}; const manager = new RuntimeManager({ executable: ${JSON.stringify(executable)}, stateDirectory: ${JSON.stringify(directory)} }); await manager.start(); console.log(JSON.stringify({ pid: manager.status().pid })); setInterval(()=>{}, 1000);`);
  const host = spawn(process.execPath, ['--import', 'tsx', helper], { windowsHide: true, stdio: ['ignore','pipe','pipe'] });
  let runtimePid = 0;
  try {
    runtimePid = await new Promise<number>((resolve, reject) => { let text = ''; host.stdout.on('data', b => { text += b; if(text.includes('\n')) resolve(JSON.parse(text).pid); }); host.once('error',reject); host.once('exit', code => reject(new Error(`Host exited ${code}`))); });
    host.kill();
    const deadline = Date.now() + 8000; let clean = false;
    while(Date.now() < deadline) { try { const state = JSON.parse(await readFile(path.join(directory,'run-state.json'),'utf8')); clean = state.cleanShutdown; let running = false; try { process.kill(runtimePid, 0); running = true; } catch {} if(clean && !running) break; } catch {} await new Promise(r=>setTimeout(r,100)); }
    assert.equal(clean, true);
    assert.throws(() => process.kill(runtimePid, 0));
  } finally { if(host.exitCode === null) host.kill(); if(runtimePid) { try { process.kill(runtimePid); } catch {} } await rm(directory,{recursive:true,force:true}); }
 });
