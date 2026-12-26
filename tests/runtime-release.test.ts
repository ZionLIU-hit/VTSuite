import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';

test('desktop delivery checks the revision, single workbench, rebuilt runtime, SQLite driver and renderer', async t => {
  const verifier = new URL('../scripts/verify-runtime-release.mjs', import.meta.url);
  const { verifyRuntimeRelease, panelFiles } = await import(verifier.href);
  assert.ok(panelFiles.includes('dist/panel/VTSuite.Panel.exe'));
  assert.ok(panelFiles.includes('dist/panel/WebView2Loader.dll'));
  const root = await mkdtemp(path.join(tmpdir(), 'vtsuite-release-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = path.join(root, 'runtime'), build = path.join(root, 'build');
  const renderer = path.join(root, 'document_renderer.py');
  const revision = 'a'.repeat(40), version = 'fixture';
  const manifest = { bundledDependencies: ['@vtsuite/workbench'] };
  const args = { runtime, build, renderer, revision, version, manifest };
  for (const dir of [runtime, build]) {
    await mkdir(path.join(dir, 'plugins/sqldrivers'), { recursive: true });
    await writeFile(path.join(dir, 'plugins/sqldrivers/qsqlite.dll'), 'driver');
    await writeFile(path.join(dir, 'vtsuite-runtime.exe'), 'synthetic');
  }
  await mkdir(path.join(runtime, 'tools/testing'), { recursive: true });
  await writeFile(renderer, 'renderer');
  await writeFile(path.join(runtime, 'tools/testing/document_renderer.py'), 'renderer');
  await writeFile(path.join(runtime, 'build-info.json'), '\uFEFF' + JSON.stringify({
    sourceRevision: revision, configuration: 'Release', runtimeVersion: version,
  }));
  await verifyRuntimeRelease(args);
  await assert.rejects(verifyRuntimeRelease({ ...args, revision: 'b'.repeat(40) }), /revision/);
  await assert.rejects(verifyRuntimeRelease({ ...args, manifest: { bundledDependencies: ['legacy'] } }), /workbench/);
  for (const file of ['vtsuite-runtime.exe', 'plugins/sqldrivers/qsqlite.dll', 'tools/testing/document_renderer.py']) {
    const target = path.join(runtime, file);
    const original = await readFile(target);
    await writeFile(target, 'stale');
    await assert.rejects(verifyRuntimeRelease(args), /differs/);
    await writeFile(target, original);
  }
});

test('repacking excludes old extra files and a failed staging step leaves the working delivery untouched', async t => {
  const { publishOfflineDelivery } = await import(new URL('../scripts/verify-runtime-release.mjs', import.meta.url).href);
  const { unzipSync } = await import('fflate');
  const root = await mkdtemp(path.join(tmpdir(), 'delivery-stage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = path.join(root, 'artifacts'), previous = path.join(output, 'release', 'extra.txt');
  await mkdir(path.dirname(previous), { recursive: true });
  await writeFile(previous, 'private fixture');
  await assert.rejects(publishOfflineDelivery(output, 'release', async () => { throw Error('interrupted'); }), /interrupted/);
  assert.equal(await readFile(previous, 'utf8'), 'private fixture');
  await publishOfflineDelivery(output, 'release', (dir: string) => writeFile(path.join(dir, 'installer.txt'), 'new'));
  const contents = unzipSync(await readFile(path.join(output, 'release.zip')));
  assert.deepEqual(Object.keys(contents), ['release/installer.txt']);
  await assert.rejects(readFile(previous), { code: 'ENOENT' });
});
