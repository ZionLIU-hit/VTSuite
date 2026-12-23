import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MappingEditor } from '../packages/vtsuite-telemetry-ui/src/protocol-settings.js';
import { useColumnSizing } from '../packages/vtsuite-telemetry-ui/src/column-sizing.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { TelemetryController, packetKeyFromPageId, packetPageId, packetPageTitles } from '../packages/vtsuite-telemetry-ui/src/controller.js';
import type { LibraryController } from '../packages/vtsuite-library-ui/src/client.js';
import { liveTableColumns, moveLiveColumn, combinedCell, defaultHiddenColumns, definitionClipboard, displayCell, displayColumns, fitColumnWidths, fitTableWidths, livePhysicalColumns, resizeNeighbor, liveRowStripe, packetRowScrollTop, liveTelemetryClipboard, pairedDisplayEnabled, resizeColumn } from '../packages/vtsuite-telemetry-ui/src/table.js';
import { createSearchMatcher, telemetrySearch } from '../packages/vtsuite-telemetry-ui/src/telemetry-search.js';

const definition = { id: 'TM001', name: '温度', sourceSymbol: 'Temperature', unit: '℃', enumMapping: { '0': '关闭', '1': '开启' } };

test('telemetry search requires every whitespace-separated term across identity fields in any order', () => {
  const row = { ...definition, subsystem: '整星包' };
  assert.ok(telemetrySearch('  整星　TEMP\t tm001  温度 ')(row));
  assert.ok(telemetrySearch('001 temp')(row));
  assert.ok(telemetrySearch(' \t　 ')(row));
  assert.equal(telemetrySearch('TM001 压力')(row), false);
  assert.equal(telemetrySearch('温度 未分类')(row), false);
});

test('resource search applies every token across node fields and keeps logical row stripes stable', () => {
  const matches = createSearchMatcher('  Sensor-A  temp-02 ');
  assert.equal(matches(['Sensor-A', 'TEMP-02']), true);
  assert.equal(matches(['Sensor-A', 'TEMP-01']), false);
  assert.equal(createSearchMatcher(' \t　 ')(['anything']), true);
  assert.deepEqual([0, 1, 2, 3].map(liveRowStripe), [
    'vtm-row-even', 'vtm-row-alt', 'vtm-row-even', 'vtm-row-alt',
  ]);
  assert.equal(liveRowStripe(101), 'vtm-row-alt');
});

test('live table shows exact raw values, engineering values, enum text, logical codes, bytes and invalid state', () => {
  const value = {
    hasData: true, quality: 'VALID', rawValue: '18446744073709551615',
    engineeringValue: 0.30000000000000004, displayValue: '开启 (1)',
    rawHex: 'FFFFFFFFFFFFFFFF', sourceRawHex: '0102030405060708', unit: '℃',
  };
  assert.equal(displayCell(definition, value, 'rawValue', 0), '18446744073709551615');
  assert.equal(displayCell(definition, value, 'engineeringValue', 0), '0.30000000000000004');
  assert.equal(displayCell(definition, value, 'displayValue', 0), '开启 (1)');
  assert.equal(displayCell(definition, value, 'rawHex', 0), 'FFFFFFFFFFFFFFFF');
  assert.equal(displayCell(definition, value, 'sourceRawHex', 0), '0102030405060708');
  assert.equal(displayCell(definition, value, 'quality', 0), '有效');

  const invalid = { hasData: true, quality: 'PARSE_ERROR', rawValue: null, engineeringValue: null, displayValue: '', rawHex: '', sourceRawHex: '0102' };
  assert.equal(displayCell(definition, invalid, 'rawValue', 0), '');
  assert.equal(displayCell(definition, invalid, 'engineeringValue', 0), '');
  assert.equal(displayCell(definition, invalid, 'quality', 0), '解析错误');
  assert.equal(displayCell(definition, { hasData: false, quality: 'NO_DATA' }, 'quality', 0), '无数据');
  assert.equal(displayCell(definition, { hasData: false, quality: 'NO_DATA', rawValue: null }, 'rawValue', 0), '');
  assert.equal(displayCell(definition, { hasData: true, quality: 'VALID', rawValue: null }, 'rawValue', 0), '');
  assert.deepEqual(defaultHiddenColumns.includes('rawHex'), true);
  assert.equal(displayColumns.find(column => column.key === 'rawHex')?.label, '逻辑原码');
  assert.equal(displayColumns.find(column => column.key === 'sourceRawHex')?.label, '物理字节');
});

