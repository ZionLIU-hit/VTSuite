import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { zipSync } from 'fflate';
import path from 'node:path';

export const panelFiles = [
  'VTSuite.Panel.exe', 'WebView2Loader.dll', 'Microsoft.Web.WebView2.Core.dll',
  'Microsoft.Web.WebView2.WinForms.dll', 'LICENSE.txt', 'NOTICE.txt',
].map(file => 'dist/panel/' + file);

export async function verifyRuntimeRelease({ runtime, build, renderer, revision, version, manifest }) {
  if (manifest.bundledDependencies?.length !== 1 || manifest.bundledDependencies[0] !== '@vtsuite/workbench')
    throw new Error('The desktop bundle requires exactly one @vtsuite/workbench.');
  const info = JSON.parse((await readFile(path.join(runtime, 'build-info.json'), 'utf8')).replace(/^\uFEFF/, ''));
  if (!revision || info.sourceRevision !== revision || info.configuration !== 'Release' || info.runtimeVersion !== version)
    throw new Error('Runtime release does not match the checked-out revision and version.');
  for (const [packaged, source] of [
    ['vtsuite-runtime.exe', path.join(build, 'vtsuite-runtime.exe')],
    ['plugins/sqldrivers/qsqlite.dll', path.join(build, 'plugins/sqldrivers/qsqlite.dll')],
    ['tools/testing/document_renderer.py', renderer],
  ]) {
    const file = path.join(runtime, packaged);
    if (!(await stat(file)).size || !(await readFile(source)).equals(await readFile(file)))
      throw new Error('Runtime file differs from the current build: ' + packaged);
  }
}

// Assemble from a fresh staging directory; never traverse an old delivery
// which may also contain the operator's settings or unrelated local files.
export async function publishOfflineDelivery(output, name, assemble) {
  const local = path.resolve(output, '..', '.local');
  await mkdir(local, { recursive: true });
  const stage = await mkdtemp(path.join(local, 'delivery-'));
  const directory = path.join(stage, name);
  const archive = name + '.zip';
  const entries = {};
  async function collect(dir, relative) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const key = relative + '/' + entry.name;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await collect(file, key);
      else if (entry.isFile()) entries[key] = new Uint8Array(await readFile(file));
      else throw new Error('Unexpected link or special file in delivery: ' + key);
    }
  }
  const previous = [], installed = [];
  try {
    await mkdir(directory);
    await assemble(directory);
    await collect(directory, name);
    await writeFile(path.join(stage, archive), zipSync(entries));
    for (const item of [name, archive]) {
      const target = path.join(output, item), backup = path.join(stage, 'previous-' + item);
      try { await rename(target, backup); previous.push([backup, target]); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      await rename(path.join(stage, item), target);
      installed.push([target, path.join(stage, item)]);
    }
  } catch (error) {
    for (const [from, to] of [...installed.reverse(), ...previous.reverse()]) await rename(from, to);
    throw error;
  }
  if (previous.length) console.log('Previous delivery retained in', stage);
  else await rm(stage, { recursive: true, force: true });
  return path.join(output, name);
}
