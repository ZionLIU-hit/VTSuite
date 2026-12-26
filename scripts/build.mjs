import { build } from 'esbuild';
import { mkdir, copyFile, readFile, writeFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

// ExcelJS uses a PassThrough to make legacy ZIP streams async iterable.
// A flattened offline install may resolve the older version used by JSZip.
const requireExcel = createRequire(import.meta.resolve('exceljs'));
if (typeof requireExcel('readable-stream').PassThrough.prototype[Symbol.asyncIterator] !== 'function') {
  throw new Error('ExcelJS needs an async iterable readable-stream. Restore the dependencies from pnpm-lock.yaml before building.');
}

if (process.argv.includes('--native')) {
  if (process.platform !== 'win32') throw new Error('Windows Runtime packaging requires Windows.');
  const qt = process.env.VTSUITE_QT_ROOT, compiler = process.env.VTSUITE_COMPILER_BIN;
  if (!qt || !compiler) throw new Error('Set VTSUITE_QT_ROOT and VTSUITE_COMPILER_BIN for a real Native Release build.');
  execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/Build-Native.ps1', '-QtRoot', qt, '-CompilerBin', compiler, '-BuildDirectory', '.local/native-release', ...(process.env.VTSUITE_NINJA ? ['-NinjaCommand', process.env.VTSUITE_NINJA] : [])], { stdio: 'inherit', windowsHide: true });
}

const nodeBanner = { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" };
const options = {
  entryPoints: ['packages/vtsuite-library/src/index.ts'],
  bundle: true, platform: 'node', format: 'esm', target: 'node22',
  external: ['@deepseek-ai/cordis', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-native-command'],
  banner: nodeBanner,
  outfile: 'packages/vtsuite-library/dist/index.js', metafile: true,
};
const library = await build(options);
const readers = await build({
  entryPoints: ['packages/vtsuite-library/src/readers/reader-worker.ts'], bundle: true,
  platform: 'node', format: 'cjs', target: 'node22', outfile: 'packages/vtsuite-library/dist/reader-worker.cjs', metafile: true,
});
// The standalone library build above remains available to its API consumers.
// DSH loads only the workbench. Bundle all domain sources in a single graph per
// process so that common resources and window state are not duplicated.
const workbench = 'packages/vtsuite-workbench';
const manifest = JSON.parse(await readFile(workbench + '/package.json', 'utf8'));
const host = await build({
  entryPoints: [workbench + '/src/index.ts'], bundle: true, platform: 'node', format: 'esm',
  target: 'node22', banner: nodeBanner, external: Object.keys(manifest.peerDependencies),
  outfile: workbench + '/dist/index.js', metafile: true,
});
const client = await build({
  entryPoints: [workbench + '/src/client-entry.ts'], bundle: true, platform: 'browser',
  define: { 'process.env.NODE_ENV': '"production"' }, minify: true, keepNames: true,
  format: 'cjs', target: 'es2022', external: manifest.dsh.client.external, loader: { '.css': 'text' },
  write: false, metafile: true,
});
const clientCode = `window.__ModuleLoader__.load({id:${JSON.stringify(manifest.name)},factory:(require)=>{var module={exports:{}};var exports=module.exports;\n${client.outputFiles[0].text}\nreturn module.exports;}});\n`;
await writeFile(workbench + '/dist/client.js', clientCode);
// The bundled Host resolves these files relative to import.meta.url.
await copyFile('packages/vtsuite-library/dist/reader-worker.cjs', workbench + '/dist/reader-worker.cjs');
const licenses = new Map();
for (const input of new Set([library, readers, host, client].flatMap(result => Object.keys(result.metafile.inputs)))) {
  if (!input.includes('node_modules/')) continue;
  let dir = path.dirname(path.resolve(input));
  while (dir !== path.dirname(dir)) {
    try {
      const manifest = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
      if (manifest.name && !licenses.has(manifest.name)) {
        const names = (await readdir(dir)).filter(n => /^(license|licence|notice|copying)(\.|$)/i.test(n));
        const texts = [];
        for (const n of names) try { texts.push(await readFile(path.join(dir, n), 'utf8')); } catch {}
        licenses.set(manifest.name, `${manifest.name}@${manifest.version} (${manifest.license || 'see upstream'})\n${texts.join('\n')}`);
      }
      break;
    } catch { dir = path.dirname(dir); }
  }
}
const notices = 'Bundled third-party dependencies\n\n' + [...licenses.values()].join('\n\n========================================\n\n');
await writeFile('packages/vtsuite-library/THIRD_PARTY_NOTICES.txt', notices);
await writeFile('packages/vtsuite-all/THIRD_PARTY_NOTICES.txt', notices);
execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'packages/vtsuite-library/tsconfig.build.json'], { stdio: 'inherit' });
// Explicit opt-in keeps regular JS and non-Windows builds independent of the native SDK.
if (process.argv.includes('--panel') || process.env.VTSUITE_WEBVIEW2_SDK) {
  if (process.platform !== 'win32') throw new Error('The VTSuite desktop panel requires Windows.');
  const sdk = process.env.VTSUITE_WEBVIEW2_SDK || '.local/webview2-sdk';
  const compiler = process.env.WINDIR + '/Microsoft.NET/Framework64/v4.0.30319/csc.exe';
  const out = path.resolve('.local/panel-native');
  await mkdir(out, { recursive: true });
  for (const name of ['WebView2Loader.dll', 'Microsoft.Web.WebView2.Core.dll',
    'Microsoft.Web.WebView2.WinForms.dll', 'LICENSE.txt', 'NOTICE.txt']) {
    const subdir = name === 'WebView2Loader.dll' ? '/runtimes/win-x64/native/' : '/lib/net45/';
    await copyFile(sdk + '/' + name, out + '/' + name).catch(async e => {
      if (e.code !== 'ENOENT') throw e;
      await copyFile(sdk + subdir + name, out + '/' + name);
    });
  }
  execFileSync(compiler, ['/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/codepage:65001',
    '/out:' + path.join(out, 'VTSuite.Panel.exe'), '/win32manifest:' + path.resolve('native/vtsuite-panel/app.manifest'),
    '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll', '/reference:System.Web.Extensions.dll',
    '/reference:' + path.join(out, 'Microsoft.Web.WebView2.Core.dll'), '/reference:' + path.join(out, 'Microsoft.Web.WebView2.WinForms.dll'),
    path.resolve('native/vtsuite-panel/VTSuite.Panel.cs')],
    { stdio: 'inherit', windowsHide: true });
  const panel = workbench + '/dist/panel';
  await mkdir(panel, { recursive: true });
  for (const name of ['VTSuite.Panel.exe', 'WebView2Loader.dll', 'Microsoft.Web.WebView2.Core.dll',
    'Microsoft.Web.WebView2.WinForms.dll', 'LICENSE.txt', 'NOTICE.txt']) {
    await copyFile('.local/panel-native/' + name, panel + '/' + name);
  }
}
console.log('Built standalone Library and unified VTSuite workbench (Host + Client).');
