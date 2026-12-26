import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ZlqSplitPage } from '../packages/vtsuite-telecommand-ui/src/zlq-split-modal.js';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { decodeResourceId, resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import { storeSplitRange } from '../packages/vtsuite-telecommand-ui/src/zlq-split-store.js';
import { transferSplitRange, maxSplitBatch } from '../packages/vtsuite-telecommand-ui/src/zlq-split-transfer.js';
import { fileChunkBytes, planSplit, splitPage } from '../packages/vtsuite-telecommand-ui/src/zlq-split.js';
import { TelecommandController, type TcState } from '../packages/vtsuite-telecommand-ui/src/controller.js';

const signal = new AbortController().signal;
const sample = (count: number) => planSplit(new Blob([Uint8Array.from({ length: (count - 1) * fileChunkBytes + 5 }, (_, i) => i % 256)]), '1234', '1000');
const scopeFor = (rootPath: string) => ({
  rootPath, modelId: 'm', actor: { kind: 'ui' as const },
  sources: [{ modelId: 'm', type: 'directory' as const, id: 'commands', displayName: '', category: '', resourceKind: 'command_library' as const, absolutePath: path.join(rootPath, '指令') }],
});

test('selected split range persists exact preview bytes, preserves queue order and reuses the same registered BINs', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vt-split-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scope = scopeFor(root), folder = scope.sources[0].absolutePath;
  await mkdir(folder);
  const previous = (globalThis as any).window;
  (globalThis as any).window = { innerWidth: 1300 };
  t.after(() => { (globalThis as any).window = previous; });
  const calls: string[] = [];
  let targetType = 'standard', invalidId = '';
  const controller = new TelecommandController({ subscribe: () => () => {}, getSnapshot: () => ({ selectedId: 'm' }) } as any,
    async (op, args) => {
      if (op === 'split_store') return storeSplitRange(scope, args, signal);
      assert.equal(op, 'api');
      assert.equal(args.method, 'tc.bin.verify');
      const id = String(args.resourceId);
      calls.push(id);
      const payloadHash = createHash('sha256').update(await readFile(path.join(folder, decodeResourceId(id)[1]))).digest('hex');
      assert.equal(args.expectedVersion, payloadHash);
      return { status: 'OK', resourceId: id, file: { name: path.basename(decodeResourceId(id)[1]), size: 256 },
        payloadHash, metadata: { payloadSemantics: id === invalidId ? 'full_datagram' : 'command_payload', targetType } };
    });
  t.after(() => controller.dispose());
  const plan = sample(3);
  const run = () => transferSplitRange(controller, 'm', '试验.bin', plan, 2, 3, signal);
  await run();
  assert.equal(controller.getSnapshot().pending.length, 2);
  assert.equal(controller.getSnapshot().page, 'catalog');
  const rows = await splitPage(plan, 2, 3);
  const files = calls.map((id, i) => {
    const [sid, rel] = decodeResourceId(id);
    assert.equal(sid, 'commands');
    assert.match(rel, new RegExp('^独立指令/[0-9-]+/切包-试验-000' + (i + 2) + '-[a-f0-9]+\\.bin$'));
    return path.join(folder, rel);
  });
  for (const [i, filename] of files.entries()) assert.deepEqual(new Uint8Array(await readFile(filename)), rows[i].bytes);
  await run();
  assert.equal(controller.getSnapshot().pending.length, 4);
  assert.deepEqual(calls.slice(0, 2), calls.slice(2));
  assert.equal((await readdir(path.dirname(files[0]))).length, 2);
  // A legacy source label cannot silently select a transport. A mismatched
  // frame in the final slot must still reject the whole batch.
  targetType = 'dynamics';
  await run();
  const pending = structuredClone(controller.getSnapshot().pending);
  assert.equal(pending.length, 6);
  assert.ok(pending.slice(-2).every(item => item.target === 'dynamics' && !item.interfaceId && !item.interfaceRevision));
  invalidId = calls[1];
  await assert.rejects(run(), /未加入待发区/);
  assert.deepEqual(controller.getSnapshot().pending, pending);
  invalidId = '';
  targetType = 'unknown';
  await assert.rejects(run(), /未加入待发区/);
  assert.deepEqual(controller.getSnapshot().pending, pending);
  targetType = 'standard';
  await writeFile(files[1], 'changed');
  await assert.rejects(run(), /未覆盖/);
  assert.equal(await readFile(files[1], 'utf8'), 'changed');
  assert.deepEqual(controller.getSnapshot().pending, pending);
});

