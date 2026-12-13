import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import type { RuntimeManager } from '../packages/vtsuite-runtime-host/src/manager.js';
import { TestingService } from '../packages/vtsuite-testing/src/service.js';

test('saving, submitting and importing share one project-level specification directory', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vt-testing-root-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const library = createServices({ catalogPath: path.join(root, 'catalog.json') });
  const model = await library.catalog.create({ name: '测试目录' }, signal);
  await library.catalog.change(signal, data => { data.models[0].rootPath = root; });
  const target = path.join(root, '测试细则');
  const runtime = {
    async acquire() { return async () => {}; },
    async call() {
      await mkdir(target, { recursive: true });
      return { status: 'OK' };
    },
  };
  const testing = new TestingService(runtime as unknown as RuntimeManager, library);
  t.after(() => testing.dispose());
  const ids = new Set();
  for (const operation of ['spec.saveDraft', 'spec.submitReview', 'import.apply']) {
    const result = await testing.forModel(model.id, operation, {}, signal) as Record<string, unknown>;
    assert.equal(result.catalogWarning, undefined);
    assert.ok(result.sourceId);
    ids.add(result.sourceId);
  }
  const { sources } = await library.catalog.load(signal);
  assert.equal(sources.length, 1);
  assert.deepEqual([...ids], [sources[0].id]);
  assert.equal(sources[0].category, '测试细则');
  assert.equal(sources[0].resourceKind, 'test_specification');
  assert.equal(await realpath(sources[0].absolutePath), await realpath(target));
});
