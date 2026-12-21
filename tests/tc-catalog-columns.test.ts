import assert from 'node:assert/strict';
import test from 'node:test';
import { catalogWidths, freezeVisibleColumns, resizeCatalogColumns } from '../packages/vtsuite-telecommand-ui/src/catalog-head.js';

test('BIN 宽窗保留手动列，窄窗压缩到可用宽度且不覆盖手动偏好', () => {
  const visible = Array(7).fill(true);
  const saved = [500, 208, null, 2, null, null];
  const wide = catalogWidths('bin', 980, saved, visible);
  assert.equal(wide[0], 30);
  assert.equal(wide[1], 208);
  assert.equal(wide[3], 44);
  assert.equal(wide.reduce((s, w) => s + w), 980);
  assert.deepEqual(catalogWidths('bin', 250, saved, visible), [30, 78, 90, 44, 78, 84, 75]);
  assert.equal(catalogWidths('bin', 980, [null, 5000], visible).reduce((sum, n) => sum + n), 980);
  for (const space of [499, 530, 575, 614]) {
    const next = catalogWidths('bin', space, saved, visible);
    assert.equal(next.reduce((sum, n) => sum + n), space);
    assert.ok(next[6] >= 75);
  }
  assert.deepEqual(catalogWidths('bin', 980, saved, visible), wide);
});

test('预设列在窄窗隐藏再展开时恢复用户宽度', () => {
  const saved = [160, 145, null, 102];
  assert.deepEqual(catalogWidths('preset', 420, saved, [true, false, true, false, true]), [160, 0, 200, 0, 60]);
  assert.deepEqual(catalogWidths('preset', 800, saved, Array(5).fill(true)), [160, 145, 333, 102, 60]);
});

test('指令库分隔线只调整相邻列，缩窄后重新展开恢复手动宽度', () => {
  const visible = Array(7).fill(true);
  const original = catalogWidths('bin', 980, [], visible);
  for (const delta of [-50, 110]) {
    const result = resizeCatalogColumns('bin', original, 1, original[1] + delta);
    const expected = original.slice();
    expected[1] += delta;
    expected[2] -= delta;
    assert.deepEqual(result, expected);
    const saved = freezeVisibleColumns([], result);
    const next = catalogWidths('bin', 500, saved, visible);
    assert.equal(next.reduce((sum, width) => sum + width, 0), 500);
    assert.deepEqual(catalogWidths('bin', 980, saved, visible), result);
  }
});

test('指令库修复旧版拖窄后留下的空白，保留编号宽度', () => {
  const saved = [30, 88, 254, 76, 163, 241, 86];
  assert.deepEqual(catalogWidths('bin', 978, saved, Array(7).fill(true)), [30, 88, 294, 76, 163, 241, 86]);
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
