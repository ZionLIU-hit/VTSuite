import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { findNearestTimeSeriesPoint, historyReferenceSample } from '../packages/vtsuite-history/src/history-plot.js';
import { findNearestPlotPoint } from '../packages/vtsuite-telemetry-ui/src/plot-model.js';
import { criterionCurves } from '../packages/vtsuite-library-ui/src/criterion-curves.js';

test('M08 service graphs have no dependency on a panel, React or DOM', async () => {
  assert.equal(typeof document, 'undefined');
  const entries = ['telecommand', 'telemetry', 'history', 'events', 'testing']
    .map(name => 'packages/vtsuite-' + name + '/src/index.ts');
  const {metafile} = await build({entryPoints: entries, outdir:'unused', bundle:true, platform:'node',
    write:false, packages:'external', metafile:true});
  const inputs = Object.keys(metafile.inputs);
  assert.ok(inputs.some(path => path.endsWith('/decode-snapshots.ts')));
  assert.ok(inputs.some(path => path.endsWith('/report-service.ts')));
  assert.deepEqual(inputs.filter(path => /-ui\/|\.tsx$/.test(path)), []);
  const imports = Object.values(metafile.inputs).flatMap(input => input.imports);
  assert.deepEqual(imports.filter(i => /^react(?:-dom)?(?:\/|$)/.test(i.path)), []);
  await Promise.all([import('../packages/vtsuite-telecommand/src/service.js'),
    import('../packages/vtsuite-testing/src/service.js')]);
});

test('M02 identical pixel hit tests at duplicate X, reversed or compressed scales and unordered tracks', () => {
  for (const nearest of [findNearestPlotPoint<{x:number,y:number,source:number}>, findNearestTimeSeriesPoint<number>] as const) {
    const p = (x:number,y:number) => ({x,y,source:x});
    const rows = [p(-4,0), p(0,5), p(0,2), p(8,0)];
    assert.equal(nearest(rows,0,2,2,2)?.point, rows[2]);
    assert.equal(nearest([],0,2,1,1), undefined);
    assert.equal(nearest([rows[3]],0,0,-2,1,{maxDistancePx:16})?.distance,16);
    assert.equal(nearest([rows[3]],0,0,2,1,{maxDistancePx:15.99}),undefined);
    assert.equal(nearest([rows[3],rows[0]],-4,0,1,1,{monotonicX:false})?.point,rows[0]);
    assert.equal(nearest([p(2e8,0)],0,0,5e-8,1,{maxDistancePx:12})?.distance,10);
  }
  const track = [{x:0},{x:10,breakBefore:true}];
  assert.equal(historyReferenceSample(track,6,true,false),undefined);
  assert.equal(historyReferenceSample([{x:0},{x:10}],9,true,true)?.x,0);
});

test('M10 reconstructed curves disclose missing observation context', () => {
  const [result] = criterionCurves([{calculation:{method:'ABS', telemetry_ids:['a']}}],
    new Map([['a',[{t:1,value:-4,gap:false}]]]));
  assert.equal(result.points[0].value,4);
  assert.equal(result.contextIncomplete,true);
});

test('M10 same calculation vectors as the native verdict engine', async () => {
  const path = new URL('../native/vtsuite-runtime/tests/calculation-vectors.json', import.meta.url);
  const cases = JSON.parse(await readFile(path,'utf8'));
  assert.equal(new Set(cases.map((c:{method:string})=>c.method)).size,7);
  for (const row of cases) {
    const ids = row.method === 'ABS' ? ['A'] : row.reverse ? ['B','A'] : row.unknownB ? ['A','C'] : ['A','B'];
    const dependencies = ids.map(telemetry_id => ({telemetry_id,
      fields:{unit:telemetry_id === 'B' ? row.unitB ?? 'V' : 'V'}}));
    const a = { t:1000, value:-3, gap:false, source:'rx', streamEpoch:'e', clockDomain:'utc', timeSegment:1 };
    const b = { ...a, t:1000 + (row.delayNs ?? 0) / 1e6, value:4, source:row.sourceB ?? a.source,
      streamEpoch:row.epochB ?? a.streamEpoch, clockDomain:row.clockB ?? a.clockDomain, timeSegment:row.segmentB ?? 1 };
    const [curve] = criterionCurves([{calculation:{method:row.method,telemetry_ids:ids},
      telemetry_definition_snapshot:{dependencies}}],new Map([['A',[a]],['B',row.missingB ? [] : [b]]]));
    assert.equal(curve.points.at(-1)?.value,row.expected,JSON.stringify(row));
    assert.equal(curve.contextIncomplete,false);
  }
});
