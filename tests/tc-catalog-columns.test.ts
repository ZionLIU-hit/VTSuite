import assert from 'node:assert/strict';
import test from 'node:test';
import { catalogWidths, freezeVisibleColumns, resizeCatalogColumns } from '../packages/vtsuite-telecommand-ui/src/catalog-head.js';

test('BIN 列宽只分配自动列，保留勾选框、手动列和最小可用宽度', () => {
  const visible = Array(7).fill(true);
  const saved = [500, 208, null, 2, null, null];
  const wide = catalogWidths('bin', 980, saved, visible);
  assert.equal(wide[0], 30);
  assert.equal(wide[1], 208);
  assert.equal(wide[3], 55);
  assert.equal(wide.reduce((s, w) => s + w), 980);
  assert.deepEqual(catalogWidths('bin', 250, saved, visible), [30, 208, 96, 55, 94, 104, 86]);
  assert.equal(catalogWidths('bin', 980, [null, 5000], visible)[1], 1400);
});

test('预设列在窄窗隐藏再展开时恢复用户宽度', () => {
  const saved = [160, 145, null, 102];
  assert.deepEqual(catalogWidths('preset', 420, saved, [true, false, true, false, true]), [160, 0, 200, 0, 60]);
  assert.deepEqual(catalogWidths('preset', 800, saved, Array(5).fill(true)), [160, 145, 333, 102, 60]);
});

test('指令库拖动仅改变分隔线两侧列宽，重开和横向滚动不改变总宽', () => {
  const visible = Array(7).fill(true);
  const original = catalogWidths('bin', 980, [], visible);
  for (const delta of [-60, 110]) {
    const result = resizeCatalogColumns('bin', original, 1, original[1] + delta);
    const expected = original.slice();
    expected[1] += delta;
    expected[2] -= delta;
    assert.deepEqual(result, expected);
    const saved = freezeVisibleColumns([], result);
    for (const viewport of [450, 980]) {
      const next = catalogWidths('bin', viewport, saved, visible);
      assert.deepEqual(next, result);
      assert.equal(next.reduce((sum, width) => sum + width, 0), 980);
    }
  }
});

test('指令库修复旧版拖窄后留下的空白，保留编号宽度', () => {
  const saved = [30, 68, 254, 76, 163, 241, 86];
  assert.deepEqual(catalogWidths('bin', 978, saved, Array(7).fill(true)), [30, 68, 314, 76, 163, 241, 86]);
});

test('分隔线尊重左右最小宽度、固定勾选列和表格外边界', () => {
  const widths = [36, 140, 220, 172];
  assert.deepEqual(resizeCatalogColumns('picker', widths, 0, 70), widths);
  assert.deepEqual(resizeCatalogColumns('picker', widths, 3, 130), widths);
  assert.deepEqual(resizeCatalogColumns('picker', widths, 1, 0), [36, 76, 284, 172]);
  assert.deepEqual(resizeCatalogColumns('picker', widths, 1, 500), [36, 228, 132, 172]);
  assert.deepEqual(resizeCatalogColumns('picker', [36, 140, 1398, 172], 1, 80), [36, 138, 1400, 172]);
});

test('窄窗分隔线跳过隐藏预设列，切回宽窗保留隐藏列的用户宽度', () => {
  const resized = resizeCatalogColumns('preset', [160, 0, 226, 0, 60], 0, 130);
  assert.deepEqual(resized, [130, 0, 256, 0, 60]);
  const saved = freezeVisibleColumns([160, 145, null, 102], resized);
  assert.deepEqual(catalogWidths('preset', 693, saved, Array(5).fill(true)), [130, 145, 256, 102, 60]);
});
