import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface StandaloneWindowPayload {
  windowId: string;
  pluginId: string;
  label: string;
  instanceNumber: number;
  modelId?: string;
  backendInstanceId: string;
  bounds?: WindowBounds;
}

export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MonitorWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CursorDisplayInfo {
  cursorX: number;
  cursorY: number;
  workArea: MonitorWorkArea;
}

export interface WindowRecord {
  windowId: string;
  pluginId: string;
  label: string;
  instanceNumber: number;
  modelId: string;
  createdAt: number;
  lastSeenAt: number;
  ready: boolean;
  focusRevision: number;
  focusPluginId: string;
  guardReason: string;
}

export interface OpenWindowRequest {
  pluginId: string;
  label?: string;
  modelId?: string;
  baseUrl?: string; // Ignored. Older clients still send this field.
  width?: number;
  height?: number;
  screenX?: number;
  screenY?: number;
}

export interface OpenWindowResponse {
  status: string;
  message?: string;
  windowId?: string;
  instanceNumber?: number;
  title?: string;
  launcher?: string;
  reused?: boolean;
  ready?: boolean;
  focusRevision?: number;
  bounds?: WindowBounds;
  backendInstanceId?: string;
  activeModelId?: string;
  modelRevision?: number;
  windowRevision?: number;
  windows?: WindowRecord[];
}

export interface WindowAuthenticator {
  authenticatedUrl(baseUrl: string): string;
  authorizeIndex(request: IncomingMessage, response: ServerResponse): boolean;
}
export interface WindowWebServer {
  readonly protocol: string;
  readonly port?: number;
  register(route: {
    kind: 'exact'; path: string;
    handler(request: IncomingMessage, response: ServerResponse): void;
  }): () => void;
}
export interface WindowHost {
  connection?: WindowAuthenticator;
  webServer?: WindowWebServer;
}

export interface WindowLaunchDeps {
  platform?: NodeJS.Platform;
  findBrowser?: () => string | null;
  readCursorDisplay?: () => Promise<CursorDisplayInfo | null>;
  spawnBrowser?: (executable: string, args: string[]) => void | Promise<void>;
  userDataRoot?: string;
  now?: () => number;
}

export const WINDOW_HASH_PREFIX = '#vtsuite-window=';
const DEFAULT_WIDTH = 1240;
const DEFAULT_HEIGHT = 820;
const MIN_WIDTH = 640;
const MIN_HEIGHT = 480;
const HEARTBEAT_TTL_MS = 25_000;
const START_TIMEOUT_MS = 60_000;
const RELOAD_TIMEOUT_MS = 3_000;

export const ALLOWED_PLUGIN_LABELS: Record<string, string> = {
  'vtsuite-telemetry': '遥测',
  'vtsuite-telecommand': '遥控',
  'vtsuite-monitoring': '状态监视',
  'vtsuite-history': '历史查询',
  'vtsuite-testing': '测试细则',
  'vtsuite-testing-run': '运行监视',
};

export function sameWindowPlugin(a: string, b: string) {
  return a === b || (a === 'vtsuite-testing' && b === 'vtsuite-testing-run')
    || (a === 'vtsuite-testing-run' && b === 'vtsuite-testing');
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
}

// URL validation alone cannot identify the host. Launches use createLaunchTicket instead.
export function validateLoopbackBaseUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('无效的宿主地址，无法创建独立窗口。');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('仅允许连接当前本地 DSH 服务地址。');
  }
  if (parsed.username || parsed.password || !isLoopbackHostname(parsed.hostname)) {
    throw new Error('独立窗口仅允许连接本机运行的 DSH 服务，已拒绝外部地址。');
  }
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

export function encodeWindowHash(payload: StandaloneWindowPayload): string {
  const json = JSON.stringify(payload);
  const encoded = Buffer.from(json, 'utf8').toString('base64url');
  return WINDOW_HASH_PREFIX + encoded;
}

