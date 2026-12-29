import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRequire } from 'node:module';
import { buildSync } from 'esbuild';
import { appendSampleBatches, refKey, type TelemetryController, type TmState } from '../packages/vtsuite-telemetry-ui/src/controller.js';
import { LivePlotLabels, livePlotState, livePlotCopyText } from '../packages/vtsuite-telemetry-ui/src/live-plot-labels.js';
import { formatCalloutValue } from '../packages/vtsuite-telemetry-ui/src/plot-callout.js';
import { formatReceiveTime } from '../packages/vtsuite-history/src/controller.js';
import { defaultPlotSettings, exportVtmPlotTemplate, importVtmPlotTemplate } from '../packages/vtsuite-telemetry-ui/src/plot-model.js';

const sample = { time: 50, timeNs: '1700000000123456789', batchSequence: '1', quality: {}, sourceChannels: {}, values: {}, rawValues: {} };
const target = { seriesKey: 'speed', sample };
const noop = () => {};
function render(paired?: string[], pairedIds?: string[]) {
  return renderToStaticMarkup(React.createElement(LivePlotLabels, {
    selected: target, menu: { left: 120, top: 70, target }, samples: [sample], width: 520, height: 340,
    clearSelection: noop, setMenu: noop, error: noop,
    resolve: hit => ({
      name: '着陆速度', telemetryId: 'TM001', x: 80, y: 120, color: '#0070c0',
      unit: 'm/s', timeText: formatReceiveTime(hit.sample.timeNs, 3), valueText: '0.123457',
      valueTruncated: true, fullValueText: '0.12345678', paired, pairedIds,
    }),
  }));
}