test('live telemetry clipboard includes exact values, decode codes, bytes and quality', () => {
  const row = { ...definition, identity: { sourceId: 'A', packetId: 'P1', telemetryId: 'TM001' } };
  const content = liveTelemetryClipboard([row], ['["A","P1","TM001"]'], {
    '["A","P1","TM001"]': {
      hasData: true, quality: 'VALID', rawValue: '18446744073709551615',
      engineeringValue: 3, displayValue: '开启 (1)', rawHex: 'FFFFFFFFFFFFFFFF', sourceRawHex: '01020304',
    },
  });
  assert.match(content, /遥测 ID\t原始值\t工程值\t状态 \/ 对查\t逻辑原码\t物理字节\t有效性/);
  assert.match(content, /18446744073709551615\t3\t开启 \(1\)\tFFFFFFFFFFFFFFFF\t01020304\t有效/);
  assert.equal(definitionClipboard([{ ...row, sourceSymbol: 'temperature_internal', name: '中文温度' }], 'variable'), '中文温度',
    '遵循 VTM 既有变量复制语义，复制显示名称。');
});

test('description does not repeat enum mappings already written as values and labels', () => {
  const row = {
    ...definition,
    description: '模式：0=关闭；1=开启',
    enumMapping: { '0': '关闭', '1': '开启', '2': '未知' },
  };
  assert.equal(displayCell(row, undefined, 'dataDescription', 0),
    '模式：0=关闭；1=开启；对查值：2=未知');
});

test('mapping table exposes only internal dividers and fixes the outer edge of actions', () => {
  const html = renderToStaticMarkup(createElement(MappingEditor, {title:'对查', value:{0:'关闭'}, onChange() {}}));
  assert.equal(html.match(/<col /g)?.length, 3);
  assert.equal(html.match(/role="separator"/g)?.length, 2);
  assert.doesNotMatch(html,/调整 操作 列宽/);
  assert.doesNotMatch(html,/aria-sort/);
});

test('automatic live layout respects minimum widths and comparison panes', () => {
  const selected = displayColumns.filter(column => !defaultHiddenColumns.includes(column.key));
  const fitted = fitColumnWidths(selected, {}, 1200, true);
  const fittedTotal = Object.values(fitted).reduce((sum, width) => sum + width, 0);
  assert.equal(fittedTotal, Math.floor((1200 - 16) / 2));
  assert.ok(selected.every(column => fitted[column.key] >= (column.minimumWidth ?? 48)));
  const minimumGroupWidth = selected.reduce((sum, column) => sum + (column.minimumWidth ?? 48), 0);
  assert.equal(pairedDisplayEnabled(true, minimumGroupWidth * 2 + 15, selected), false);
  assert.equal(pairedDisplayEnabled(true, minimumGroupWidth * 2 + 16, selected), true);
  assert.equal(pairedDisplayEnabled(true, 1600, selected, true), false, 'comparison panes stay single-column at any width');
  const compact = fitColumnWidths(selected, {}, 700, false);
  assert.equal(Object.values(compact).reduce((sum, width) => sum + width, 0), 700);
});

test('live resizing transfers width only to the adjacent field across both panes, including the central gap', () => {
  const selected = liveTableColumns(defaultHiddenColumns).visible;
  for (const paired of [false, true]) {
    const columns = livePhysicalColumns(selected, 1501, paired);
    const before = fitTableWidths(columns, {}, 1501);
    assert.equal(before.reduce((a,b) => a+b), 1501);
    const initial = Object.fromEntries(columns.map((c,i) => [c.key,before[i]]));
    delete initial.gutter;
    initial.hidden = 78;
    for (const [i, column] of columns.entries()) {
      if (column.key === 'gutter') { assert.equal(before[i],16); continue; }
      const neighbor = resizeNeighbor(columns,i);
      if (i === columns.length - 1) { assert.equal(neighbor, undefined); continue; }
      const j = columns[i+1].key === 'gutter' ? i+2 : i+1;
      assert.equal(neighbor, columns[j]);
      for (const delta of [-3000,-8,13,4000]) {
        const saved = resizeColumn(initial,column,delta,neighbor);
        const actual = fitTableWidths(columns,saved,1501);
        const transfer = Math.max((column.minimumWidth ?? 48)-before[i],
          Math.min(delta,before[j]-(neighbor.minimumWidth ?? 48)));
        assert.deepEqual(actual,before.map((w,k) => w + (k===i ? transfer : k===j ? -transfer : 0)));
        assert.equal(saved.hidden,78);
        assert.equal(actual.reduce((a,b) => a+b),1501);
      }
    }
  }
});