export function decodeWindowHash(hash: string): StandaloneWindowPayload | null {
  if (!hash || !hash.startsWith(WINDOW_HASH_PREFIX)) return null;
  const raw = hash.slice(WINDOW_HASH_PREFIX.length);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<StandaloneWindowPayload>;
    if (!parsed || typeof parsed.windowId !== 'string' || typeof parsed.pluginId !== 'string') return null;
    if (typeof parsed.instanceNumber !== 'number' || !Number.isFinite(parsed.instanceNumber)) return null;
    return {
      windowId: parsed.windowId,
      pluginId: parsed.pluginId,
      label: typeof parsed.label === 'string' && parsed.label ? parsed.label : (ALLOWED_PLUGIN_LABELS[parsed.pluginId] ?? parsed.pluginId),
      instanceNumber: Math.max(1, Math.floor(parsed.instanceNumber)),
      modelId: typeof parsed.modelId === 'string' ? parsed.modelId : undefined,
      backendInstanceId: typeof parsed.backendInstanceId === 'string' ? parsed.backendInstanceId : '',
      bounds: parsed.bounds && Number.isFinite(parsed.bounds.x) && Number.isFinite(parsed.bounds.y) && Number.isFinite(parsed.bounds.width) && Number.isFinite(parsed.bounds.height)
        ? parsed.bounds : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Compute visible window bounds anchored near the cursor while clamping strictly
 * inside the target monitor's working area (prevents off-screen windows on
 * mixed-DPI or unplugged-monitor setups).
 */
export function clampWindowBounds(
  cursorX: number,
  cursorY: number,
  workArea: MonitorWorkArea,
  requestedWidth = DEFAULT_WIDTH,
  requestedHeight = DEFAULT_HEIGHT,
): WindowBounds {
  const maxWidth = Math.max(320, workArea.width);
  const maxHeight = Math.max(240, workArea.height);
  const width = Math.max(Math.min(MIN_WIDTH, maxWidth), Math.min(Math.round(requestedWidth), maxWidth));
  const height = Math.max(Math.min(MIN_HEIGHT, maxHeight), Math.min(Math.round(requestedHeight), maxHeight));
  const idealX = Math.round(cursorX - width / 2);
  const idealY = Math.round(cursorY - 36);
  const minX = workArea.x;
  const maxX = workArea.x + workArea.width - width;
  const minY = workArea.y;
  const maxY = workArea.y + workArea.height - height;
  return {
    x: Math.max(minX, Math.min(idealX, maxX)),
    y: Math.max(minY, Math.min(idealY, maxY)),
    width,
    height,
  };
}

export function allocateInstanceNumber(records: Iterable<WindowRecord>, pluginId: string): number {
  const used = new Set<number>();
  for (const record of records) {
    if (record.pluginId === pluginId) used.add(record.instanceNumber);
  }
  let candidate = 1;
  while (used.has(candidate)) candidate++;
  return candidate;
}

export function formatWindowTitle(label: string, instanceNumber: number, modelName?: string): string {
  const base = instanceNumber > 1 ? `${label} (${instanceNumber})` : label;
  const trimmedModel = modelName?.trim();
  return trimmedModel ? `${base} — ${trimmedModel}` : base;
}

export function findWindowsAppBrowser(): string | null {
  const candidates = [
    path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.LOCALAPPDATA ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

async function readWindowsCursorDisplay(): Promise<CursorDisplayInfo | null> {
  if (process.platform !== 'win32') return null;
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$p = [System.Windows.Forms.Cursor]::Position',
    '$s = [System.Windows.Forms.Screen]::FromPoint($p)',
    '$w = $s.WorkingArea',
    '[Console]::Write("$($p.X),$($p.Y),$($w.X),$($w.Y),$($w.Width),$($w.Height)")',
  ].join('; ');
  try {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-STA', '-Command', script], {
      windowsHide: true,
      timeout: 3000,
      encoding: 'utf8',
    });
    const parts = stdout.trim().split(',').map(Number);
    if (parts.length !== 6 || parts.some(value => !Number.isFinite(value))) return null;
    return {
      cursorX: parts[0],
      cursorY: parts[1],
      workArea: { x: parts[2], y: parts[3], width: parts[4], height: parts[5] },
    };
  } catch {
    return null;
  }
}

