import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createConnection, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { RuntimeFailure } from './failure.js';
import { RuntimeObserver, type RuntimeObservationOptions, type RuntimeRpcSample } from './observation.js';
import { SourceRegistry } from './source-registry.js';
import { VtPolicy } from './vt-policy.js';
export { RuntimeFailure } from './failure.js';
export type { RuntimeObservationOptions, RuntimeRpcSample } from './observation.js';
interface Pending { done: Promise<void>; resolve(value: Record<string, unknown>): void; reject(error: Error): void; dispose(): void; historyChunks?: Buffer[]; sample?: RuntimeRpcSample }
interface RuntimeResponse {
  id: string;
  result: Record<string, unknown>;
  error?: { message: string; data?: { code?: string; detail?: unknown } };
  historyChunk?: string;
  last?: boolean;
}
export interface RuntimeOptions { executable: string; stateDirectory: string; profileId?: string;
  /** Communication permissions are distinct from installed Core services. */
  tcEnabled?: boolean; tmEnabled?: boolean; tcCoreEnabled?: boolean; tmCoreEnabled?: boolean; testEnabled?: boolean; timeoutMs?: number; observation?: RuntimeObservationOptions }
function unrefChild(child: ChildProcessWithoutNullStreams) {
  child.unref();
  for (const stream of child.stdio) if (stream instanceof Socket) stream.unref();
}

function waitForExit(child: ChildProcessWithoutNullStreams, timeout: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise(resolve => {
    const exited = () => { clearTimeout(timer); resolve(true); };
    const timer = setTimeout(() => { child.off('exit', exited); resolve(false); }, timeout);
    child.once('exit', exited);
  });
}

