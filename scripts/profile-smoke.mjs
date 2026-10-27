// Load this diagnostic plugin only through an isolated Profile --patch overlay.
// config: { fixturesPath, reportPath, expectAvailable: true|false }
import assert from 'node:assert/strict';
import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
export const name = 'vtsuite-profile-smoke';
export const inject = ['tools'];
export async function apply(ctx, config) {
  const controller = new AbortController();
  ctx.effect(() => () => controller.abort());
  const report = { status: 'FAIL', tools: [], calls: [] };
  try {
    // The loader activates injected consumers asynchronously; wait for Library activation.
    if (config.expectAvailable) {
      const deadline = Date.now() + 10000;
      while (!ctx.tools.get('vtsuite_model_list') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    }
    const names = ['model_create','model_list','model_update','source_register','source_list','source_update','source_unregister','resource_search','resource_read','resource_locate','resource_open'].map(n => 'vtsuite_' + n);
    report.tools = names.filter(n => ctx.tools.get(n));
    assert.equal(report.tools.length, config.expectAvailable ? 11 : 0);
    if (config.expectAvailable) {
      const call = async (name, args) => {
        const result = await ctx.tools.execute({ name: 'vtsuite_' + name, arguments: args, callId: 'vtsuite-smoke-' + report.calls.length, signal: controller.signal });
        assert.equal(result.isError, false, JSON.stringify(result));
        assert.equal(result.value.status, 'OK', JSON.stringify(result));
        report.calls.push({ name, status: result.value.status });
        return result.value;
      };
      const models = await call('model_list', { query: config.modelQuery ?? 'VTSuite package smoke' });
      if (config.modelQuery) assert.ok(models.models.length, 'Expected existing validation model');
      const model = models.models[0] ?? await call('model_create', { name: 'VTSuite package smoke' });
      const source = await call('source_register', { modelId: model.modelId, path: config.fixturesPath });
      for (const ext of ['docx', 'xlsx', 'pdf', 'json']) {
        const search = await call('resource_search', { query: '.' + ext, sourceId: source.sourceId });
        assert.ok(search.results.length);
        const read = await call('resource_read', { resourceId: search.results[0].resourceId, maxChars: 1000 });
        assert.ok(read.text.length);
        await call('resource_locate', { resourceId: search.results[0].resourceId });
      }
      const sources = await call('source_list', { modelId: model.modelId });
      assert.ok(sources.sources.some(s => s.exists));
    }
    report.status = 'PASS';
  } catch (error) { report.error = error instanceof Error ? error.message : String(error); }
  await mkdir(path.dirname(config.reportPath), { recursive: true });
  await writeFile(config.reportPath, JSON.stringify(report, null, 2));
}