// Desktop renders dsh-app://app/. Only the Host knows the real loopback
// listener. Edge gets a one-use path, never the long-lived DSH launch token.
// DSH issues its normal signed cookie and redirects the browser to "./".
function createLaunchTicket({ webServer, connection }: WindowHost) {
  if (!webServer || !connection || typeof connection.authorizeIndex !== 'function'
      || typeof connection.authenticatedUrl !== 'function' || typeof webServer.register !== 'function'
      || (webServer.protocol !== 'http:' && webServer.protocol !== 'https:')
      || !Number.isInteger(webServer.port) || !webServer.port || webServer.port < 1 || webServer.port > 65535)
    throw new Error('本机 DSH 缺少独立窗口所需的认证服务。');
  const base = new URL(webServer.protocol + '//127.0.0.1:' + webServer.port + '/');
  const route = '/vtsuite-window-' + randomUUID();
  let revoke: (() => void) | undefined;
  const cancel = () => {
    const dispose = revoke;
    revoke = undefined;
    clearTimeout(expire);
    dispose?.();
  };
  const expire = setTimeout(cancel, START_TIMEOUT_MS);
  expire.unref();
  revoke = webServer.register({ kind: 'exact', path: route, handler(req, res) {
    const peer = req.socket.remoteAddress;
    if (!revoke || req.method !== 'GET' || req.url !== route || req.headers.host !== base.host
        || (peer !== '127.0.0.1' && peer !== '::ffff:127.0.0.1')) {
      res.writeHead(404); res.end(); return;
    }
    cancel();
    const original = req.url;
    try {
      const target = new URL(connection.authenticatedUrl(base.href));
      if (target.origin !== base.origin || target.pathname !== '/' || !target.search || target.username || target.password)
        throw new Error('认证服务地址不匹配。');
      req.url = target.pathname + target.search;
      if (connection.authorizeIndex(req, res)) {
        res.writeHead(303, { location: '/', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
        res.end();
      }
    } catch {
      if (!res.headersSent) res.writeHead(503);
      res.end();
    } finally { req.url = original; }
  } });
  return { url: base.origin + route, cancel };
}

async function defaultSpawnBrowser(executable: string, args: string[]) {
  return new Promise<number | undefined>((resolve, reject) => {
    const child = spawn(executable, args, { detached: true, stdio: 'ignore', windowsHide: false });
    child.once('error', () => reject(new Error('浏览器启动失败。')));
    child.once('spawn', () => { child.unref(); resolve(child.pid); });
  });
}

// Browser focus() is advisory. Limit restore requests to the browser process
// started for this app, and only to the requested plugin title.
function focusAppWindow(pids: Set<number>, label: string) {
  if (!pids.size) return;
  const script = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class PanelWindow {
  public delegate bool Callback(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumWindows(Callback cb, IntPtr p);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w, out uint id);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr w,StringBuilder t,int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr w);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr w);
  [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr w,int cmd);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr w);
  public static void Activate(string[] ids, string name) {
    EnumWindows(delegate(IntPtr w, IntPtr p) {
      uint id; GetWindowThreadProcessId(w, out id);
      if (Array.IndexOf(ids, id.ToString()) < 0 || !IsWindowVisible(w)) return true;
      var t = new StringBuilder(512); GetWindowText(w,t,512);
      if (t.ToString()!=name && !t.ToString().StartsWith(name+" ")) return true;
      if (IsIconic(w)) ShowWindowAsync(w,9);
      SetForegroundWindow(w); return false;
    }, IntPtr.Zero);
  }
}
"@
[PanelWindow]::Activate($env:VT_APP_PIDS.Split(','),$env:VT_APP_LABEL)`;
  void execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, timeout: 4000,
      env: { ...process.env, VT_APP_PIDS: [...pids].join(','), VT_APP_LABEL: label } }).catch(() => {});
}

type Lease = {
  record: WindowRecord;
  clientId?: string;
  expiresAt: number;
  cancelTicket?: () => void;
  launching?: Promise<OpenWindowResponse>;
};

export class WindowManager {
  readonly backendInstanceId = randomUUID();
  private readonly leases = new Map<string, Lease>();
  private readonly browserPids = new Set<number>();
  private activeModelId = '';
  private modelRevision = 0;
  private windowRevision = 0;
  private disposed = false;

  constructor(private readonly deps: WindowLaunchDeps = {}) {}

  private now() { return this.deps.now?.() ?? Date.now(); }

  private remove(lease: Lease) {
    if (this.leases.delete(lease.record.windowId)) this.windowRevision++;
    lease.cancelTicket?.();
  }

  private pruneStale() {
    const ts = this.now();
    for (const lease of this.leases.values()) if (lease.expiresAt <= ts) this.remove(lease);
  }

  private forPlugin(pluginId: string) {
    return [...this.leases.values()].find(item => sameWindowPlugin(item.record.pluginId, pluginId));
  }

  isOwner(pluginId: string, windowId: string, backendInstanceId: string, clientId: string) {
    this.pruneStale();
    if (this.disposed || !Object.hasOwn(ALLOWED_PLUGIN_LABELS, pluginId)) return false;
    const lease = this.forPlugin(pluginId);
    if (windowId === 'main') return !lease;
    return backendInstanceId === this.backendInstanceId && !!clientId && lease?.clientId === clientId
      && lease.record.windowId === windowId && lease.record.ready;
  }

  setActiveModel(modelId: string, expectedModelRevision?: number) {
    this.pruneStale();
    const normalized = String(modelId ?? '').trim();
    if (normalized !== this.activeModelId) {
      if (expectedModelRevision !== undefined && expectedModelRevision !== this.modelRevision) {
        return { status: 'MODEL_CHANGED', message: '当前型号已变更，请核对后重试。', ...this.getSharedState() };
      }
      const locked = [...this.leases.values()].find(lease => lease.record.guardReason);
      if (locked) return { status: 'MODEL_LOCKED', message: locked.record.label + '窗口：' + locked.record.guardReason,
        ...this.getSharedState() };
      this.activeModelId = normalized;
      this.modelRevision++;
    }
    return { status: 'OK', ...this.getSharedState() };
  }

  getSharedState() {
    this.pruneStale();
    return {
      backendInstanceId: this.backendInstanceId, activeModelId: this.activeModelId,
      modelRevision: this.modelRevision, windowRevision: this.windowRevision, disposed: this.disposed,
      windows: [...this.leases.values()].map(lease => ({ ...lease.record })),
    };
  }

  heartbeat(windowId: string, pluginId: string, backendInstanceId: string, clientId: string,
    modelId?: string, guardReason = '', previousClientId?: string) {
    this.pruneStale();
    const lease = this.leases.get(windowId);
    if (this.disposed || backendInstanceId !== this.backendInstanceId || !clientId
        || !lease || lease.record.pluginId !== pluginId)
      return { status: 'WINDOW_EXPIRED', message: '独立窗口已失效，请从主窗口重新打开。' };
    // An F5 reload may lose pagehide. Only a successor that knows the
    // previous private client ID can replace it, even during the release grace period.
    const changed = lease.clientId !== clientId;
    if (changed && lease.clientId && lease.clientId !== previousClientId)
      return { status: 'WINDOW_OCCUPIED', message: '此插件已由其他窗口打开。' };
    lease.clientId = clientId;
    lease.cancelTicket?.();
    lease.cancelTicket = undefined;
    const record = lease.record;
    const reason = guardReason.trim().slice(0, 256);
    if (changed || !record.ready || record.guardReason !== reason || (modelId !== undefined && modelId !== record.modelId))
      this.windowRevision++;
    record.ready = true;
    record.lastSeenAt = this.now();
    lease.expiresAt = record.lastSeenAt + HEARTBEAT_TTL_MS;
    if (modelId !== undefined) record.modelId = modelId;
    record.guardReason = reason;
    return { status: 'OK', ...this.getSharedState() };
  }

  closeWindow(windowId: string, backendInstanceId: string, clientId: string, reload = false) {
    this.pruneStale();
    const lease = this.leases.get(windowId);
    if (!lease || backendInstanceId !== this.backendInstanceId || !clientId || lease.clientId !== clientId)
      return { status: 'WINDOW_EXPIRED', message: '窗口已关闭或交还。' };
    if (reload) {
      lease.record.ready = false;
      lease.expiresAt = this.now() + RELOAD_TIMEOUT_MS;
      this.windowRevision++;
    } else this.remove(lease);
    return { status: 'OK', ...this.getSharedState() };
  }

  async openWindow(request: OpenWindowRequest, host: WindowHost): Promise<OpenWindowResponse> {
    if (this.disposed) return { status: 'BACKEND_STOPPING', message: '后台服务正在退出，无法创建新窗口。' };
    const pluginId = String(request.pluginId ?? '').trim();
    if (!Object.hasOwn(ALLOWED_PLUGIN_LABELS, pluginId)) return { status: 'INVALID_ARGUMENT', message: '不支持该独立窗口。' };
    this.pruneStale();
    const existing = this.forPlugin(pluginId);
    if (existing) {
      existing.record.focusRevision++;
      existing.record.focusPluginId = pluginId;
      this.windowRevision++;
      const started = await existing.launching;
      if (started && started.status !== 'OK') return started;
      if (!this.leases.has(existing.record.windowId)) return { status: 'WINDOW_EXPIRED', message: '窗口已关闭，请重新打开。' };
      if (existing.record.ready) {
        focusAppWindow(this.browserPids, existing.record.label);
        if (sameWindowPlugin(pluginId, 'vtsuite-testing'))
          focusAppWindow(this.browserPids, existing.record.label === '运行监视' ? '测试细则' : '运行监视');
      }
      return this.openResult(existing.record, true);
    }
    const platform = this.deps.platform ?? process.platform;
    if (platform !== 'win32') return { status: 'UNSUPPORTED_PLATFORM', message: '当前平台暂不支持拉起 Windows 独立窗口。' };
    const executable = (this.deps.findBrowser ?? findWindowsAppBrowser)();
    if (!executable) return { status: 'HOST_UNAVAILABLE', message: '未检测到 Microsoft Edge 或 Chrome。' };
    // No awaits before reserving the slot: concurrent opens join the same launch.
    const ts = this.now();
    const record: WindowRecord = { windowId: 'vt-win-' + randomUUID(), pluginId,
      label: ALLOWED_PLUGIN_LABELS[pluginId], instanceNumber: 1, modelId: this.activeModelId || request.modelId || '',
      createdAt: ts, lastSeenAt: ts, ready: false, guardReason: '', focusRevision: 0, focusPluginId: pluginId };
    const lease: Lease = { record, expiresAt: ts + START_TIMEOUT_MS };
    this.leases.set(record.windowId, lease);
    this.windowRevision++;
    lease.launching = this.launch(request, host, executable, lease).catch(() => {
      this.remove(lease);
      return { status: 'HOST_UNAVAILABLE', message: '无法启动独立窗口，请检查本地 DSH 服务和浏览器。' };
    });
    return lease.launching;
  }

  private openResult(record: WindowRecord, reused: boolean) {
    return { status: 'OK', windowId: record.windowId, instanceNumber: 1, reused, ready: record.ready,
      title: record.label, focusRevision: record.focusRevision, ...this.getSharedState() };
  }

  private async launch(request: OpenWindowRequest, host: WindowHost, executable: string, lease: Lease) {
    const record = lease.record;
    const display = await (this.deps.readCursorDisplay ?? readWindowsCursorDisplay)();
    const dim = (v: number | undefined) => Number.isFinite(v) ? v : undefined;
    const bounds = clampWindowBounds(display?.cursorX ?? dim(request.screenX) ?? 960,
      display?.cursorY ?? dim(request.screenY) ?? 520, display?.workArea ?? { x: 0, y: 0, width: 1920, height: 1040 },
      dim(request.width), dim(request.height));
    const payload: StandaloneWindowPayload = { windowId: record.windowId, pluginId: record.pluginId,
      label: record.label, modelId: record.modelId || undefined, instanceNumber: 1, backendInstanceId: this.backendInstanceId, bounds };
    const profileDir = path.join(this.deps.userDataRoot ?? path.join(os.tmpdir(), 'vtsuite-standalone-windows'), this.backendInstanceId);
    await mkdir(profileDir, { recursive: true });
    if (this.disposed || !this.leases.has(record.windowId)) throw new Error('窗口启动已取消。');
    const ticket = createLaunchTicket(host);
    lease.cancelTicket = ticket.cancel;
    const args = [
      '--disable-background-timer-throttling',
      '--app=' + ticket.url + encodeWindowHash(payload), '--new-window',
      '--window-position=' + bounds.x + ',' + bounds.y, '--window-size=' + bounds.width + ',' + bounds.height,
      '--user-data-dir=' + profileDir, '--no-first-run', '--no-default-browser-check', '--disable-features=Translate',
    ];
    if (this.deps.spawnBrowser) await this.deps.spawnBrowser(executable, args);
    else {
      const pid = await defaultSpawnBrowser(executable, args);
      if (pid) this.browserPids.add(pid);
    }
    return { ...this.openResult(record, false), bounds, launcher: path.basename(executable) };
  }

  dispose() {
    this.disposed = true;
    for (const lease of this.leases.values()) this.remove(lease);
    this.browserPids.clear();
  }
}
