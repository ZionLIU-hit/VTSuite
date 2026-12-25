import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { InjectionRows, ReplacementTable } from '../packages/vtsuite-telecommand-ui/src/special-tables.js';

test('细则内的总表来源、检索、翻页和刷新共用一行，保留两个表格的列名及操作', () => {
  const table = {
    info:{filename:'试验参数总表.xlsx', sheet:'飞行阶段', revision:'r1', count:160, importedAt:''},
    rows:[], total:160, pending:false, query:'姿态', offset:60, error:'', setOffset(){}, search(){},
  };
  const markup = renderToStaticMarkup(createElement(InjectionRows, {
    table, items:[], restoring:false, setItems(){}, refresh(){},
  }));
  const bars = [...markup.matchAll(/<div class="vtc-pt-bar">(.*?)<\/div>/g)].map(m => m[1]);
  assert.equal(bars.length, 2);
  assert.match(bars[0], /试验参数总表.xlsx · 飞行阶段.*参数总表.*搜索参数总表.*清空搜索.*上一页.*下一页.*刷新/);
  assert.match(bars[1], /本次注入/);
  assert.match(markup, /<thead>.*参数名称.*变量符号.*类型.*分组.*<\/thead>/);
  const replacement = renderToStaticMarkup(createElement(ReplacementTable, {
    rows:[{id:1,address:'1234',length:'6',offset:'0'}], setRows(){},
  }));
  assert.match(replacement, /遥测替换 · 1 .*添加条目.*清空/);
  assert.match(replacement, /第 1 条地址.*第 1 条长度.*第 1 条包 4 偏移/);
});

test('专用生成页面按容器宽度收紧工具条，不再将包头移至第二行', async () => {
  const style = (name:string) => readFile(new URL('../packages/vtsuite-telecommand-ui/src/' + name + '.css',import.meta.url),'utf8');
  const generation = await style('generation');
  assert.match(generation,/\[data-special\] \.vtc-command-heading\s*\{[^}]*flex-wrap:\s*nowrap/);
  assert.match(generation,/\[data-special\] \.vtc-packet-inputs\s*\{[^}]*flex-wrap:\s*nowrap/);
  assert.doesNotMatch(generation,/\[data-special\] \.vtc-packet-inputs\s*\{[^}]*width:\s*100%/);
  const replacement = await style('telemetry-replacement');
  const injection = await style('parameter-injection');
  for (const [sheet, selector] of [[replacement,'.vtc-replace-tools'], [injection,'.vtc-pt-tools'], [injection,'.vtc-pt-bar']]) {
    const declaration = sheet.split(selector + ' {')[1].split('}')[0];
    assert.match(declaration, /white-space:\s*nowrap/);
    assert.doesNotMatch(declaration, /flex-wrap:\s*wrap/);
  }
  const components = await readFile(new URL('../packages/vtsuite-telecommand-ui/src/components.tsx', import.meta.url), 'utf8');
  assert.match(components, /\(!special \|\| state\.reedit\) && <div className="vtc-command-heading">/);
  assert.match(components, /headerExtra=\{specialHeaderExtra\}/);
});
