import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { PassThrough } from 'node:stream';
import { deflateSync } from 'node:zlib';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { RuntimeManager, type RuntimeRpcSample } from '../packages/vtsuite-runtime-host/src/manager.js';

test('RuntimeManager opt-in diagnostics isolate identities and measure local IPC without storing payloads', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'private-observe-'));
  // In-memory QLocalServer: verify the endpoint and deliver actual wire frames.
  let endpoint = '', pid = 1000, historyBytes = 0;
  let child: EventEmitter;
  const mock = t.mock.method(childProcess, 'spawn', () => {
    const stdin = new PassThrough(), stdout = new PassThrough();
    stdin.once('data', chunk => {
      const { socketName } = JSON.parse(String(chunk));
      endpoint = process.platform === 'win32' ? '\\\\.\\pipe\\' + socketName : path.join(tmpdir(), socketName);
      stdout.write('{"state":"READY"}\n');
    });
    child = Object.assign(new EventEmitter(), {
      stdin, stdout, stderr: new PassThrough(), stdio: [], unref() {}, pid: ++pid, exitCode: null, signalCode: null,
    });
    return child;
  });
  const connection = t.mock.method(net, 'createConnection', (address: string) => {
    assert.equal(address, endpoint);
    const socket = Object.assign(new EventEmitter(), {
      unref() {}, destroy() {},
      write(line: string) {
        const { id, method } = JSON.parse(line);
        if (method === '$/cancelRequest' || method === 'event.subscribe') return;
        const result = { profileId: 'private-profile', pid, protocolVersion: 1, receiverEpoch: '42',
          streamEpoch: 'private-stream', requestBytes: Buffer.byteLength(line) };
        const reply = JSON.stringify({ id, result }) + '\n';
        queueMicrotask(() => {
          if (method === 'event.export') socket.emit('data', Buffer.from(JSON.stringify({ id, error: { message: 'private-error' } }) + '\n'));
          else if (method === 'tm.history.query') {
            const bytes = deflateSync(reply);
            for (const last of [false, true]) {
              const historyChunk = (last ? bytes.subarray(12) : bytes.subarray(0, 12)).toString('base64');
              const wire = Buffer.from(JSON.stringify({ id, historyChunk, last }) + '\n');
              historyBytes += wire.length;
              socket.emit('data', wire);
            }
          } else socket.emit('data', Buffer.from(reply));
          if (method === 'runtime.shutdown') {
            Object.assign(child, { exitCode: 0 });
            child.emit('exit', 0);
          }
        });
      },
    });
    queueMicrotask(() => socket.emit('connect'));
    return socket;
  });
  syncBuiltinESMExports();
  t.after(async () => {
    mock.mock.restore();
    connection.mock.restore();
    syncBuiltinESMExports();
    await rm(directory, { recursive: true, force: true });
  });
  const samples: RuntimeRpcSample[] = [];
  let revision = 'private-v1', now = 100;
  const options = { executable: process.execPath, stateDirectory: directory, profileId: 'private-profile', timeoutMs: 3000 };
  const manager = new RuntimeManager({ ...options, observation: {
    host: 'private-host', profileDirectory: directory, catalogPath: path.join(directory, 'private-catalog'),
    catalogSource: 'desktop', resourceRevision: () => {
      if (!revision) throw Error('revision unavailable');
      return revision;
    }, now: () => now,
    onSample(sample) {
      samples.push(sample);
      if (sample.method === 'runtime.hello') throw Error('observer failed');
      if (sample.method === 'event.export') return Promise.reject(Error('async observer failed'));
    },
  } });
  t.after(() => manager.dispose());
  await manager.start();
  const args = { scope: { modelId: 'private-model', rootPath: path.join(directory, 'private-root'),
    sources: [{ absolutePath: 'private-file' }], actor: { sessionId: 'private-session' } },
    text: 'private-遥测', operatorProof: 'private-proof', bindingMessage: 'private-binding' };
  const pending = manager.call('tm.source.status', args);
  now += 25;
  const [reply] = await Promise.all([pending, manager.call('tm.source.status', args)]);
  const requests = samples.filter(s => s.method === 'tm.source.status');
  assert.equal(requests.length, 2);
  const [first, second] = requests;
  assert.equal(first.hostPid, process.pid);
  assert.equal(first.runtimePid, manager.status().pid);
  assert.equal(first.runtimeGeneration, 1);
  assert.equal(first.receiverEpoch, '42');
  assert.equal(first.catalogSource, 'desktop');
  assert.equal(first.requestBytes, reply.requestBytes);
  const frame = { id: '0'.repeat(36), result: reply };
  assert.equal(first.responseBytes, Buffer.byteLength(JSON.stringify(frame)) + 1);
  assert.equal(first.latencyMs, 25);
  assert.deepEqual([first.queueDepth, second.queueDepth], [1, 2]);
  assert.equal(first.requestKey, second.requestKey);
  for (const key of [first.hostKey, first.profileKey, first.profileDirectoryKey, first.catalogKey, first.modelKey,
    first.stateDirectoryKey, first.modelRootKey, first.resourceRevisionKey, first.requestKey, first.streamEpochKey]) {
    assert.match(key!, /^[a-f0-9]{32}$/);
  }
  revision = 'private-v2';
  await manager.call('tm.source.status', { ...args, text: 'other' });
  assert.notEqual(samples.at(-1)!.requestKey, first.requestKey);
  assert.notEqual(samples.at(-1)!.resourceRevisionKey, first.resourceRevisionKey);
  assert.equal(samples.at(-1)!.modelRootKey, first.modelRootKey);
  await manager.call('tm.history.query', args);
  assert.equal(samples.at(-1)!.responseBytes, historyBytes);
  await assert.rejects(manager.call('event.export'), { code: 'IPC_ERROR' });
  assert.equal(samples.at(-1)!.outcome, 'error');
  const abort = new AbortController();
  const cancelled = manager.call('event.subscribe', {}, abort.signal);
  abort.abort();
  await assert.rejects(cancelled, { code: 'REQUEST_CANCELLED' });
  assert.equal(samples.at(-1)!.outcome, 'cancelled');
  await assert.rejects(manager.call('event.subscribe', {}, undefined, 20), { code: 'REQUEST_TIMEOUT' });
  assert.equal(samples.at(-1)!.outcome, 'timeout');
  assert.equal(samples.at(-1)!.responseBytes, 0);
  await manager.call('private-method/path');
  assert.equal(samples.at(-1)!.method, 'unknown');
  let reads = 0;
  await manager.call('runtime.health', { nested: { get value() { ++reads; return 'private-input'; } } });
  assert.equal(reads, 1);
  const beforeFault = samples.length;
  revision = '';
  const health = await manager.call('runtime.health');
  assert.equal(health.pid, manager.status().pid);
  assert.equal(samples.length, beforeFault);
  revision = 'private-v3';
  await manager.stop();
  await manager.start();
  assert.equal(samples.at(-1)!.runtimeGeneration, 2);
  assert.equal(samples.at(-1)!.profileKey, first.profileKey);
  await manager.dispose();
  assert.doesNotMatch(JSON.stringify(samples), /private-|遥测|operatorProof|bindingMessage|token/);
  const count = samples.length;
  const plain = new RuntimeManager(options);
  try { await plain.start(); await plain.call('runtime.health'); } finally { await plain.dispose(); }
  assert.equal(samples.length, count);
  assert.deepEqual(await readdir(directory), []);
});
