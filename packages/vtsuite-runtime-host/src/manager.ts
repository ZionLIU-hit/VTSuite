import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createConnection, type Socket } from 'node:net';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { RuntimeFailure } from './failure.js';
import { VtPolicy } from './vt-policy.js';
export { RuntimeFailure } from './failure.js';
interface Pending { resolve(value: Record<string, unknown>): void; reject(error: Error): void; dispose(): void; historyChunks?: Buffer[] }
interface RuntimeResponse {
  id: string;
  result: Record<string, unknown>;
  error?: { message: string; data?: { code?: string; detail?: unknown } };
  historyChunk?: string;
  last?: boolean;
}
export interface RuntimeOptions { executable: string; stateDirectory: string; profileId?: string; tcEnabled?: boolean; tmEnabled?: boolean; allowReal?: boolean; timeoutMs?: number }
export class RuntimeManager {
  private child?: ChildProcessWithoutNullStreams;
  private socket?: Socket;
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private pending = new Map<string, Pending>();
  private consumers = new Map<string, Set<string>>();
  private state: 'STOPPED' | 'STARTING' | 'READY' | 'STOPPING' | 'FAILED' = 'STOPPED';
  private error?: string;
  private profileId = '';
  private operatorSecret = '';
  readonly policy: VtPolicy;
  constructor(readonly options: RuntimeOptions) {
    this.policy = new VtPolicy(path.join(options.stateDirectory, 'vt-policy.json'));
  }
  status() { return { state: this.state, error: this.error, pid: this.child?.pid, consumers: [...this.consumers].map(([id, capabilities]) => ({ id, capabilities: [...capabilities] })) }; }
  async acquire(id: string, capabilities: string[], signal?: AbortSignal) {
    if (!id || capabilities.some(c => c !== 'tc' && c !== 'tm' && c !== 'test')) throw new RuntimeFailure('CAPABILITY_UNAVAILABLE', '请求了当前未实现的能力。');
    if (capabilities.includes('tc') && this.options.tcEnabled === false) throw new RuntimeFailure('CAPABILITY_DISABLED', 'TC Core 已明确禁用。');
    if (capabilities.includes('tm') && this.options.tmEnabled === false) throw new RuntimeFailure('CAPABILITY_DISABLED', 'TM Core 已明确禁用。');
    if (capabilities.includes('test') && (this.options.tcEnabled === false || this.options.tmEnabled === false)) {
      throw new RuntimeFailure('CAPABILITY_DISABLED', '测试细则需要同进程 TC 和 TM 能力。');
    }
    this.consumers.set(id, new Set(capabilities));
    try {
      await this.start(signal);
      const available = await this.call('runtime.requireCapabilities', { capabilities }, signal);
      const registered = available.capabilities as Record<string, unknown>;
      for (const capability of capabilities) if (!registered?.[capability]) throw new RuntimeFailure('CAPABILITY_UNAVAILABLE', `Runtime 缺少 ${capability} 能力。`);
      return () => this.release(id);
    } catch (error) { this.consumers.delete(id); throw error; }
  }
  async release(id: string) { this.consumers.delete(id); if (!this.consumers.size) await this.stop(); }
  async start(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.stopping) await this.stopping;
    if (this.state === 'READY') return;
    if (this.starting) return this.starting;
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) {
      await this.stop();
      return this.start(signal);
    }
    this.starting = this.launch(signal).finally(() => { this.starting = undefined; });
    return this.starting;
  }
  private async launch(signal?: AbortSignal) {
    this.state = 'STARTING'; this.error = undefined;
    try {
      await mkdir(this.options.stateDirectory, { recursive: true });
      if (this.options.profileId) this.profileId = this.options.profileId;
      else {
        const identity = path.join(this.options.stateDirectory, 'profile-id.json');
        try { await writeFile(identity, JSON.stringify({ profileId: randomUUID() }), { flag: 'wx' }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
        this.profileId = (JSON.parse(await readFile(identity, 'utf8')) as { profileId: string }).profileId;
      }
      const socketName = 'vtsuite-' + this.profileId + '-' + randomUUID();
      const token = randomBytes(32).toString('hex');
      this.operatorSecret = randomBytes(32).toString('hex');
      const child = spawn(this.options.executable, [], { windowsHide: true, detached: process.platform === 'win32', stdio: ['pipe', 'pipe', 'pipe'], cwd: path.dirname(this.options.executable), env: { ...process.env, PATH: process.platform === 'win32' ? `${process.env.SystemRoot}\\System32;${process.env.SystemRoot}` : process.env.PATH, QT_PLUGIN_PATH: path.join(path.dirname(this.options.executable), 'plugins'), QT_QPA_PLATFORM_PLUGIN_PATH: undefined } });
      this.child = child;
      const ready = new Promise<void>((resolve, reject) => {
        let stdout = '', stderr = '', settled = false;
        const finish = (error?: Error) => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort); error ? reject(error) : resolve(); };
        const timer = setTimeout(() => finish(new RuntimeFailure('RUNTIME_START_TIMEOUT', '原生 Runtime 启动超时。')), this.options.timeoutMs ?? 15000);
        const abort = () => { child.kill(); finish(new RuntimeFailure('REQUEST_CANCELLED', 'Runtime 启动已取消。')); };
        child.once('error', finish);
        child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); if (stdout.length > 8192) { finish(new RuntimeFailure('RUNTIME_START_FAILED', 'Runtime 启动响应过大。')); return; } if (stdout.includes('"state":"READY"')) finish(); });
        child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-8192); });
        child.once('exit', code => {
          const expected = this.state === 'STOPPING';
          this.state = expected ? 'STOPPED' : 'FAILED';
          this.error = expected ? undefined : `Runtime 异常退出 (${code})：${stderr}`;
          this.socket?.destroy(); this.failPending(new RuntimeFailure('RUNTIME_UNAVAILABLE', this.error ?? 'Runtime 已停止。'));
          finish(new RuntimeFailure('RUNTIME_START_FAILED', this.error ?? 'Runtime 已退出。'));
        });
        child.stdout.once('end', () => { if (!stdout.includes('"state":"READY"')) finish(new RuntimeFailure('RUNTIME_START_FAILED', stderr || 'Runtime 没有就绪。')); });
        signal?.addEventListener('abort', abort, { once: true });
        child.stdin.end(JSON.stringify({ socketName, token, operatorSecret: this.operatorSecret, stateDirectory: this.options.stateDirectory, profileId: this.profileId, parentPid: process.pid, tcEnabled: this.options.tcEnabled !== false, tmEnabled: this.options.tmEnabled !== false, allowReal: this.options.allowReal === true }) + '\n');
      });
      await ready;
      await new Promise<void>((resolve, reject) => {
        const socket = createConnection(process.platform === 'win32' ? '\\\\.\\pipe\\' + socketName : socketName);
        this.socket = socket; let buffer = Buffer.alloc(0);
        socket.once('connect', resolve); socket.once('error', reject);
        socket.on('error', error => { this.error = error.message; this.failPending(new RuntimeFailure('IPC_DISCONNECTED', error.message)); });
        socket.on('close', () => { if (this.state === 'READY') { this.state = 'FAILED'; this.error = 'Runtime IPC 连接已断开。'; } this.failPending(new RuntimeFailure('IPC_DISCONNECTED', 'Runtime IPC 连接已断开。')); });
        socket.on('data', (chunk: Buffer) => {
          buffer = Buffer.concat([buffer, chunk]);
          while (buffer.includes(10)) {
            const index = buffer.indexOf(10); const frame = buffer.subarray(0, index); buffer = buffer.subarray(index + 1);
            if (frame.length > 1024 * 1024) { socket.destroy(new RuntimeFailure('IPC_FRAME_TOO_LARGE', 'Runtime 响应超出限制。')); return; }
            try {
              let response = JSON.parse(frame.toString()) as RuntimeResponse;
              const p = this.pending.get(response.id); if (!p) continue;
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
      const hello = await this.call('runtime.hello', { token, profileId: this.profileId }, signal);
      if (hello.pid !== child.pid || hello.profileId !== this.profileId || hello.protocolVersion !== 1) throw new RuntimeFailure('IPC_IDENTITY_MISMATCH', 'Runtime 进程或 Profile 身份不匹配。');
      const capabilities = [...new Set([...this.consumers.values()].flatMap(set => [...set]))];
      if (capabilities.length) await this.call('runtime.requireCapabilities', { capabilities }, signal);
      this.state = 'READY';
    } catch (error) { this.child?.kill(); this.socket?.destroy(); this.state = 'FAILED'; this.error = error instanceof Error ? error.message : String(error); throw error; }
  }
  call(method: string, args: Record<string, unknown> = {}, signal?: AbortSignal, timeoutMs = this.options.timeoutMs ?? 15000): Promise<Record<string, unknown>> {
    signal?.throwIfAborted();
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.reject(new RuntimeFailure('REQUEST_TIMEOUT', '请求期限已过，不会执行或自动重发。'));
    if (!this.socket || this.socket.destroyed) return Promise.reject(new RuntimeFailure('RUNTIME_UNAVAILABLE', this.error ?? '遥控服务不可用。'));
    const socket = this.socket, id = randomUUID();
    const request = JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...args, protocolVersion: 1, deadlineUtcMs: Date.now() + timeoutMs } }) + '\n';
    if (Buffer.byteLength(request) > 1024 * 1024) return Promise.reject(new RuntimeFailure('IPC_FRAME_TOO_LARGE', '请求超出限制，请使用按范围读取。'));
    return new Promise((resolve, reject) => {
      const cancel = (code: string) => { if (!this.pending.delete(id)) return; socket.write(JSON.stringify({ jsonrpc: '2.0', method: '$/cancelRequest', params: { id } }) + '\n'); pending.dispose(); reject(new RuntimeFailure(code, code === 'REQUEST_TIMEOUT' ? 'Runtime 请求超时；不得自动重发指令。' : '请求已取消。')); };
      const abort = () => cancel('REQUEST_CANCELLED');
      const timer = setTimeout(() => cancel('REQUEST_TIMEOUT'), timeoutMs);
      const pending: Pending = { resolve, reject, dispose: () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); } };
      this.pending.set(id, pending); signal?.addEventListener('abort', abort, { once: true });
      socket.write(request, error => { if (error) { this.pending.delete(id); pending.dispose(); reject(error); } });
    });
  }
  private failPending(error: Error) { for (const p of this.pending.values()) { p.dispose(); p.reject(error); } this.pending.clear(); }
  /** Only the trusted operator Remote calls this after a review dialog action.
   * Agent tools use call() and cannot turn an approved boolean into this proof. */
  confirmOperatorAction(method: 'tc.send.confirm' | 'tc.interface.update' | 'test.publish.approve' | 'test.execute.start' | 'test.execute.confirmStep', args: Record<string, unknown>, signal?: AbortSignal) {
    if (typeof args.bindingMessage !== 'string' || !args.bindingMessage) throw new RuntimeFailure('BINDING_REQUIRED', '需要 Runtime 产生的不可变审核绑定。');
    const operatorProof = createHmac('sha256', this.operatorSecret).update(args.bindingMessage).digest('hex');
    return this.call(method, { ...args, operatorProof }, signal);
  }
  async stop() {
    if (this.stopping) return this.stopping;
    this.stopping = this.shutdown().finally(() => { this.stopping = undefined; }); return this.stopping;
  }
  private async shutdown() {
    if (this.starting) try { await this.starting; } catch {}
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) { this.state = 'STOPPED'; return; }
    this.state = 'STOPPING';
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    try { if (this.socket && !this.socket.destroyed) await this.call('runtime.shutdown', {}, undefined, 3000); }
    catch { this.socket?.destroy(); }
    const timer = setTimeout(() => child.kill(), 4000);
    await exited;
    clearTimeout(timer);
    this.socket?.destroy(); this.socket = undefined; this.child = undefined; this.state = 'STOPPED';
  }
  async restart(signal?: AbortSignal) { await this.stop(); if (this.consumers.size) await this.start(signal); return this.status(); }
}