test('folder export matches VTC file names and bytes without queueing or overwriting a previous run', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vt-split-export-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scope = scopeFor(root), folder = path.join(scope.sources[0].absolutePath, '分类');
  await mkdir(folder, { recursive: true });
  const plan = sample(3);
  const run = (parentId = resourceId('commands', '分类')) => transferSplitRange({
    getSnapshot: () => ({ modelId: 'm' } as TcState),
    request: async (_, args) => storeSplitRange(scope, { ...args, modelId: 'm' }, signal),
    enqueueBins: async () => assert.fail('export must not change queue'),
  }, 'm', '试验.dat', plan, 2, 3, signal, undefined, { parentId });
  const first = await run();
  assert.ok(first);
  assert.equal(first.count, 2);
  assert.equal(path.relative(folder, first.directory), '试验-拆包');
  assert.deepEqual((await readdir(first.directory)).sort(), ['0002.bin', '0003.bin']);
  for (const packet of await splitPage(plan, 2, 3))
    assert.deepEqual(new Uint8Array(await readFile(path.join(first.directory, packet.name))), packet.bytes);
  assert.equal(path.basename((await run())!.directory), '试验-拆包-2');
  await assert.rejects(run(resourceId('other', '')), /已登记的指令目录/);
  await assert.rejects(run(resourceId('commands', '../other')));
});

test('split store rejects paths, out-of-scope model, unregistered folders, malformed or oversized input and address overflow', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vt-split-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scope = scopeFor(root);
  const data = { modelId: 'm', source: 'demo', first: 1, destination: 0, address: 0, data: 'FF' };
  for (const patch of [{ source: 'a/b' }, { source: 'a\\b' }, { path: 'unused.bin' }, { modelId: 'other' },
    { address: 0xffffffff, first: 2 }, { address: 0xffffffff, data: '0000' }, { destination: -1 }, { first: 0 },
    { data: 'F' }, { data: 'ZZ' }, { data: 'FF'.repeat(fileChunkBytes * maxSplitBatch + 1) }]) {
    await assert.rejects(storeSplitRange(scope, { ...data, ...patch }, signal));
  }
  await assert.rejects(storeSplitRange({ ...scope, sources: [] }, data, signal));
  await assert.rejects(storeSplitRange({ ...scope, actor: { kind: 'agent' } }, data, signal));
  await assert.rejects(storeSplitRange(scope, data, AbortSignal.abort()), { name: 'AbortError' });
  assert.deepEqual(await readdir(root), []);
});

test('split transfer batches large jobs once and never appends partial, cancelled or cross-model results', async () => {
  const total = maxSplitBatch + 1;
  const plan = sample(total);
  let modelId = 'm', mode = 'complete';
  const batches: number[] = [], queue: string[][] = [];
  const run = (signal: AbortSignal) => transferSplitRange({
    getSnapshot: () => ({ modelId } as TcState),
    request: async (_op, args) => {
      const n = Number(args?.first);
      batches.push(n);
      const resourceIds = Array.from({ length: Math.ceil(String(args?.data).length / 2 / fileChunkBytes) }, (_, i) => String(n + i));
      if (n > 1 && mode === 'change') modelId = 'other';
      if (n > 1 && mode === 'short') resourceIds.pop();
      return { status: 'OK', resourceIds, hashes: resourceIds.map(() => 'a'.repeat(64)) };
    },
    enqueueBins: async ids => { queue.push(ids); return true; },
  }, 'm', 'sample.bin', plan, 1, total, signal);
  await run(signal);
  assert.deepEqual(batches, [1, total]);
  assert.deepEqual(queue, [Array.from({ length: total }, (_, i) => String(i + 1))]);
  await assert.rejects(run(AbortSignal.abort()), { name: 'AbortError' });
  mode = 'short'; await assert.rejects(run(signal), /回执不完整/);
  mode = 'change'; await assert.rejects(run(signal), /型号已切换/);
  assert.equal(queue.length, 1);
});

test('split page keeps file controls in the workspace when the host sidebar is absent', () => {
  const html = renderToStaticMarkup(createElement(ZlqSplitPage, {
    controller: {} as TelecommandController, state: { modelId: 'm', page: 'split' } as TcState,
  }));
  assert.match(html, /选择源文件…/);
  assert.match(html, /开始切包/);
  assert.match(html, /起始地址/);
  assert.match(html, /飞控（0404）/);
  assert.match(html, /综2（0418）/);
  assert.match(html, /图导（0420）/);
  assert.match(html, /自定义 HEX/);
  assert.match(html, /BIN 输出目录/);
  assert.match(html, /value="00000001"/);
  assert.doesNotMatch(html, /role="dialog"|确认发送|申请发送审核/);
});
