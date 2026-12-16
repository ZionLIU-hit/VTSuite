import assert from 'node:assert/strict';
import test from 'node:test';
import { catalogWidths } from '../packages/vtsuite-telecommand-ui/src/catalog-head.js';

test('BIN 列宽只分配自动列，保留勾选框、手动列和最小可用宽度', () => {
  const visible = Array(6).fill(true);
  const saved = [500, 208, null, 2, null, null];
  const wide = catalogWidths('bin', 980, saved, visible);
  assert.equal(wide[0], 30);
  assert.equal(wide[1], 208);
  assert.equal(wide[3], 55);
  assert.equal(wide.reduce((s, w) => s + w), 980);
  assert.deepEqual(catalogWidths('bin', 250, saved, visible), [30, 208, 96, 55, 94, 86]);
  assert.equal(catalogWidths('bin', 980, [null, 5000], visible)[1], 1400);
});

test('预设列在窄窗隐藏再展开时恢复用户宽度', () => {
  const saved = [160, 145, null, 102];
  assert.deepEqual(catalogWidths('preset', 420, saved, [true, false, true, false, true]), [160, 0, 200, 0, 60]);
  assert.deepEqual(catalogWidths('preset', 800, saved, Array(5).fill(true)), [160, 145, 333, 102, 60]);
});