test('live widths refit legacy, hidden and saved columns to the viewport without overwriting another pane', () => {
  const selected = liveTableColumns(defaultHiddenColumns).visible;
  const old = { name: 4096.25, 'right:name': 1250, id: 40, 'single:id': 106, hidden: 99 };
  for (const viewport of [655,860,1301,1920,900]) {
    for (const fields of [selected, selected.slice(0,2), selected.slice().reverse()]) {
      const columns = livePhysicalColumns(fields,viewport,pairedDisplayEnabled(true,viewport,fields));
      const widths = fitTableWidths(columns,old,viewport);
      assert.equal(widths.reduce((a,b) => a+b),viewport);
      assert.ok(columns.every((c,i) => c.key==='gutter' ? widths[i]===16 : widths[i]>=(c.minimumWidth ?? 48)));
    }
  }
  const cols = livePhysicalColumns(selected,900,false);
  assert.equal(fitTableWidths(cols, {id:75,'single:id':104},900)[1],104);
  assert.equal(fitTableWidths(cols, {id:75},900)[1],75);
  assert.equal(old.name,4096.25);
});

test('telemetry protocol editor keeps adjacent widths and the outer edge fixed after a saved resize', () => {
  const columns = [
    {key:'index',label:'序号',width:40,minimumWidth:40}, {key:'id',label:'ID',width:125},
    {key:'name',label:'名称',width:175}, {key:'unit',label:'单位',width:68},
  ];
  const state = {modelId:'m',tableDisplay:{editorColumnWidths:{index:40,id:125,name:175,unit:68,hidden:88}}};
  const controller = {getSnapshot:()=>state,display:(patch:object)=>Object.assign(state.tableDisplay,patch)} as unknown as TelemetryController;
  let sizing!: ReturnType<typeof useColumnSizing>;
  function Headers({width}:{width:number}) {
    sizing = useColumnSizing(columns,'editorColumnWidths',{controller,state},width);
    return createElement('div',null,...columns.map((_,i)=>sizing.grip(i)));
  }
  const render = (width:number) => renderToStaticMarkup(createElement(Headers,{width}));
  assert.equal(render(408).match(/role="separator"/g)?.length,3);
  assert.equal(sizing.grip(3), null);
  const event = {currentTarget:{parentElement:{parentElement:{children:[]}}},preventDefault(){},stopPropagation(){}};
  sizing.grip(1)!.props.onKeyDown({...event,key:'ArrowRight'});
  render(408);
  assert.deepEqual(sizing.widths,[40,133,167,68]);
  assert.equal(sizing.style.width,408);
  sizing.grip(1)!.props.onDoubleClick(event);
  render(408);
  assert.deepEqual(sizing.widths,[40,125,175,68]);
  assert.equal(state.tableDisplay.editorColumnWidths.hidden,88);
  render(310);
  assert.equal(sizing.style.width,310);
  assert.equal(sizing.widths[0],40);
  render(680);
  assert.equal(sizing.style.width,680);
});

test('settings tables transfer pixels only to a visible neighbour, never past the outside edge', () => {
  const column = displayColumns.find(c => c.key==='id')!;
  const unit = {key:'unit',label:'单位',width:80};
  const initial = {id:120,unit:80};
  assert.deepEqual(resizeColumn(initial,column,28,unit),{id:148,unit:52});
  assert.deepEqual(resizeColumn(initial,column,5000,unit),{id:152,unit:48});
  assert.deepEqual(resizeColumn(initial,unit,-50),initial);
});

