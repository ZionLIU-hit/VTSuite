import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once, EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { RuntimeManager } from '../packages/vtsuite-runtime-host/src/manager.js';

async function runHost(mode: string) {
  const directory = await mkdtemp(path.join(tmpdir(), 'vt-runtime-host-'));
  const host = spawn(process.execPath, ['--import', 'tsx', 'tests/fixtures/runtime-lifecycle.mjs', 'host', directory, mode],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(host, 'close');
  let stdout = '', stderr = '';
  host.stdout.on('data', chunk => {
    stdout += chunk.toString();
    // Only terminate the exact helper we spawned. Never terminate by PID.
    if (mode === 'abrupt' && stdout.includes('\n')) host.kill();
  });
  host.stderr.on('data', chunk => { stderr += chunk.toString(); });
  const timeout = setTimeout(() => host.kill(), 10000);
  try {
    const [code] = await closed;
    if (mode !== 'abrupt') assert.equal(code, 0, mode + ': ' + stderr);
    if (mode === 'natural' || mode === 'abrupt' || mode === 'leases') {
      const pid = Number(stdout.trim());
      assert.ok(Number.isSafeInteger(pid) && pid > 0, stderr);
      let result = '';
      for (let i = 0; i < 60; ++i) {
        try { result = await readFile(path.join(directory, 'closed-' + pid), 'utf8'); break; }
        catch { await delay(50); }
      }
      assert.equal(result, mode === 'abrupt' ? 'disconnect' : 'shutdown');
    }
  } finally {
    clearTimeout(timeout);
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
}

test('the last application handle can drain while a runtime consumer is still registered', () => runHost('natural'));
test('an abrupt host exit drops the owned runtime connection', () => runHost('abrupt'));
test('concurrent leases, cancellation, restart and in-flight calls survive until the last release', () => runHost('leases'));
test('a failed capability acquisition releases an otherwise idle runtime', () => runHost('missing'));
test('plugin disposal cancels a launch in progress and prevents stale clients from restarting it', () => runHost('never-ready'));

for (const mode of ['denied', 'throws', 'no-exit']) {
  test('shutdown has a deadline when the child kill ' + mode, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const manager = new RuntimeManager({ executable: 'unused', stateDirectory: 'unused' });
    let attempts = 0;
    const child = Object.assign(new EventEmitter(), {
      exitCode: null, signalCode: null, pid: 1,
      kill() {
        attempts++;
        if (mode === 'throws') throw Error('simulated kill failure');
        return mode !== 'denied';
      },
    });
    Reflect.set(manager, 'child', child);
    const failure = assert.rejects(manager.stop(), { code: 'RUNTIME_STOP_TIMEOUT' });
    t.mock.timers.tick(4000);
    await Promise.resolve();
    t.mock.timers.tick(1000);
    await failure;
    assert.equal(attempts, 1);
    assert.equal(child.listenerCount('exit'), 0);
    assert.equal(manager.status().state, 'FAILED');
  });
}
