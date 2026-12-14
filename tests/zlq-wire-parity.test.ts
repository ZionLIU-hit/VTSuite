import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
import type { TcState } from '../packages/vtsuite-telecommand-ui/src/controller.js';
import { planSplit, splitPage } from '../packages/vtsuite-telecommand-ui/src/zlq-split.js';
import { storeSplitRange } from '../packages/vtsuite-telecommand-ui/src/zlq-split-store.js';
import { transferSplitRange } from '../packages/vtsuite-telecommand-ui/src/zlq-split-transfer.js';

// Reference outputs from VTC 1.8.0 and the two 20241113 controller functions.
// See docs/zlq-parity.md for provenance and ordering. No VTSuite encoder was
// used to compute these three expected digests.
const golden = {
  split: '2c93855b51fc7e27e864f5034d0e2357c3af4f7c128dbdb9911d9566153e012c',
  zlq: '2e48a2228bdb0bdae2de36a476f922425ca41d5d28bacf0407d231f5a0036f35',
  dms: 'b29d6982ecbaf5b5f6698ff5a102c8fd9fca015458e1be8cae9434b03ef43239',
};
const digest = (parts: Buffer[]) => createHash('sha256').update(Buffer.concat(parts)).digest('hex');

test('VTSuite packet preview and saved BIN match the VTC fixture', async t => {
  const rootPath = await mkdtemp(path.join(os.tmpdir(), 'vtsuite-wire-'));
  t.after(() => rm(rootPath, { recursive: true, force: true }));
  const scope = {
    modelId: 'm', rootPath, actor: { kind: 'ui' as const },
    sources: [{ modelId: 'm', id: 'src', displayName: '', category: '', type: 'directory' as const,
      absolutePath: path.join(rootPath, 'commands'), resourceKind: 'command_library' as const }],
  };
  await mkdir(scope.sources[0].absolutePath);
  const signal = new AbortController().signal;
  const packets: Buffer[] = [];
  for (const size of [1, 227, 228, 229, 456, 457, 994, 995, 65537]) {
    const bytes = Uint8Array.from({ length: size }, (_, i) => (31 * i + 7) % 256);
    const plan = planSplit(new Blob([bytes]), '0404', '01020304');
    const saved = await transferSplitRange({
      getSnapshot: () => ({ modelId: 'm' } as TcState),
      request: async (_, args) => storeSplitRange(scope, { ...args, modelId: 'm' }, signal),
      enqueueBins: async () => assert.fail('no queue operation permitted'),
    }, 'm', 'vec' + size + '.dat', plan, 1, plan.count, signal, undefined, { parentId: resourceId('src', '') });
    assert.ok(saved);
    const previews = await splitPage(plan, 1, plan.count);
    assert.deepEqual((await readdir(saved.directory)).sort(),
      Array.from({ length: Math.ceil(size / 228) }, (_, i) => String(i + 1).padStart(4, '0') + '.bin'));
    for (const preview of previews) {
      const bin: Buffer = await readFile(path.join(saved.directory, preview.name));
      assert.equal(bin.length, 256);
      assert.deepEqual(bin, Buffer.from(preview.bytes));
      packets.push(bin);
    }
  }
  assert.equal(packets.length, 308);
  assert.equal(digest(packets), golden.split);

  const probe = process.env.VTSUITE_WIRE_PROBE;
  if (!probe) {
    t.diagnostic('Set VTSUITE_WIRE_PROBE to include native request and test-plan previews.');
    return;
  }
  await t.test('prepared and frozen VTSuite bytes match both controller paths for all 309 samples', async () => {
    const inputs = [Buffer.from('1601c0000005000300010105', 'hex'), ...packets];
    const result = spawnSync(probe, [], {
      input: inputs.map(bin => bin.toString('hex') + '\n').join(''),
      encoding: 'utf8', timeout: 120_000, windowsHide: true,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr);
    const outputs = result.stdout.trim().split(/\r?\n/).map(row => row.split(' '));
    assert.equal(outputs.length, inputs.length);
    const reference = process.env.VTSUITE_WIRE_REFERENCE;
    const expected: string[][] | undefined = reference ? JSON.parse(await readFile(reference, 'utf8')) : undefined;
    if (expected) assert.equal(expected.length, inputs.length);
    for (const [index, row] of outputs.entries()) {
      assert.equal(row.length, 2);
      for (const hex of row) {
        assert.match(hex, /^[0-9a-f]+$/);
        assert.equal(hex.length, 2 * (inputs[index].length + 32));
      }
      if (expected) assert.deepEqual([inputs[index].toString('hex'), ...row], expected[index], 'sample ' + index);
    }
    assert.equal(digest(outputs.map(row => Buffer.from(row[0], 'hex'))), golden.zlq);
    assert.equal(digest(outputs.map(row => Buffer.from(row[1], 'hex'))), golden.dms);
  });
});