test('clicking packets opens distinct packet tabs with source disambiguation and preserves live tab', () => {
  const keyA = JSON.stringify(['src-a', 'pkt-1', '']);
  const keyB = JSON.stringify(['src-b', 'pkt-2', '']);
  const pageA = packetPageId(keyA);
  const pageB = packetPageId(keyB);
  assert.equal(packetKeyFromPageId(pageA), keyA);
  assert.equal(packetKeyFromPageId('live'), undefined);

  const titles = packetPageTitles({
    protocol: {
      setMetadata: {
        sources: [
          {
            sourceId: 'src-a',
            groupName: '飞控通道',
            protocol: { telemetryModel: { packets: [{ id: 'pkt-1', name: '关键遥测' }, { id: 'pkt-only-a', name: '唯一分包' }] } },
          },
          {
            sourceId: 'src-b',
            groupName: '载荷通道',
            protocol: { telemetryModel: { packets: [{ id: 'pkt-2', name: '关键遥测' }] } },
          },
        ],
      },
    } as any,
    definitions: [
      { id: 'TM1', sourceId: 'src-a', packetBindings: [{ sourceId: 'src-a', packetId: 'pkt-1' }] },
      { id: 'TM2', sourceId: 'src-a', packetBindings: [{ sourceId: 'src-a', packetId: 'pkt-only-a' }] },
      { id: 'TM3', sourceId: 'src-b', packetBindings: [{ sourceId: 'src-b', packetId: 'pkt-2' }] },
    ],
  });
  assert.equal(titles.get(pageA), '飞控通道 / 关键遥测');
  assert.equal(titles.get(pageB), '载荷通道 / 关键遥测');
  assert.equal(titles.get(packetPageId(JSON.stringify(['src-a', 'pkt-only-a', '']))), '唯一分包');

  const library = { getSnapshot: () => ({ selectedId: 'model-1' }), subscribe: () => () => {} } as unknown as LibraryController;
  const controller = new TelemetryController(library, async () => ({ status: 'OK' }));
  try {
    controller.showPacket(keyA);
    assert.equal(controller.getSnapshot().page, pageA);
    assert.equal(controller.getSnapshot().packet, keyA);

    controller.showPacket(keyB);
    assert.equal(controller.getSnapshot().page, pageB);
    assert.equal(controller.getSnapshot().packet, keyB);

    controller.showPacket('');
    assert.equal(controller.getSnapshot().page, 'live');
    assert.equal(controller.getSnapshot().packet, '');
  } finally {
    controller.dispose();
  }
});

test('combined reading shows a single enum and engineering number, or only the computed value', () => {
  const v = {hasData:true, quality:'VALID', rawValue:'1', engineeringValue:3, displayValue:'开启', rawHex:'0102', sourceRawHex:'0201'};
  const read = (patch: Record<string, unknown>) => displayCell(definition, {...v,...patch}, 'reading', 0);
  assert.equal(read({}), '开启（3）');
  assert.equal(read({engineeringValue:null}), '开启（1）');
  assert.equal(read({rawValue:0, engineeringValue:0}), '关闭（0）');
  assert.equal(read({rawValue:7, engineeringValue:0, displayValue:'0'}), '0');
  assert.equal(read({rawValue:7, engineeringValue:[1,2], displayValue:'1'}), '1, 2');
  assert.equal(read({rawValue:'18446744073709551615', engineeringValue:null, displayValue:''}), '18446744073709551615');
  const formula = combinedCell({conversion:{formula:{expression:'x * 0.1'}}},
    {...v,rawValue:1234,engineeringValue:123.4,displayValue:'123.400'},'reading',0);
  assert.equal(formula.text,'123.4');
  assert.doesNotMatch(formula.title,/1234/);
  assert.match(formula.title,/更新时间/);
  assert.equal(read({quality:'INVALID'}),'无效');
  assert.equal(read({quality:'PARSE_ERROR'}),'解析错误');
  assert.equal(read({quality:'STALE'}),'过期 · 开启（3）');
  assert.equal(read({hasData:false}),'无数据');
  const code = combinedCell(definition,v,'codes',0);
  assert.equal(code.text,'0102');
  assert.equal(code.title,'逻辑原码  0102\n物理字节  0201');
  assert.equal(displayCell(definition,{...v,quality:'PARSE_ERROR',rawHex:''},'codes',0),'字节 0201');
});

