import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {
  ALLOWED_PLUGIN_LABELS, WindowManager, type WindowHost, type WindowWebServer,
  allocateInstanceNumber,
  clampWindowBounds,
  decodeWindowHash,
  encodeWindowHash,
  formatWindowTitle,
  validateLoopbackBaseUrl,
} from '../packages/vtsuite-library-ui/src/window-manager.js';
import {
  formatStandaloneTitle,
  getStandaloneWindow,
  getWindowId,
  isDetachablePlugin,
  isOutsideViewport,
  isStandaloneWindow,
  parseStandaloneWindowHash,
  resetStandaloneWindowCacheForTest,
  shouldMountPlugin,
} from '../packages/vtsuite-library-ui/src/standalone-window.js';

describe('VTSuite multi-window single-backend architecture', () => {
  it('validates loopback-only DSH host URLs and strips query/hash', () => {
    assert.equal(validateLoopbackBaseUrl('http://127.0.0.1:4312/?token=old#abc'), 'http://127.0.0.1:4312/');
    assert.equal(validateLoopbackBaseUrl('http://localhost:8080/app?x=1'), 'http://localhost:8080/app');
    assert.equal(validateLoopbackBaseUrl('http://[::1]:3000/'), 'http://[::1]:3000/');
    assert.throws(() => validateLoopbackBaseUrl('https://example.com/'), /本机运行/);
    assert.throws(() => validateLoopbackBaseUrl('file:///C:/Windows/win.ini'), /本地 DSH/);
    assert.throws(() => validateLoopbackBaseUrl('not-a-url'), /无效/);
  });

  it('clamps window bounds cleanly inside secondary monitor work areas', () => {
    const secondary = { x: 1920, y: 0, width: 1920, height: 1040 };
    const placed = clampWindowBounds(2880, 120, secondary, 1240, 820);
    assert.equal(placed.width, 1240);
    assert.equal(placed.height, 820);
    assert.ok(placed.x >= secondary.x && placed.x + placed.width <= secondary.x + secondary.width);
    assert.ok(placed.y >= secondary.y && placed.y + placed.height <= secondary.y + secondary.height);

    // Near right-bottom edge of a smaller monitor
    const small = { x: -1280, y: 0, width: 1280, height: 720 };
    const edge = clampWindowBounds(-10, 710, small, 1400, 900);
    assert.equal(edge.x, -1280);
    assert.equal(edge.y, 0);
    assert.equal(edge.width, 1280);
    assert.equal(edge.height, 720);
  });

  function fixture() {
    let now = 1_000_000;
    const launches: string[] = [];
    const events: string[] = [];
    type Route = Parameters<WindowWebServer['register']>[0];
    const routes = new Map<string, Route>();
    const authenticated: string[] = [];
    const host: WindowHost = {
      webServer: { protocol: 'http:', port: 4312, register(route) {
        routes.set(route.path, route); return () => { routes.delete(route.path); };
      } },
      connection: {
        authenticatedUrl: (base: string) => {
          authenticated.push(base);
          return base + '?token=live-backend-token';
        },
        authorizeIndex(req, res) {
          authenticated.push(req.url!);
          res.writeHead(303, { location: './' }); res.end(); return false;
        },
      },
    };
    const manager = new WindowManager({
      platform: 'win32',
      readCursorDisplay: async () => ({ cursorX: 2500, cursorY: 200,
        workArea: { x: 1920, y: 0, width: 1920, height: 1040 } }),
      spawnPanel: async options => {
        launches.push(options.url);
        return { focus() { events.push('focus'); }, close() { events.push('close'); } };
      },
      userDataRoot: path.join(os.tmpdir(), 'vtsuite-multi-window-test'),
      now: () => now,
    });
    const open = (pluginId = 'vtsuite-telemetry', baseUrl = 'dsh-app://app/') =>
      manager.openWindow({ pluginId, modelId: 'A', baseUrl }, host);
    return { manager, open, launches, events, host, routes, authenticated, advance: (ms: number) => { now += ms; } };
  }

  it('reserves a web popup without a native process, a launch ticket or a backend URL', async () => {
    const { manager, host, routes, launches } = fixture();
    const request = { pluginId: 'vtsuite-telemetry', presentation: 'web' as const };
    const first = await manager.openWindow(request, host);
    assert.equal(first.status, 'OK');
    assert.equal(decodeWindowHash(first.webHash!)?.windowId, first.windowId);
    assert.equal(launches.length, 0);
    assert.equal(routes.size, 0);
    assert.equal((await manager.openWindow(request, host)).reused, true);
    manager.cancelWebWindow(first.windowId!, manager.backendInstanceId);
    assert.equal(manager.getSharedState().windows.length, 0);
    const second = await manager.openWindow(request, host);
    manager.heartbeat(second.windowId!, request.pluginId, manager.backendInstanceId, 'client');
    manager.cancelWebWindow(second.windowId!, manager.backendInstanceId);
    assert.equal(manager.getSharedState().windows.length, 1);
    manager.dispose();
  });

  it('focuses only the original desktop helper and closes it on return', async () => {
    const { manager, open, events, launches } = fixture();
    const first = await open();
    manager.heartbeat(first.windowId!, 'vtsuite-telemetry', manager.backendInstanceId, 'client');
    await open();
    assert.deepEqual(events, ['focus']);
    assert.equal(launches.length, 1);
    manager.closeWindow(first.windowId!, manager.backendInstanceId, 'client');
    assert.deepEqual(events, ['focus', 'close']);
    manager.dispose();
  });

  it('reuses only a blank helper after return and issues an independent ticket and ownership', async () => {
    const { host, routes } = fixture();
    let started = 0, parked = 0, reused = 0, closed = 0;
    let release: (() => void) | undefined;
    const manager = new WindowManager({ platform: 'win32',
      spawnPanel: async () => {
        started++;
        return {
          park(blank) { parked++; release = blank; }, close() { closed++; }, focus() {},
          reopen: async next => {
            reused++;
            assert.equal(next.label, '遥控');
            return { focus() {}, close() { closed++; } };
          },
        };
      },
    });
    const first = await manager.openWindow({ pluginId: 'vtsuite-telemetry' }, host);
    const backend = manager.backendInstanceId;
    assert.equal(manager.heartbeat(first.windowId!, 'vtsuite-telemetry', backend, 'tm').status, 'OK');
    manager.closeWindow(first.windowId!, backend, 'tm');
    assert.equal(parked, 1);
    assert.equal(manager.getSharedState().windows.length, 0);
    assert.equal(routes.size, 0);
    release!();
    const second = await manager.openWindow({ pluginId: 'vtsuite-telecommand' }, host);
    assert.notEqual(second.windowId, first.windowId);
    assert.equal(routes.size, 1);
    assert.equal(manager.heartbeat(first.windowId!, 'vtsuite-telemetry', backend, 'tm').status, 'WINDOW_EXPIRED');
    assert.equal(started, 1);
    assert.equal(reused, 1);
    manager.dispose();
    assert.equal(closed, 1);
    assert.equal(routes.size, 0);
  });

  it('never forwards auth to the desktop renderer origin or arbitrary Web ports', async () => {
    for (const url of ['dsh-app://app/', 'null/', 'http://127.0.0.1:7777/other', 'https://example.com/']) {
      const { manager, open, launches, authenticated, routes } = fixture();
      const first = await open('vtsuite-telemetry', url);
      assert.equal(first.status, 'OK');
      assert.equal(first.ready, false);
      assert.equal(first.reused, false);
      assert.equal(first.bounds!.x >= 1920, true);
      assert.equal(launches.length, 1);
      assert.equal(first.launcher, 'VTSuite.Panel.exe');
      const target = new URL(launches[0]);
      assert.equal(target.origin, 'http://127.0.0.1:4312');
      assert.equal(target.search, '');
      const decoded = decodeWindowHash(target.hash)!;
      assert.equal(decoded.backendInstanceId, manager.backendInstanceId);
      assert.equal(decoded.modelId, 'A');
      assert.equal(decoded.windowId, first.windowId);
      assert.equal(JSON.stringify([launches, first]).includes('live-backend-token'), false);
      const route = routes.get(target.pathname)!;
      let status = 0;
      const request = { url: target.pathname, method: 'GET', socket: { remoteAddress: '127.0.0.1' },
        headers: { host: 'localhost:9999' } };
      const response = { writeHead(code: number) { status = code; }, end() {} };
      route.handler(request as never, response as never);
      assert.equal(status, 404);
      assert.deepEqual(authenticated, []);
      request.headers.host = target.host;
      route.handler(request as never, response as never);
      assert.equal(status, 303);
      assert.equal(routes.size, 0);
      assert.deepEqual(authenticated, ['http://127.0.0.1:4312/', '/?token=live-backend-token']);
      assert.equal(request.url, target.pathname);
      route.handler(request as never, response as never);
      assert.equal(status, 404);
      manager.dispose();
    }
  });

  it('reserves the plugin before asynchronous launch, joins concurrent requests and groups testing tabs', async () => {
    const { manager, open, launches } = fixture();
    const [a, b, c, d] = await Promise.all([open(), open(), open('vtsuite-testing'), open('vtsuite-testing-run')]);
    assert.equal(launches.length, 2);
    assert.equal(a.windowId, b.windowId);
    assert.notEqual(a.windowId, c.windowId);
    assert.equal(c.windowId, d.windowId);
    assert.deepEqual([a.reused,b.reused,c.reused,d.reused],[false,true,false,true]);
    const state = manager.getSharedState();
    assert.equal(state.windows.length, 2);
    const row = state.windows.find(item => item.pluginId === 'vtsuite-testing')!;
    assert.equal(row.focusRevision, 1);
    assert.equal(row.focusPluginId, 'vtsuite-testing-run');
    assert.equal(row.ready, false);
    assert.equal(manager.isOwner('vtsuite-testing-run', 'main', '', ''), false);
    assert.equal(manager.isOwner('vtsuite-testing', c.windowId!, manager.backendInstanceId, 'page'), false);
    assert.equal((await open('__proto__')).status, 'INVALID_ARGUMENT');
    assert.equal((await open('vtsuite-library')).status, 'INVALID_ARGUMENT');
    manager.dispose();
  });

  it('requires a live backend and one claimant; reload does not duplicate owners or release a successor', async () => {
    const { manager, open, advance } = fixture();
    const plugin = 'vtsuite-telemetry', backend = manager.backendInstanceId;
    const id = (await open()).windowId!;
    const revision = manager.getSharedState().windowRevision;
    const beat = (client: string) => manager.heartbeat(id, plugin, backend, client, 'A');
    advance(35_000);
    assert.equal(manager.heartbeat(id, plugin, 'old', 'page').status, 'WINDOW_EXPIRED');
    assert.equal(manager.heartbeat(id, 'vtsuite-telecommand', backend, 'page').status, 'WINDOW_EXPIRED');
    assert.equal(beat('first').status, 'OK');
    assert.ok(manager.getSharedState().windowRevision > revision);
    assert.equal(manager.isOwner(plugin,id,backend,'first'), true);
    assert.equal(beat('copy').status, 'WINDOW_OCCUPIED');
    assert.equal(manager.closeWindow(id, backend, 'copy').status, 'WINDOW_EXPIRED');
    assert.equal(manager.closeWindow(id, backend, 'first', true).status, 'OK');
    assert.equal(manager.isOwner(plugin, 'main', '', ''), false);
    assert.equal(beat('copy').status, 'WINDOW_OCCUPIED');
    assert.equal(manager.heartbeat(id, plugin, backend, 'reloaded', 'A', '', 'first').status, 'OK');
    assert.equal(manager.closeWindow(id, backend, 'first').status, 'WINDOW_EXPIRED');
    assert.equal(manager.isOwner(plugin, id, backend, 'reloaded'), true);
    assert.equal(manager.closeWindow(id, backend, 'reloaded').status, 'OK');
    assert.equal(beat('reloaded').status, 'WINDOW_EXPIRED');
    assert.equal(manager.isOwner(plugin, 'main', '', ''), true);
    assert.notEqual((await open()).windowId, id);
    manager.dispose();
  });

  it('rotates the private owner after F5 even if pagehide is lost, and rejects stale releases', async () => {
    const { manager, open } = fixture();
    const plugin = 'vtsuite-telemetry', backend = manager.backendInstanceId;
    const id = (await open()).windowId!;
    const beat = (client: string, prior?: string) => manager.heartbeat(id, plugin, backend, client, 'A', '', prior);
    assert.equal(beat('old-secret').status, 'OK');
    const state = manager.getSharedState();
    assert.equal(JSON.stringify(state).includes('old-secret'), false);
    assert.equal(beat('copy', id).status, 'WINDOW_OCCUPIED');
    assert.equal(beat('successor', 'old-secret').status, 'OK');
    assert.equal(manager.getSharedState().windowRevision, state.windowRevision + 1);
    assert.equal(beat('copy', 'old-secret').status, 'WINDOW_OCCUPIED');
    assert.equal(beat('old-secret').status, 'WINDOW_OCCUPIED');
    assert.equal(manager.closeWindow(id, backend, 'old-secret', true).status, 'WINDOW_EXPIRED');
    assert.equal(manager.isOwner(plugin, id, backend, 'old-secret'), false);
    assert.equal(manager.isOwner(plugin, id, backend, 'successor'), true);
    manager.dispose();
  });

  it('reclaims disconnected, closed, expired and failed launches without leaking authorization', async () => {
    const { manager, open, host, advance, routes } = fixture();
    const plugin = 'vtsuite-telemetry';
    const backend = manager.backendInstanceId;
    const first = await open();
    advance(61_000);
    assert.equal(manager.getSharedState().windows.length, 0);
    assert.equal(routes.size, 0);
    assert.equal(manager.heartbeat(first.windowId!, plugin, backend, 'A').status, 'WINDOW_EXPIRED');
    const second = await open();
    manager.heartbeat(second.windowId!, plugin, backend, 'A');
    advance(26_000);
    assert.equal(manager.isOwner(plugin, 'main', '', ''), true);
    const third = await open();
    manager.heartbeat(third.windowId!, plugin, backend, 'B');
    manager.closeWindow(third.windowId!, backend, 'B', true);
    advance(4000);
    assert.equal(manager.isOwner(plugin, 'main', '', ''), true);
    const failed = await manager.openWindow({pluginId: plugin}, {});
    assert.equal(failed.status, 'HOST_UNAVAILABLE');
    assert.equal(manager.getSharedState().windows.length, 0);
    manager.dispose();
    const other = fixture().manager;
    assert.equal(other.heartbeat(third.windowId!, plugin, backend, 'B').status, 'WINDOW_EXPIRED');
    assert.equal((await manager.openWindow({pluginId: plugin}, host)).status, 'BACKEND_STOPPING');
    other.dispose();
  });

  it('rejects stale model updates and changes while the plugin has unsaved work', async () => {
    const { manager, open } = fixture();
    const model = manager.setActiveModel('A');
    const first = await open();
    const heartbeat = (guard = '') => manager.heartbeat(first.windowId!, 'vtsuite-telemetry',
      manager.backendInstanceId, 'first', 'A', guard);
    heartbeat('记录中');
    assert.equal(manager.setActiveModel('B', model.modelRevision).status, 'MODEL_LOCKED');
    assert.equal(manager.getSharedState().activeModelId, 'A');
    heartbeat();
    assert.equal(manager.setActiveModel('B', model.modelRevision).status, 'OK');
    assert.equal(manager.setActiveModel('A', model.modelRevision).status, 'MODEL_CHANGED');
    assert.equal(manager.getSharedState().activeModelId, 'B');
    manager.dispose();
  });

  it('encodes/decodes hash payloads and formats window titles consistently', () => {
    const hash = encodeWindowHash({
      windowId: 'vt-win-1234',
      pluginId: 'vtsuite-monitoring',
      label: ALLOWED_PLUGIN_LABELS['vtsuite-monitoring'],
      instanceNumber: 2,
      modelId: 'sat-01',
      backendInstanceId: 'backend-1',
    });
    const decodedHost = decodeWindowHash(hash);
    const decodedClient = parseStandaloneWindowHash(hash);
    assert.deepEqual(decodedClient, decodedHost);
    assert.equal(formatWindowTitle('遥测', 1, '测试型号'), '遥测 — 测试型号');
    assert.equal(formatWindowTitle('遥测', 2, '测试型号'), '遥测 (2) — 测试型号');
    assert.equal(formatStandaloneTitle(decodedClient!.label, 1, '测试型号'), '判读 — 测试型号');
    assert.equal(allocateInstanceNumber([], 'vtsuite-telemetry'), 1);
  });

  it('isolates plugin mounting in standalone windows so unrelated plugins never initialize', () => {
    const originalWindow = (globalThis as { window?: unknown }).window;
    const hash = encodeWindowHash({
      windowId: 'vt-win-tm1',
      pluginId: 'vtsuite-telemetry',
      label: '遥测',
      instanceNumber: 1,
      modelId: 'm1',
      backendInstanceId: 'b1',
    });
    const storage = new Map<string, string>();
    try {
      (globalThis as { window?: unknown }).window = {
        location: { hash },
        sessionStorage: {
          getItem: (key: string) => storage.get(key) ?? null,
          setItem: (key: string, value: string) => { storage.set(key, value); },
        },
      };
      resetStandaloneWindowCacheForTest();
      assert.equal(isStandaloneWindow(), true);
      assert.equal(getWindowId(), 'vt-win-tm1');
      assert.equal(getStandaloneWindow()?.pluginId, 'vtsuite-telemetry');
      assert.equal(shouldMountPlugin('vtsuite-telemetry'), true);
      assert.equal(shouldMountPlugin('vtsuite-telecommand'), false);
      assert.equal(shouldMountPlugin('vtsuite-monitoring'), false);
      assert.equal(shouldMountPlugin('vtsuite-history'), false);
      assert.equal(shouldMountPlugin(['vtsuite-testing', 'vtsuite-testing-run']), false);

      // Main window mounts everything
      (globalThis as { window?: unknown }).window = {
        location: { hash: '' },
        sessionStorage: { getItem: () => null, setItem: () => {} },
      };
      resetStandaloneWindowCacheForTest();
      assert.equal(isStandaloneWindow(), false);
      assert.equal(getWindowId(), 'main');
      assert.equal(shouldMountPlugin('vtsuite-telecommand'), true);
      assert.equal(shouldMountPlugin('vtsuite-telemetry'), true);
    } finally {
      (globalThis as { window?: unknown }).window = originalWindow;
      resetStandaloneWindowCacheForTest();
    }
  });

  it('detects detachable plugins and outside-viewport drag releases accurately', () => {
    assert.equal(isDetachablePlugin('vtsuite-telemetry'), true);
    assert.equal(isDetachablePlugin('vtsuite-telecommand'), true);
    assert.equal(isDetachablePlugin('vtsuite-monitoring'), true);
    assert.equal(isDetachablePlugin('vtsuite-history'), true);
    assert.equal(isDetachablePlugin('vtsuite-testing'), true);
    assert.equal(isDetachablePlugin('vtsuite-library'), false);
    assert.equal(isOutsideViewport(500, 400, 1280, 800), false);
    assert.equal(isOutsideViewport(-5, 400, 1280, 800), true);
    assert.equal(isOutsideViewport(1285, 400, 1280, 800), true);
    assert.equal(isOutsideViewport(500, -1, 1280, 800), true);
    assert.equal(isOutsideViewport(500, 805, 1280, 800), true);
  });
});