test('live selected callout uses the historical leader, heading, receive time, value and pin menu', () => {
  const html = render();
  assert.match(html, /data-sample-leader="speed"/);
  assert.match(html, /vh-callout-name[^>]+>着陆速度/);
  assert.match(html, /vh-callout-id[^>]+>TM001/);
  assert.match(html, /vh-callout-time">[^<]+\.123</);
  assert.match(html, /精确值：0.12345678/);
  assert.match(html, /vh-callout-unit">m\/s/);
  assert.match(html, /固定数据标签/);
  assert.match(html, /复制时间和值/);
  assert.equal(formatCalloutValue('18446744073709551615', 20, true).display, '18446744073709551615');
});

test('live XY and XYZ labels show independent readings without a spurious common unit', () => {
  for (const paired of [['1', '2.25'], ['1', '2.25', '3.1415926535']]) {
    const html = render(paired);
    assert.equal(html.match(/class="vh-callout-paired-row"/g)?.length, paired.length);
    assert.match(html, /<span>Y<\/span><strong title="2.25">2.25/);
    if (paired.length === 3) assert.match(html, /<span>Z<\/span><strong title="3.1415926535">3.141593/);
    assert.doesNotMatch(html, /vh-callout-unit/);
  }
});

test('custom live curve, axis and trajectory labels survive VTM template export and reopening', () => {
  const refs = ['X', 'Y', 'Z'].map(telemetryId => ({ sourceId: 'source', packetId: 'packet', telemetryId }));
  for (const type of ['time', 'step', 'xy', 'xyz'] as const) {
    const settings = defaultPlotSettings(type, refs);
    const index = type === 'xy' ? 1 : 0;
    settings.series[index]!.label = '飞行速度';
    settings.axes.x.label = '飞行时间';
    const file = exportVtmPlotTemplate('试验', [{ id: 'p', settings }], { rows: 1, columns: 1 });
    const result = importVtmPlotTemplate(file, refs).panels[0]!.settings;
    assert.equal(result.series[index]!.label, '飞行速度');
    assert.equal(result.axes.x.label, '飞行时间');
  }
});

test('live labels look up exact raw values from each batch, including zero, falling back to engineering only without raw', () => {
  const identity = { sourceId: 'source', packetId: 'packet', telemetryId: 'BZ3027' };
  const key = refKey(identity);
  const definition = { enumMapping: { 0: '未加电', 1: '已加电', 2: '待命', '9223372036854775807': '极值' } };
  const { samples } = appendSampleBatches([], [0, 1, null, undefined, 10, '9223372036854775807'].map((rawValue, i) => ({
    timestampNs: String(i + 1), samples: [{ identity, rawValue, engineeringValue: 2, quality: 'VALID' }],
  })));
  assert.deepEqual(samples.map(point => livePlotState(point, key, definition)),
    ['0（未加电）', '1（已加电）', '2（待命）', '2（待命）', undefined, '9223372036854775807（极值）']);
  assert.equal(livePlotState(samples[0]!, key, {}), undefined);
  assert.equal(samples[0]!.values[key], 2);
  assert.equal(samples[0]!.rawValues[key], '0');
});

test('live XY and XYZ labels and clipboard include each telemetry ID and its own state', () => {
  for (const length of [2, 3]) {
    const paired = ['0（未加电）', '2.25', '3（正常）'].slice(0, length);
    const pairedIds = ['BZ3027', 'BZ3037', 'BZ3047'].slice(0, length);
    const html = render(paired, pairedIds);
    const text = livePlotCopyText({ name: '飞行', timeText: '03:30', x: 1, y: 2, color: '#fc0',
      valueText: '', fullValueText: '', valueTruncated: false, paired, pairedIds });
    paired.forEach((value, index) => {
      assert.ok(html.includes('XYZ'[index] + ' · ' + pairedIds[index]));
      assert.ok(html.includes(value));
      assert.ok(text.includes('XYZ'[index] + ' ' + pairedIds[index] + ': ' + value));
    });
  }
});

function loadPlot() {
  const entry = buildSync({ entryPoints:['packages/vtsuite-telemetry-ui/src/plot.tsx'], bundle:true,
    format:'cjs', platform:'node', write:false, loader:{'.css':'text'}, external:['react','react-dom'] });
  const mod = { exports:{} };
  new Function('module','exports','require',entry.outputFiles[0].text)(mod,mod.exports,createRequire(import.meta.url));
  return (mod.exports as typeof import('../packages/vtsuite-telemetry-ui/src/plot.js')).LivePlot;
}
const LivePlot = loadPlot();

test('temporary legends show only series labels and IDs, with readings reserved for saved pages', () => {
  const refs = ['TM001', 'TM002'].map(telemetryId => ({ sourceId:'source', packetId:'packet', telemetryId }));
  const [x, y] = refs.map(refKey);
  const definitions = [{...refs[0], name:'时间'}, {...refs[1], name:'模式', enumMapping:{ 5:'点火中' }}];
  const samples = [{...sample, values:{[x]:2,[y]:12345}, rawValues:{[x]:'2',[y]:'5'}}];
  for (const type of ['time','step','xy'] as const) {
    const plotSettings = defaultPlotSettings(type, refs);
    plotSettings.series[1].label = '当前模式';
    const state = { modelId:'m', definitions, values:{[y]:{rawInteger:'18446744073709551615'}},
      plotStreams:{ p:{samples} }, plotType:type, plotReferences:refs, plotSamples:samples } as unknown as TmState;
    const legend = (saved?: boolean) => {
      const page = saved == null ? undefined : { id:'p', name:'图', revision:'1', saved, references:refs,
        layout:{kind:'plot', plotSettings} };
      const html = renderToStaticMarkup(React.createElement(LivePlot, { state, page, controller:{} as TelemetryController }));
      const entries = html.match(/<button[^>]+class="vtm-legend-entry"[^>]*>.*?<\/button>/g);
      assert.equal(entries?.length, type === 'xy' ? 1 : 2);
      if (!saved) assert.doesNotMatch(html, /在图例中显示精确原始值/);
      return entries!.join('');
    };
    for (const saved of [false, undefined]) {
      const html = legend(saved);
      assert.match(html, saved === false ? /vtm-legend-name">当前模式</ : /vtm-legend-name">模式</);
      assert.match(html, /vtm-legend-id">TM002</);
      assert.match(html, /aria-pressed="true"/);
      assert.doesNotMatch(html, /<small>|点火中|12345|18446744073709551615|—/);
    }
    assert.match(legend(true), /class="vtm-legend-name">当前模式<\/span><span class="vtm-legend-id">TM002<\/span><small class="vtm-legend-value">5（点火中）<\/small>/);
  }
});

test('temporary and saved plots omit source and packet text for identical telemetry names without merging references', () => {
  const refs = ['A','B','C'].map((key,i) => ({
    sourceId:'src-'+key, packetId:'pkt-'+key, telemetryId:i===2?'TM001':'TM00'+(i+1),
  }));
  const definitions = refs.map((ref,i)=>({...ref, name:'母线电压', unit:'V', subsystem:'电源分包'+i, variableName:'bus_'+i}));
  const protocol = {setMetadata:{sources:refs.map((r,i)=>({sourceId:r.sourceId,groupName:'遥测协议'+i}))}};
  for (const type of ['time','step','xy','xyz'] as const) {
    const [a,b,c] = refs.map(refKey);
    const samples = [{...sample, values:{[a]:12,[b]:24,[c]:36}}, {...sample, values:{[a]:0,[c]:37}}];
    const state = { modelId:'m', definitions, protocol, values:{}, plotStreams:{p:{samples}}, plotType:type, plotReferences:refs,
      plotSamples:[] } as unknown as TmState;
    const renderPlot = (saved?: boolean) => renderToStaticMarkup(React.createElement(LivePlot, {
      state, controller:{} as TelemetryController, page:saved == null ? undefined : {
        id:'p', name:'图', revision:'1', saved, references:refs, layout:{kind:'plot', plotSettings:defaultPlotSettings(type,refs)},
      },
    }));
    for (const saved of [false,undefined,true]) {
      const html = renderPlot(saved);
      const legend = html.split('aria-label="图例"')[1].split('vtm-legend-resizer')[0];
      assert.doesNotMatch(html, /遥测协议|电源分包|bus_[0-2]/);
      assert.doesNotMatch(legend,/\(V\)|三维轨迹/);
      const labels = [...legend.matchAll(/class="vtm-legend-name">([^<]+)<\/span><span class="vtm-legend-id">([^<]+)<\/span>/g)];
      assert.deepEqual(labels.map(m=>[m[1],m[2]]),(type==='xy'?refs.slice(1):refs).map(r=>['母线电压',r.telemetryId]));
      if (saved) {
        const values = [...legend.matchAll(/class="vtm-legend-value">([^<]+)<\/small>/g)].map(m=>m[1]);
        assert.deepEqual(values, type==='xy' ? ['24','37'] : ['0','24','37']);
        assert.match(legend,/title="母线电压 · TM001 · 37"/);
      } else {
        assert.doesNotMatch(legend,/<small|vtm-legend-value|data-readings/);
        assert.match(legend,/title="母线电压 · TM002"/);
      }
      if (type!=='xyz') {
        assert.equal(html.match(/data-series-reference=/g)?.length,3);
        assert.match(html,/class="vtm-plot-series-name">母线电压 · TM002</);
      }
    }
  }
});

test('a custom trajectory name keeps the three temporary axis names paired with their own IDs', () => {
  const refs = ['X','Y','Z'].map(telemetryId=>({sourceId:'s',packetId:'p',telemetryId}));
  const plotSettings = defaultPlotSettings('xyz',refs);
  plotSettings.series[0].label = '着陆轨迹';
  const state = {modelId:'m', definitions:refs.map(r=>({...r,name:r.telemetryId+' 位置'})),plotStreams:{},values:{}} as unknown as TmState;
  const page = {id:'p',name:'图',revision:'1',saved:false,references:refs,layout:{kind:'plot',plotSettings}};
  const html = renderToStaticMarkup(React.createElement(LivePlot,{state,page,controller:{} as TelemetryController}));
  const legend = html.split('aria-label="图例"')[1].split('vtm-legend-resizer')[0];
  assert.match(legend,/title="着陆轨迹"/);
  assert.deepEqual([...legend.matchAll(/vtm-legend-name">([^<]+)<\/span><span class="vtm-legend-id">([^<]+)/g)].map(m=>m.slice(1)),
    [['X 位置','X'],['Y 位置','Y'],['Z 位置','Z']]);
  assert.doesNotMatch(legend,/vtm-legend-value|data-readings/);
});
