import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { unzipSync } from 'fflate';
import { buildSplitZip, fileChunkBytes, maxZipEntries, planSplit, splitPage, splitRangeStats } from '../packages/vtsuite-telecommand-ui/src/zlq-split.js';

const sample = (size: number) => new Blob([Uint8Array.from({ length: size }, (_, i) => i & 255)]);
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

test('ZLQ file packets match VTC 4285cc12 service.py reference bytes including CK1/CK2 and AA padding', async () => {
  const plan = planSplit(sample(229), '0404', '0x10000');
  assert.equal(plan.count, 2);
  const rows = await splitPage(plan, 1, 2);
  assert.deepEqual(rows.map(p => [p.name, p.address, p.length, p.bytes.length, p.checksum]), [
    ['0001.bin', 0x10000, 228, 256, '9FA4'], ['0002.bin', 0x100e4, 1, 256, '473D'],
  ]);
  assert.equal(digest(rows[0].bytes), 'a0a623023fa5bfa7ff7f2fbb12b93a3ff656d19cda3f5aedbbd83ec1e47211ba');
  assert.equal(digest(rows[1].bytes), 'e531cc7c3dfad27e9fbe07882428ce7385252841cbd9616877d3aa8103e748f1');
  assert.equal(planSplit(sample(456), '0404', '0').count, 2);
});

test('range checksum includes first and last packets, only original bytes, wrapping at 32 bits', async () => {
  const plan = planSplit(sample(229), 'FFFF', '10');
  assert.deepEqual(await splitRangeStats(plan, 2, 2), { length: 1, checksum: '000000E4' });
  assert.deepEqual(await splitRangeStats(plan, 1, 2), { length: 229, checksum: '000065FA' });
  const source = new Blob([new Uint8Array(0x1010102).fill(255)]);
  const large = planSplit(source, '0404', '0');
  assert.deepEqual(await splitRangeStats(large, 1, large.count), { length: 0x1010102, checksum: '000000FE' });
  await assert.rejects(buildSplitZip(large, 1, maxZipEntries + 1), /65,535/);
});

test('subset export preserves original packet order, numbering, addresses and bytes', async () => {
  const plan = planSplit(sample(fileChunkBytes * 512 + 7), '0418', '10');
  const zip = unzipSync(await buildSplitZip(plan, 1, 513));
  assert.equal(Object.keys(zip).length, 513);
  assert.deepEqual(Object.keys(zip).slice(-3), ['0511.bin', '0512.bin', '0513.bin']);
  const subset = unzipSync(await buildSplitZip(plan, 512, 513));
  assert.deepEqual(Object.keys(subset), ['0512.bin', '0513.bin']);
  assert.deepEqual(subset['0513.bin'], zip['0513.bin']);
  const last = new DataView(subset['0513.bin'].buffer, subset['0513.bin'].byteOffset);
  assert.equal(last.getUint16(14), 0x0418);
  assert.equal(last.getUint32(17), 0x10 + 512 * 228);
  assert.equal(last.getUint32(21), 7);
});

test('empty, invalid, out-of-range and cancelled requests cannot produce packets or ZIP', async () => {
  assert.throws(() => planSplit(sample(0), '0404', '0'), /为空/);
  assert.throws(() => planSplit(sample(1), '0xXYZ', '0'), /目的地址/);
  assert.throws(() => planSplit(sample(1), '0404', ''), /起始地址/);
  assert.throws(() => planSplit(sample(2), '0404', 'FFFFFFFF'), /32 位/);
  const plan = planSplit(new Blob([Uint8Array.of(255)]), '0404', 'ffffffff');
  const [max] = await splitPage(plan, 1, 1);
  assert.equal(digest(max.bytes), '1e47e9aecb6653e9168a2e96855355c765df3fd45f98c8e15ca8b0b18eb145e2');
  for (const [first, last] of [[0, 1], [1.5, 1], [1, 2], [2, 1]]) {
    await assert.rejects(splitRangeStats(plan, first, last), /包号/);
    await assert.rejects(buildSplitZip(plan, first, last), /包号/);
  }
  await assert.rejects(buildSplitZip(plan, 1, 1, AbortSignal.abort()), { name: 'AbortError' });
});
