import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import type { LibraryController } from '../packages/vtsuite-library-ui/src/client.js';
import { RuntimeManager } from '../packages/vtsuite-runtime-host/src/manager.js';
import { TelemetryController } from '../packages/vtsuite-telemetry-ui/src/controller.js';
import { TelemetryService } from '../packages/vtsuite-telemetry/src/service.js';

test('Desktop uses Host page revisions across models and keeps changes on a stale decision', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vt-quit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const library = createServices({ catalogPath: path.join(root, 'catalog.json') });
  const models = await Promise.all(['A', 'B'].map(async name => ({ name, id: name,
    rootPath: await mkdtemp(path.join(root, name)) })));
  const runtime = new RuntimeManager({ executable: path.resolve('packages/vtsuite-all/runtime/vtsuite-runtime.exe'),
    stateDirectory: root, tcEnabled: false, tmEnabled: false });
  const service = new TelemetryService(runtime, library);
  const request = (method: string, args: Record<string, unknown>) => {
    const model = models.find(m => m.id === args.modelId)!;
    return service.request(method, args, { modelId: model.id, rootPath: model.rootPath,
      actor: { kind: 'ui' }, sources: [] }, signal);
  };
  const ui = { getSnapshot: () => ({ selectedId: 'A', models }), subscribe: () => () => {} } as unknown as LibraryController;
  const controller = new TelemetryController(ui, async (op, args) => op === 'pending_pages'
    ? { status: 'OK', pages: await service.pendingPages() } : { status: 'OK', ...await request(String(args.method), args) });
  t.after(() => controller.dispose());
  const quit = controller.desktopQuit();
  const a = (await request('tm.page.create', { modelId: 'A', name: 'a' })).page;
  controller.patch({ pages: [a] });
  await request('tm.page.create', { modelId: 'B', name: 'b' });
  assert.deepEqual(await quit.inspect(), ['A · a', 'B · b']);
  assert.equal(controller.hasUnsavedChanges(), true);
  await request('tm.page.update', { modelId: 'A', pageId: a.id, expectedRevision: a.revision, name: 'new' });
  await assert.rejects(quit.finish('discard'), /其他消费者修改/);
  assert.deepEqual(await quit.inspect(), ['A · new', 'B · b']);
  await quit.finish('save');
  assert.equal(controller.hasUnsavedChanges(), false);
  for (const model of models) {
    const persisted = JSON.parse(await readFile(path.join(model.rootPath, '.vtsuite/telemetry.json'), 'utf8'));
    assert.deepEqual(persisted.pages.map((p: { name: string }) => p.name), [model.id === 'A' ? 'new' : 'b']);
  }
  const saved = controller.getSnapshot().pages[0];
  await request('tm.page.update', { modelId: 'A', pageId: a.id, expectedRevision: saved.revision, name: 'discard me' });
  await request('tm.page.create', { modelId: 'A', name: 'temporary' });
  assert.equal((await quit.inspect()).length, 2);
  await quit.finish('discard');
  assert.deepEqual(controller.getSnapshot().pages.map(p => p.name), ['new']);
  assert.deepEqual(await quit.inspect(), []);
  controller.patch({ dirty: true });
  await assert.rejects(quit.inspect(), /协议草稿/);
  assert.equal(controller.hasUnsavedChanges(), true);
});

test('Desktop coalesces quit requests and keeps the live window on cancel or write failure', async () => {
  const { createQuitHandler } = await import(new URL('../scripts/desktop/quit.mjs', import.meta.url).href);
  const actions: string[] = [];
  let response = 2, fail = false;
  const win = { isDestroyed: () => false, isMinimized: () => false, show() {}, focus() {},
    webContents: { getURL: () => 'dsh-app://app/', executeJavaScript: async (expression: string) => {
      if (expression.includes('inspect')) return ['试验 · 临时页'];
      actions.push(expression);
      if (fail) throw new Error('保存失败');
    } } };
  const request = createQuitHandler({ current: () => win, stopped: () => false, confirmTasks: async () => true,
    close: () => actions.push('closed'), dialog: { showMessageBox: async (_: unknown, opts: { type: string }) => {
      actions.push(opts.type); return { response };
    } } });
  await Promise.all([request(), request()]);
  assert.deepEqual(actions.splice(0), ['question']);
  response = 0; fail = true;
  await request();
  assert.deepEqual(actions.splice(0), ['question', 'window.vtsuiteQuit.finish("save")', 'error']);
  fail = false;
  await request();
  assert.deepEqual(actions.splice(0), ['question', 'window.vtsuiteQuit.finish("save")', 'closed']);
  response = 1;
  await request();
  assert.deepEqual(actions, ['question', 'window.vtsuiteQuit.finish("discard")', 'closed']);
});
