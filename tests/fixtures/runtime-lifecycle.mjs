// A private parent/child pair for lifecycle tests. Only these helper processes
// substitute a loopback stream for the Windows named pipe and Node for Qt.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { createInterface } from 'node:readline';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [role, directory, mode] = process.argv.slice(2);
if (role === 'runtime') {
  // Bound the helper's own lifetime even if its host test is interrupted.
  setTimeout(() => process.exit(3), 15000).unref();
  const config = JSON.parse(readFileSync(0, 'utf8'));
  if (mode === 'never-ready') {
    setInterval(() => {}, 1000);
  } else {
    const server = net.createServer(socket => {
      let closing = false;
      socket.on('error', () => {});
      socket.on('close', () => {
        process.once('exit', code => writeFileSync(join(directory, 'closed-' + process.pid),
          code === 0 ? closing ? 'shutdown' : 'disconnect' : 'failed'));
        server.close();
      });
      createInterface({ input: socket }).on('error', () => {}).on('line', raw => {
        const { id, method } = JSON.parse(raw);
        const result = { pid: process.pid, protocolVersion: 1, profileId: config.profileId,
          capabilities: mode === 'missing' ? {} : { tc: true, tm: true, test: true } };
        if (method === 'runtime.shutdown') closing = true;
        const reply = () => socket.write(JSON.stringify({ id, result }) + '\n');
        if (method === 'slow') setTimeout(reply, 120);
        else reply();
        if (closing) socket.end();
      });
    });
    server.listen(0, '127.0.0.1', () => {
      console.log(JSON.stringify({ state: 'READY', port: server.address().port }));
    });
  }
} else {
  assert.equal(role, 'host');
  let port;
  const children = [];
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = (executable, args, options) => {
    assert.equal(executable, process.execPath);
    const child = originalSpawn(executable, [import.meta.filename, 'runtime', directory, mode], options);
    children.push(child);
    child.stdout.once('data', chunk => { port = JSON.parse(chunk.toString()).port; });
    return child;
  };
  net.createConnection = () => net.connect(port, '127.0.0.1');
  syncBuiltinESMExports();
  const { RuntimeManager } = await import('../../packages/vtsuite-runtime-host/src/manager.ts');
  const manager = new RuntimeManager({ executable: process.execPath, stateDirectory: directory, timeoutMs: 6000 });
  const state = () => manager.status();
  if (mode === 'never-ready') {
    const ready = manager.start();
    while (!children.length) await new Promise(resolve => setTimeout(resolve, 5));
    const stopping = manager.dispose();
    await assert.rejects(ready);
    await stopping;
    assert.equal(state().state, 'STOPPED');
    await assert.rejects(manager.start(), { code: 'RUNTIME_DISPOSED' });
  } else if (mode === 'missing') {
    await assert.rejects(manager.acquire('no-tc', ['tc']), { code: 'CAPABILITY_UNAVAILABLE' });
    assert.equal(state().state, 'STOPPED');
    assert.deepEqual(state().consumers, []);
  } else {
    const signal = new AbortController();
    const first = manager.acquire('editor', ['tm']);
    const cancelled = manager.acquire('cancel', [], signal.signal);
    signal.abort();
    await assert.rejects(cancelled);
    const release = await first;
    const original = state().pid;
    console.log(original);
    if (mode === 'abrupt') setInterval(() => {}, 1000);
    if (mode === 'leases') {
      const duplicate = await manager.acquire('editor', ['tc']);
      const events = await manager.acquire('events', []);
      assert.deepEqual(state().consumers, [
        { id: 'editor', capabilities: ['tm', 'tc'] }, { id: 'events', capabilities: [] },
      ]);
      await release();
      await release();
      await events();
      assert.equal(state().pid, original);
      assert.equal(state().state, 'READY');
      await manager.restart();
      assert.equal(children.length, 2);
      assert.notEqual(state().pid, original);
      assert.deepEqual(state().consumers, [{ id: 'editor', capabilities: ['tc'] }]);
      const request = manager.call('slow');
      const stop = duplicate();
      const cancelledDuringStop = new AbortController();
      const next = manager.acquire('temporary', [], cancelledDuringStop.signal);
      cancelledDuringStop.abort();
      assert.equal((await request).pid, children[1].pid);
      await stop;
      await assert.rejects(next);
      assert.equal(state().state, 'STOPPED');
      assert.equal(children.length, 2);
      assert.ok(children.every(c => c.exitCode === 0));
      await manager.dispose();
      await assert.rejects(manager.acquire('late', []), { code: 'RUNTIME_DISPOSED' });
    }
    // In natural mode all application work has ended, but the editor omitted
    // its cleanup callback. The host must still shut down its owned runtime.
  }
}
