import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PickerCatalog, pickerFolders, pickerRows, updatePicks, type CatalogItem } from '../packages/vtsuite-telecommand-ui/src/picker-catalog.js';
import { CatalogTable } from '../packages/vtsuite-telecommand-ui/src/catalog-view.js';

const rows: CatalogItem[] = ['硬件指令/GNC', '硬件指令/其他', '硬件指令备份'].map((category, i) => ({
  key: String(i), code: 'BZ' + i, name: '启控无效', category,
  folder: 'D:/库/' + category, path: 'D:/库/' + category + '/file' + i + '.bin', search: ['alt' + i],
}));

test('picker shares directory filtering and searches code, name, category, file and aliases together', () => {
  const tree = pickerFolders(rows, true).get('d:/库')!.children;
  assert.equal(tree.get('d:/库/硬件指令')?.count, 2);
  assert.equal(tree.get('d:/库/硬件指令')?.children.size, 2);
  assert.deepEqual(pickerRows(rows, '硬件 启控', '硬件指令', false), rows.slice(0, 2));
  assert.deepEqual(pickerRows(rows, 'gnc 启控 bz0 file0 alt0', 'd:/库/硬件指令', true), [rows[0]]);
  assert.deepEqual(pickerRows(rows, 'alt1 file0', '', true), []);
});

test('picker selection preserves check order, hidden keys and re-check order', () => {
  const checked = updatePicks(['outside', '2'], ['1', '2', '3'], true);
  assert.deepEqual(checked, ['outside', '2', '1', '3']);
  assert.deepEqual(updatePicks(checked, ['3', '2'], false), ['outside', '1']);
  assert.deepEqual(updatePicks(updatePicks(checked, ['2'], false), ['2'], true), ['outside', '1', '3', '2']);
});

test('picker mode is bounded and never renders send-only controls or headers', () => {
  const items = Array.from({ length: 3600 }, (_, i) => ({ ...rows[i % 3], key: String(i) }));
  for (const bin of [false, true]) {
    const html = renderToStaticMarkup(React.createElement(PickerCatalog, {
      items, bin, selected: ['1'], onSelection() {}, onActivate() {},
    }));
    assert.match(html, /编号.*指令名称 \/ 文件.*所属分类 \/ 目录/s);
    assert.doesNotMatch(html, /发送接口|操作|双击发送|加入待发区/);
    assert.equal((html.match(/<th /g) ?? []).length, 4);
    assert.equal((html.match(/<tr aria-selected=/g) ?? []).length, 80);
    assert.match(html, /1–80 \/ 3600 条/);
  }
  const send = renderToStaticMarkup(React.createElement(CatalogTable, {
    mode: 'send', list: null, query: '', onQuery() {}, selection: null, children: null, status: '0 条',
  }));
  assert.match(send, /双击发送本行.*搜索成品指令.*编号.*指令名称 \/ 文件.*内容.*发送接口.*封装.*操作/s);
  assert.equal((send.match(/<th /g) ?? []).length, 7);
});