export class RuntimeManager {
  private child?: ChildProcessWithoutNullStreams;
  private socket?: Socket;
  private sources?: SourceRegistry;
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private startupAbort?: AbortController;
  private disposed = false;
  private readonly idle = () => { void this.dispose().catch(error => { this.error = String(error); }); };
  private pending = new Map<string, Pending>();
  private consumers = new Map<string, Set<string[]>>();
  private state: 'STOPPED' | 'STARTING' | 'READY' | 'STOPPING' | 'FAILED' = 'STOPPED';
  private error?: string;
  private profileId = '';
  private instanceId = '';
  identity() {
    return { profileId: this.options.profileId ?? this.profileId, state: this.state,
      instanceId: this.state === 'READY' ? this.instanceId : '', pid: this.child?.pid };
  }
  private operatorSecret = '';
  private readonly observer?: RuntimeObserver;
  readonly policy: VtPolicy;
  constructor(readonly options: RuntimeOptions) {
    this.policy = new VtPolicy(path.join(options.stateDirectory, 'vt-policy.json'));
    if (options.observation) this.observer = new RuntimeObserver(options.observation, options.stateDirectory);
  }
  status() {
    const consumers = [...this.consumers].map(([id, leases]) => ({ id, capabilities: [...new Set([...leases].flat())] }));
    return { state: this.state, error: this.error, pid: this.child?.pid, consumers };
  }
  async acquire(id: string, capabilities: string[], signal?: AbortSignal) {
    if (!id || capabilities.some(c => c !== 'tc' && c !== 'tm' && c !== 'test')) throw new RuntimeFailure('CAPABILITY_UNAVAILABLE', '请求了当前未实现的能力。');
    if (capabilities.includes('tc') && this.options.tcCoreEnabled === false) throw new RuntimeFailure('CAPABILITY_DISABLED', 'TC Core 已明确禁用。');
    if (capabilities.includes('tm') && this.options.tmCoreEnabled === false) throw new RuntimeFailure('CAPABILITY_DISABLED', 'TM Core 已明确禁用。');
    if (capabilities.includes('test') && (this.options.tcCoreEnabled === false || this.options.tmCoreEnabled === false || this.options.testEnabled === false)) {
      throw new RuntimeFailure('CAPABILITY_DISABLED', '测试细则需要同进程 TC 和 TM 能力。');
    }
    this.checkOpen();
    signal?.throwIfAborted();
    const leases = this.consumers.get(id) ?? new Set<string[]>();
    const lease = [...capabilities];
    leases.add(lease);
    this.consumers.set(id, leases);
    const release = async () => {
      if (this.consumers.get(id) !== leases || !leases.delete(lease) || leases.size) return;
      await this.release(id);
    };
    try {
      // Cancelling a single subscriber must not abort another subscriber's launch.
      const ready = this.ensureStarted(undefined, true);
      if (signal) {
        let abort!: () => void;
        const cancelled = new Promise<never>((_, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
        });
        try { await Promise.race([ready, cancelled]); }
        finally { signal.removeEventListener('abort', abort); }
      } else await ready;
      this.checkOpen();
      if (this.consumers.get(id) !== leases || !leases.has(lease)) throw new RuntimeFailure('REQUEST_CANCELLED', 'Runtime 引用已释放。');
      const available = await this.call('runtime.requireCapabilities', { capabilities: lease }, signal);
      const registered = available.capabilities as Record<string, unknown>;
      for (const capability of lease) if (!registered?.[capability]) throw new RuntimeFailure('CAPABILITY_UNAVAILABLE', `Runtime 缺少 ${capability} 能力。`);
      this.checkOpen();
      return release;
    } catch (error) { await release(); throw error; }
  }
  async release(id: string) { if (this.consumers.delete(id) && !this.consumers.size) await this.stop(); }
  private checkOpen() {
    if (this.disposed) throw new RuntimeFailure('RUNTIME_DISPOSED', 'Runtime Host 已关闭。');
  }
  start(signal?: AbortSignal): Promise<void> {
    return this.ensureStarted(signal, false);
  }
  private async ensureStarted(signal: AbortSignal | undefined, forConsumer: boolean): Promise<void> {
    if (this.stopping) await this.stopping;
    this.checkOpen();
    if (forConsumer && !this.consumers.size) return;
    signal?.throwIfAborted();
    if (this.state === 'READY') return;
    if (this.starting) return this.starting;
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) {
      await this.stop();
      return this.ensureStarted(signal, forConsumer);
    }
    const startup = this.startupAbort = new AbortController();
    const cancelled = signal ? AbortSignal.any([signal, startup.signal]) : startup.signal;
    this.starting = this.launch(cancelled).finally(() => { this.starting = undefined; this.startupAbort = undefined; });
    return this.starting;
  }
  private async launch(signal: AbortSignal) {
    this.state = 'STARTING'; this.error = undefined;
    let authenticated = false;
    try {
      await mkdir(this.options.stateDirectory, { recursive: true });
      if (this.options.profileId) this.profileId = this.options.profileId;
      else {
        const identity = path.join(this.options.stateDirectory, 'profile-id.json');
        try { await writeFile(identity, JSON.stringify({ profileId: randomUUID() }), { flag: 'wx' }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
        this.profileId = (JSON.parse(await readFile(identity, 'utf8')) as { profileId: string }).profileId;
      }
      signal.throwIfAborted();
      // QLocalServer places relative names in the system temp directory.
      // Keep Unix names short enough for the sockaddr_un path limit.
      const socketName = process.platform === 'win32'
        ? 'vtsuite-' + this.profileId + '-' + randomUUID()
        : 'vtsuite-' + randomBytes(16).toString('base64url');
      const token = randomBytes(32).toString('hex');
      this.operatorSecret = randomBytes(32).toString('hex');
      const child = spawn(this.options.executable, [], { windowsHide: true, detached: process.platform === 'win32', stdio: ['pipe', 'pipe', 'pipe'], cwd: path.dirname(this.options.executable), env: { ...process.env, PATH: process.platform === 'win32' ? `${process.env.SystemRoot}\\System32;${process.env.SystemRoot}` : process.env.PATH, QT_PLUGIN_PATH: path.join(path.dirname(this.options.executable), 'plugins'), QT_QPA_PLATFORM_PLUGIN_PATH: undefined } });
      this.child = child;
      const ready = new Promise<void>((resolve, reject) => {
        let stdout = '', stderr = '', settled = false;
        const finish = (error?: Error) => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort); error ? reject(error) : resolve(); };
        const timer = setTimeout(() => finish(new RuntimeFailure('RUNTIME_START_TIMEOUT', '原生 Runtime 启动超时。')), this.options.timeoutMs ?? 15000);
        const abort = () => { finish(new RuntimeFailure('REQUEST_CANCELLED', 'Runtime 启动已取消。')); };
        child.on('error', finish);
        child.stdin.once('error', finish);
        child.stdout.once('error', finish);
        child.stderr.once('error', finish);
        child.stdout.on('data', (chunk: Buffer) => { if (settled) return; stdout += chunk.toString(); if (stdout.length > 8192) { finish(new RuntimeFailure('RUNTIME_START_FAILED', 'Runtime 启动响应过大。')); return; } if (stdout.includes('"state":"READY"')) finish(); });
        child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-8192); });
        child.once('exit', code => {
          if (child !== this.child) return;
          process.off('beforeExit', this.idle);
          const expected = this.state === 'STOPPING';
          this.child = undefined;
          this.state = expected ? 'STOPPED' : 'FAILED';
          this.error = expected ? undefined : `Runtime 异常退出 (${code})：${stderr}`;
          this.socket?.destroy(); this.failPending(new RuntimeFailure('RUNTIME_UNAVAILABLE', this.error ?? 'Runtime 已停止。'));
          finish(new RuntimeFailure('RUNTIME_START_FAILED', this.error ?? 'Runtime 已退出。'));
        });
        child.stdout.once('end', () => { if (!stdout.includes('"state":"READY"')) finish(new RuntimeFailure('RUNTIME_START_FAILED', stderr || 'Runtime 没有就绪。')); });
        signal?.addEventListener('abort', abort, { once: true });
        child.stdin.end(JSON.stringify({ socketName, token, operatorSecret: this.operatorSecret, stateDirectory: this.options.stateDirectory, profileId: this.profileId, parentPid: process.pid,
          tcEnabled: this.options.tcEnabled !== false, tmEnabled: this.options.tmEnabled !== false,
          tcCoreEnabled: this.options.tcCoreEnabled !== false, tmCoreEnabled: this.options.tmCoreEnabled !== false,
          testEnabled: this.options.testEnabled !== false }) + '\n');
      });
      await ready;
      signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const socket = createConnection(process.platform === 'win32' ? '\\\\.\\pipe\\' + socketName : path.join(tmpdir(), socketName));
        this.sources = undefined;
        this.socket = socket; let buffer = Buffer.alloc(0);
        const timeout = setTimeout(() => socket.destroy(new RuntimeFailure('RUNTIME_START_TIMEOUT', 'Runtime IPC 连接超时。')), this.options.timeoutMs ?? 15000);
        const abort = () => socket.destroy(new RuntimeFailure('REQUEST_CANCELLED', 'Runtime 启动已取消。'));
        signal.addEventListener('abort', abort, { once: true });
        const cleanup = () => { clearTimeout(timeout); signal.removeEventListener('abort', abort); };
        socket.once('connect', () => { cleanup(); resolve(); });
        socket.on('error', error => {
          cleanup();
          reject(error);
          if (this.socket !== socket) return;
          this.error = error.message;
          this.failPending(new RuntimeFailure('IPC_DISCONNECTED', error.message));
        });
        socket.on('close', () => {
          cleanup();
          const error = new RuntimeFailure('IPC_DISCONNECTED', 'Runtime IPC 连接已断开。');
          reject(error);
          if (this.socket !== socket) return;
          if (this.state === 'READY') { this.state = 'FAILED'; this.error = error.message; }
          this.failPending(error);
        });
        socket.on('data', (chunk: Buffer) => {
          if (this.socket !== socket) return;
          buffer = Buffer.concat([buffer, chunk]);
          while (buffer.includes(10)) {
            const index = buffer.indexOf(10); const frame = buffer.subarray(0, index); buffer = buffer.subarray(index + 1);
            if (frame.length > 1024 * 1024) { socket.destroy(new RuntimeFailure('IPC_FRAME_TOO_LARGE', 'Runtime 响应超出限制。')); return; }
            try {
              let response = JSON.parse(frame.toString()) as RuntimeResponse;
              const p = this.pending.get(response.id); if (!p) continue;
              if (p.sample) p.sample.responseBytes += frame.length + 1;
              if (typeof response.historyChunk === 'string') {
                (p.historyChunks ??= []).push(Buffer.from(response.historyChunk, 'base64'));
                if (!response.last) continue;
                const id = response.id;
                response = JSON.parse(inflateSync(Buffer.concat(p.historyChunks)).toString()) as RuntimeResponse;
                if (response.id !== id) throw new Error('History response ID mismatch');
              }
              this.pending.delete(response.id); p.dispose();
              if (response.error) p.reject(new RuntimeFailure(response.error.data?.code ?? 'IPC_ERROR', response.error.message, response.error.data?.detail)); else p.resolve(response.result);
            } catch { socket.destroy(new RuntimeFailure('IPC_INVALID_RESPONSE', 'Runtime 返回无效 JSON。')); return; }
          }
          if (buffer.length > 1024 * 1024) socket.destroy(new RuntimeFailure('IPC_FRAME_TOO_LARGE', 'Runtime 响应超出限制。'));
        });
      });
      if (this.observer) this.observer.generation++;
      const hello = await this.call('runtime.hello', { token, profileId: this.profileId }, signal);
      if (hello.pid !== child.pid || hello.profileId !== this.profileId || hello.protocolVersion !== 1) throw new RuntimeFailure('IPC_IDENTITY_MISMATCH', 'Runtime 进程或 Profile 身份不匹配。');
      authenticated = true;
      if (hello.sourceRegistry === 1) this.sources = new SourceRegistry();
      this.instanceId = randomUUID();
      if (hello.available) {
        const available = hello.available as Record<string, unknown>;
        const tc = this.options.tcCoreEnabled !== false, tm = this.options.tmCoreEnabled !== false;
        if (Boolean(available.tc) !== tc || Boolean(available.tm) !== tm || Boolean(available.test) !== (tc && tm && this.options.testEnabled !== false))
          throw new RuntimeFailure('CAPABILITY_MISMATCH', '原生能力与工作台配置不一致，请核对当前安装版本。');
      }
      const capabilities = [...new Set(this.status().consumers.flatMap(c => c.capabilities))];
      if (capabilities.length) await this.call('runtime.requireCapabilities', { capabilities }, signal);
      signal.throwIfAborted();
      // The native process already watches the parent handle and authenticated
      // pipe. Neither side may keep the other alive when the host loop drains.
      // Active requests retain their own deadline timers.
      unrefChild(child);
      this.socket?.unref();
      process.once('beforeExit', this.idle);
      this.state = 'READY';
    } catch (error) {
      this.socket?.destroy();
      if (this.child?.pid && this.child.exitCode === null && this.child.signalCode === null) {
        unrefChild(this.child);
        // Disconnecting the authenticated pipe already requests a clean exit.
        if (!authenticated) try { this.child.kill(); } catch { /* stop() also bounds the fallback */ }
      }
      this.state = 'FAILED';
      this.error = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }
  call(method: string, args: Record<string, unknown> = {}, signal?: AbortSignal, timeoutMs = this.options.timeoutMs ?? 15000): Promise<Record<string, unknown>> {
    const registry = this.sources, socket = this.socket;
    if (!registry || !Array.isArray((args.scope as Record<string, unknown> | undefined)?.sources))
      return this.send(method, args, signal, timeoutMs);
    signal?.throwIfAborted();
    const deadline = Date.now() + timeoutMs;
    const send = (op: string, payload: Record<string, unknown>) => {
      if (socket !== this.socket || registry !== this.sources)
        return Promise.reject(new RuntimeFailure('SCOPE_EXPIRED', 'Runtime 连接已更换，请重新核对。'));
      return this.send(op, payload, signal, deadline - Date.now());
    };
    return registry.compact(args, chunk => send('runtime.scope.register', chunk)).then(wire => send(method, wire));
  }
  private send(method: string, args: Record<string, unknown>, signal: AbortSignal | undefined, timeoutMs: number): Promise<Record<string, unknown>> {
    signal?.throwIfAborted();
    if ((this.disposed || this.state === 'STOPPING') && method !== 'runtime.shutdown')
      return Promise.reject(new RuntimeFailure('RUNTIME_STOPPING', 'Runtime 正在安全停止。'));
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.reject(new RuntimeFailure('REQUEST_TIMEOUT', '请求期限已过，不会执行或自动重发。'));
    if (!this.socket || this.socket.destroyed) return Promise.reject(new RuntimeFailure('RUNTIME_UNAVAILABLE', this.error ?? '遥控服务不可用。'));
    const socket = this.socket, id = randomUUID();
    const request = JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...args, protocolVersion: 1, deadlineUtcMs: Date.now() + timeoutMs } }) + '\n';
    const bytes = Buffer.byteLength(request);
    if (bytes > 1024 * 1024) return Promise.reject(new RuntimeFailure('IPC_FRAME_TOO_LARGE', '请求超出限制，请使用按范围读取。'));
    const observation = this.observer?.begin(request, bytes, this.pending.size + 1, this.profileId, this.child?.pid);
    const reply = new Promise<Record<string, unknown>>((resolve, reject) => {
      const cancel = (code: string) => { if (!this.pending.delete(id)) return; socket.write(JSON.stringify({ jsonrpc: '2.0', method: '$/cancelRequest', params: { id } }) + '\n'); pending.dispose(); reject(new RuntimeFailure(code, code === 'REQUEST_TIMEOUT' ? 'Runtime 请求超时；不得自动重发指令。' : '请求已取消。')); };
      const abort = () => cancel('REQUEST_CANCELLED');
      const timer = setTimeout(() => cancel('REQUEST_TIMEOUT'), timeoutMs);
      let settled!: () => void;
      const done = new Promise<void>(resolveDone => { settled = resolveDone; });
      const pending: Pending = { done, resolve, reject, dispose: () => { settled(); clearTimeout(timer); signal?.removeEventListener('abort', abort); } };
      if (observation) pending.sample = observation.sample;
      this.pending.set(id, pending); signal?.addEventListener('abort', abort, { once: true });
      socket.write(request, error => { if (error) { this.pending.delete(id); pending.dispose(); reject(error); } });
    });
    // Attach diagnostics independently of request settlement. A failing sink
    // (including an async one) cannot change the caller's result or retry it.
    if (observation) void reply.then(result => observation.finish(result), error => observation.finish(undefined, error)).catch(() => {});
    return reply;
  }
  private failPending(error: Error) { for (const p of this.pending.values()) { p.dispose(); p.reject(error); } this.pending.clear(); }
  /** Only the trusted operator Remote calls this after a review dialog action.
   * Agent tools use call() and cannot turn an approved boolean into this proof. */
  confirmOperatorAction(method: 'tc.send.confirm' | 'tc.interface.update' | 'test.publish.approve' | 'test.execute.start' | 'test.execute.confirmStep', args: Record<string, unknown>, signal?: AbortSignal) {
    if (typeof args.bindingMessage !== 'string' || !args.bindingMessage) throw new RuntimeFailure('BINDING_REQUIRED', '需要 Runtime 产生的不可变审核绑定。');
    const operatorProof = createHmac('sha256', this.operatorSecret).update(args.bindingMessage).digest('hex');
    return this.call(method, { ...args, operatorProof }, signal);
  }
  async dispose() {
    this.disposed = true;
    this.consumers.clear();
    await this.stop();
  }
  async stop() {
    if (this.stopping) return this.stopping;
    this.stopping = this.shutdown().finally(() => { this.stopping = undefined; });
    return this.stopping;
  }
  private async shutdown() {
    this.startupAbort?.abort();
    if (this.starting) try { await this.starting; } catch {}
    process.off('beforeExit', this.idle);
    const child = this.child;
    this.state = 'STOPPING';
    try {
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        if (this.socket && !this.socket.destroyed) {
          // Finish short in-flight operations before Native cancels its active
          // tokens. Never retry or replay any operation during teardown.
          if (this.pending.size) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const grace = new Promise<void>(resolve => { timer = setTimeout(resolve, 1500); });
            try { await Promise.race([grace, Promise.all([...this.pending.values()].map(p => p.done))]); }
            finally { clearTimeout(timer); }
          }
          try { await this.call('runtime.shutdown', {}, undefined, 3000); }
          catch { this.socket?.destroy(); }
        }
        if (!await waitForExit(child, 4000)) {
          // Only the exact ChildProcess we spawned is eligible. A failed kill
          // or a lost exit notification must never hang plugin disposal.
          let failure = '';
          try {
            if (this.child === child && !child.kill('SIGKILL')) failure = '系统未接受停止请求。';
          } catch (error) { failure = String(error); }
          if (!await waitForExit(child, 1000)) {
            this.state = 'FAILED';
            this.error = '等待 Runtime 退出超时。' + failure;
            throw new RuntimeFailure('RUNTIME_STOP_TIMEOUT', this.error);
          }
        }
      }
      this.child = undefined;
      this.state = 'STOPPED';
    } finally {
      this.socket?.destroy();
      this.socket = undefined;
      this.operatorSecret = '';
      this.failPending(new RuntimeFailure('RUNTIME_UNAVAILABLE', 'Runtime 已停止。'));
    }
  }
  async restart(signal?: AbortSignal) { await this.stop(); if (this.consumers.size) await this.start(signal); return this.status(); }
}
