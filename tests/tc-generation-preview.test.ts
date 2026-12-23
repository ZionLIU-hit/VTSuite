import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import type { TcState, TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import type { TcResult } from '../packages/vtsuite-telecommand-ui/src/remote.js';

// Components load CSS as text through the desktop bundle. Exercise that same path without a DOM.
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../packages/vtsuite-telecommand-ui/src/components.tsx', import.meta.url))],
  write: false, bundle: true, platform: 'node', format: 'esm', loader: { '.css': 'text' },
  define: { 'process.env.NODE_ENV': '"production"' },
});
const { scheduleGenerationPreview, HexView }: typeof import('../packages/vtsuite-telecommand-ui/src/components.js') =
  await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const result = { status: 'OK', commandId: 'C1', protocolResourceId: 'source', protocolVersion: 'v1', hex: '01 02', transport: { revision: 'i1' } };
function setup(reply: () => Promise<TcResult> = async () => result) {
  const state = { modelId: 'model', page: 'generate', commandId: 'C1', valuesRevision: 3, values: { n: 1 },
    protocol: { resourceId: 'source', version: 'v1' }, communicationRevision: 'i1' } as unknown as TcState;
  let live = state;
  const requests: string[] = [], updates: Partial<TcState>[] = [], errors: string[] = [];
  const controller = {
    getSnapshot: () => live,
    api: async (method: string) => { requests.push(method); return reply(); },
    patch: (update: Partial<TcState>) => { updates.push(update); },
  } as unknown as TelecommandController;
  return {
    requests, updates, errors, change: (change: Partial<TcState>) => { live = { ...live, ...change }; },
    run: (offset = 0) => scheduleGenerationPreview(controller, state, offset, (_, error) => { if (error) errors.push(error); }),
  };
}
test('debounce edits into one silent preview with no generation or send RPC', async () => {
  const api = setup();
  api.run()();
  api.run()();
  api.run();
  await sleep(310);
  assert.deepEqual(api.requests, ['tc.command.preview']);
  assert.deepEqual(api.updates, [{ preview: result, previewStale: false }]);
});
test('ignore late native replies after editing, switching model, page, protocol or interface', async () => {
  for (const change of [{ valuesRevision: 4 }, { modelId: 'other' }, { commandId: 'C2' }, { page: 'catalog' as const },
    { dirty: true }, { modal: { kind: 'create-category' } }, { externalChange: true }, { communicationRevision: 'i2' },
    { protocol: { status: 'OK', resourceId: 'source', version: 'v2' } }]) {
    let finish!: (value: TcResult) => void;
    const api = setup(() => new Promise(resolve => { finish = resolve; }));
    api.run(4096);
    await sleep(10);
    api.change(change);
    finish(result);
    await sleep(0);
    assert.equal(api.updates.length, 0);
    assert.equal(api.errors.length, 0);
  }
});
test('runtime version mismatch cannot activate a stale preview', async () => {
  const api = setup(async () => ({ ...result, protocolVersion: 'v2' }));
  api.run(4096);
  await sleep(15);
  assert.equal(api.updates.length, 0);
  assert.match(api.errors[0], /协议库/);
});
test('source HEX panel remains mounted with no copyable bytes during edits', () => {
  const stale = HexView({ result, stale: true, onCopy: () => {} });
  assert.equal(stale.type, 'section');
  assert.equal(stale.props['aria-label'], '实际编码 HEX');
  assert.equal(stale.props.children[1].props.children, '—');
});

test('opening the category editor suspends queued generation previews', async () => {
  const api = setup();
  api.run(4096);
  api.change({ modal:{kind:'create-category'} });
  await sleep(15);
  assert.deepEqual(api.requests,[]);
  api.change({ modal:null });
  api.run(4096);
  await sleep(15);
  assert.deepEqual(api.requests,['tc.command.preview']);
});