test('live columns are always consolidated, including legacy partial visibility settings', () => {
  const grouped = liveTableColumns(defaultHiddenColumns);
  assert.deepEqual(grouped.visible.map(c=>c.key),['index','id','name','variable','reading']);
  assert.ok(grouped.choices.some(c=>c.key==='codes'));
  const custom = liveTableColumns(['engineeringValue','sourceRawHex']);
  assert.deepEqual(custom.visible.map(c=>c.key),['index','id','name','variable','reading','unit','formula','dataDescription','codes']);
  assert.ok(!liveTableColumns(['rawValue','engineeringValue','displayValue']).visible.some(c=>c.key==='reading'));
});

test('opening a packet leaves cross-packet search and jumps to the exact binding, including repeated visits', t => {
  const library = { getSnapshot: () => ({ selectedId: 'm' }), subscribe: () => () => {} } as unknown as LibraryController;
  const controller = new TelemetryController(library, async () => ({ status: 'OK' }));
  t.after(() => controller.dispose());
  const old = JSON.stringify(['s1', 'A', '']);
  const target = JSON.stringify(['s2', 'B', '']);
  const rowKey = JSON.stringify(['s2', 'B', 'TM1']);
  const row = { id: 'TM1', sourceId: 's1', packetId: 'A',
    identity: { sourceId: 's2', packetId: 'B', telemetryId: 'alias1' } };
  const definitions = [{ id: 'TM10', sourceId: 's2', packetId: 'B' }, { id: 'TM1', sourceId: 's2', packetId: 'B' }];
  controller.patch({ definitions, page: packetPageId(old), packet: old, query: 'TM1', comparison: { left: old, right: target } });
  controller.showPacketForRow(row);
  const first = controller.getSnapshot();
  assert.equal(first.page, packetPageId(target));
  assert.equal(first.packet, target);
  assert.equal(first.query, '');
  assert.equal(first.comparison, undefined);
  assert.deepEqual(first.selected, [rowKey]);
  assert.deepEqual(first.packetNavigation, { page: first.page, rowKey });
  controller.patch({ query: 'TM1' });
  controller.showPacket(target);
  assert.equal(controller.getSnapshot().query, '');
  assert.notEqual(controller.getSnapshot().packetNavigation, first.packetNavigation);
  assert.equal(controller.getSnapshot().packetNavigation?.rowKey, rowKey);
  controller.patch({ selected: [], query: 'TM1' });
  controller.showPacket(target);
  assert.deepEqual(controller.getSnapshot().selected, [JSON.stringify(['s2', 'B', 'TM10'])]);
  controller.patch({ query: 'TM1' });
  controller.showPacket(old);
  assert.deepEqual(controller.getSnapshot().selected, []);
});

test('virtual packet jump centers the logical row in either column, with an odd number of rows', () => {
  assert.equal(packetRowScrollTop(0, 501, 28, 560), 0);
  assert.equal(packetRowScrollTop(-1, 501, 28, 560), 0);
  assert.equal(packetRowScrollTop(501, 501, 28, 560), 0);
  assert.equal(packetRowScrollTop(817, 501, 28, 560), packetRowScrollTop(316, 501, 28, 560));
  assert.equal(packetRowScrollTop(817, 1001, 28, 560), 818.5 * 28 - 280);
});

test('live columns move in either direction, without losing hidden columns or duplicating stale keys', () => {
  const {choices} = liveTableColumns(defaultHiddenColumns);
  const order = moveLiveColumn(choices, 'reading', 'id', false)!;
  assert.deepEqual(liveTableColumns(defaultHiddenColumns, order).visible.map(c=>c.key), ['index','reading','id','name','variable']);
  const restored = liveTableColumns([], ['obsolete', ...order, 'reading']);
  assert.deepEqual(restored.visible.map(c=>c.key), order);
  assert.ok(restored.visible.some(c=>c.key==='codes'));
  assert.deepEqual(moveLiveColumn(restored.choices,'reading','variable',true),choices.map(c=>c.key));
  assert.equal(moveLiveColumn(choices,'index','index',true), undefined);
  assert.equal(moveLiveColumn(choices,'name','variable',false), undefined);
  assert.equal(moveLiveColumn(choices,'bad','variable',true), undefined);
});
