import { readFile, stat } from 'node:fs/promises';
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
