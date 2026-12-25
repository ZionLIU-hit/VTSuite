import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Context } from '@deepseek-ai/cordis';
import { ToolRuntime } from '@deepseek-ai/dsh-tools';
import * as libraryPlugin from '../packages/vtsuite-library/src/index.js';
import { resolveSharedCatalogPath } from '../packages/vtsuite-library/src/catalog/catalog.js';

async function withTempDirs(fn: (localAppData: string, dshHome: string) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), 'vtsuite-shared-catalog-'));
  const localAppData = path.join(root, 'LocalAppData');
  const dshHome = path.join(root, 'DshHome');
  try {
    await fn(localAppData, dshHome);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function writeCatalog(filePath: string) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify({ schemaVersion: 1, models: [], sources: [] }), 'utf8');
}

async function writeDesktopPatch(dshHome: string, body: string) {
  const patchPath = path.join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml');
  await mkdir(path.dirname(patchPath), { recursive: true });
  await writeFile(patchPath, body, 'utf8');
}

test('resolveSharedCatalogPath prefers canonical library/catalog.json when it exists', async () => {
  await withTempDirs(async (localAppData, dshHome) => {
    const canonical = path.join(localAppData, 'VTSuite', 'library', 'catalog.json');
    const desktopFile = path.join(localAppData, 'VTSuite', 'profiles', 'vtsuite-library-ui-dev', 'catalog.json');
    await writeCatalog(canonical);
    await writeCatalog(desktopFile);
    await writeDesktopPatch(
      dshHome,
      `- id: vtsuite-library\n  config:\n    catalogPath: !!js "process.env.LOCALAPPDATA +\n      '/VTSuite/profiles/vtsuite-library-ui-dev/catalog.json'"\n`,
    );
    assert.equal(resolveSharedCatalogPath({ localAppData, dshHome }), path.normalize(canonical));
  });
});

test('resolveSharedCatalogPath follows desktop multiline !!js catalogPath when canonical is missing', async () => {
  await withTempDirs(async (localAppData, dshHome) => {
    const desktopFile = path.join(localAppData, 'VTSuite', 'profiles', 'vtsuite-library-ui-dev', 'catalog.json');
    await writeCatalog(desktopFile);
    await writeDesktopPatch(
      dshHome,
      `- id: ui-settings\n  disabled: false\n- id: vtsuite-library\n  config:\n    catalogPath: !!js "process.env.LOCALAPPDATA +\n      '/VTSuite/profiles/vtsuite-library-ui-dev/catalog.json'"\n- id: web-ui-liangshen\n  disabled: true\n`,
    );
    assert.equal(resolveSharedCatalogPath({ localAppData, dshHome }), path.normalize(desktopFile));
  });
});

test('resolveSharedCatalogPath follows desktop JSON-quoted catalogPath when canonical is missing', async () => {
  await withTempDirs(async (localAppData, dshHome) => {
    const desktopFile = path.join(localAppData, 'SharedVTSuite', 'catalog.json');
    await writeCatalog(desktopFile);
    await writeDesktopPatch(
      dshHome,
      `- id: vtsuite-library\n  config:\n    catalogPath: ${JSON.stringify(desktopFile)}\n`,
    );
    assert.equal(resolveSharedCatalogPath({ localAppData, dshHome }), path.normalize(desktopFile));
  });
});

test('resolveSharedCatalogPath falls back to most recently modified profile catalog', async () => {
  await withTempDirs(async (localAppData, dshHome) => {
    const older = path.join(localAppData, 'VTSuite', 'profiles', 'older-profile', 'catalog.json');
    const newer = path.join(localAppData, 'VTSuite', 'profiles', 'newer-profile', 'catalog.json');
    await writeCatalog(older);
    await writeCatalog(newer);
    await utimes(older, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
    await utimes(newer, new Date('2026-12-01T00:00:00Z'), new Date('2026-12-01T00:00:00Z'));
    assert.equal(resolveSharedCatalogPath({ localAppData, dshHome }), path.normalize(newer));
  });
});

test('resolveSharedCatalogPath falls back to canonical path when nothing exists', async () => {
  await withTempDirs(async (localAppData, dshHome) => {
    const canonical = path.join(localAppData, 'VTSuite', 'library', 'catalog.json');
    assert.equal(resolveSharedCatalogPath({ localAppData, dshHome }), path.normalize(canonical));
  });
});

test('library plugin apply preserves explicit config.catalogPath', async t => {
  await withTempDirs(async (localAppData) => {
    const explicit = path.join(localAppData, 'explicit', 'catalog.json');
    const ctx = new Context();
    ctx.provide('systemPrompt');
    ctx.set('systemPrompt', { tools: () => () => {} } as never);
    new ToolRuntime(ctx);
    const fork = ctx.plugin(libraryPlugin, { catalogPath: explicit });
    await fork.await();
    t.after(() => ctx.fiber.dispose());
    const services = ctx.get('vtsuiteLibrary') as ReturnType<typeof libraryPlugin.createServices>;
    assert.equal(services.catalog.filename, explicit);
  });
});

test('desktop and web hosts see the same model, source IDs and revision after either host writes', async () => {
  await withTempDirs(async (localAppData, dshHome) => {
    const file = path.join(localAppData, 'VTSuite', 'profiles', 'shared', 'catalog.json');
    await writeCatalog(file);
    await writeDesktopPatch(dshHome,
      `- id: vtsuite-library\n  config:\n    catalogPath: !!js "process.env.LOCALAPPDATA +\n      '/VTSuite/profiles/shared/catalog.json'"\n`);
    const desktop = new libraryPlugin.CatalogService(resolveSharedCatalogPath({localAppData, dshHome}));
    const web = new libraryPlugin.CatalogService(file.split(path.sep).join('/'));
    const {signal} = new AbortController();
    const model = await desktop.create({name:'共用型号'}, signal);
    assert.equal((await web.load(signal)).models[0].id, model.id);
    const before = await desktop.revision(signal);
    const folder = path.join(localAppData, '共享资料');
    await mkdir(folder);
    const item = await web.register({modelId:model.id, path:folder}, signal);
    assert.equal((await desktop.load(signal)).sources[0].id, item.id);
    assert.notEqual(await desktop.revision(signal), before);
    assert.equal(await desktop.revision(signal), await web.revision(signal));
  });
});
