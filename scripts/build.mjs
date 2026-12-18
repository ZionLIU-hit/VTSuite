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
const uiHost = await build({ entryPoints: ['packages/vtsuite-library-ui/src/index.ts'], bundle: true, platform: 'node', format: 'esm', target: 'node22', banner: nodeBanner, external: ['@deepseek-ai/cordis', '@deepseek-ai/dsh-typert-protocol'], outfile: 'packages/vtsuite-library-ui/dist/index.js', metafile: true });
const client = await build({ entryPoints: ['packages/vtsuite-library-ui/src/client.tsx'], bundle: true, platform: 'browser', format: 'cjs', target: 'es2022', external: ['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-conversation/client', '@deepseek-ai/dsh-client-ui-primitives'], loader: { '.css': 'text' }, write: false, metafile: true });
const tmClient = await build({ entryPoints: ['packages/vtsuite-telemetry-ui/src/client.tsx'], bundle: true, platform: 'browser', format: 'cjs', target: 'es2022', external: ['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-conversation/client'], loader: { '.css': 'text' }, write: false, metafile: true });
const historyHost = await build({
  entryPoints: ['packages/vtsuite-history/src/index.ts'], bundle: true, platform: 'node', format: 'esm',
  target: 'node22', banner: nodeBanner, external: ['@deepseek-ai/cordis', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-typert-protocol'],
  outfile: 'packages/vtsuite-history/dist/index.js', metafile: true,
});
const licenses = new Map();
for (const input of new Set([library, readers, uiHost, client, tmClient, historyHost].flatMap(result => Object.keys(result.metafile.inputs)))) {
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
await mkdir('packages/vtsuite-all/plugins/library', { recursive: true });
await copyFile(options.outfile, 'packages/vtsuite-all/plugins/library/index.js');
await copyFile('packages/vtsuite-library/dist/reader-worker.cjs', 'packages/vtsuite-all/plugins/library/reader-worker.cjs');
console.log('Built standalone Library and self-contained VTSuite bundle.');
const clientCode = `window.__ModuleLoader__.load({id:'@vtsuite/library-ui',factory:(require)=>{var module={exports:{}};var exports=module.exports;\n${client.outputFiles[0].text}\nreturn module.exports;}});\n`;
await writeFile('packages/vtsuite-library-ui/dist/client.js', clientCode);
const uiDir = 'packages/vtsuite-all/plugins/library-ui';
await mkdir(uiDir, { recursive: true });
const uiManifest = JSON.parse(await readFile('packages/vtsuite-library-ui/package.json', 'utf8'));
uiManifest.main = 'index.js'; uiManifest.exports = { '.': './index.js', './client': './client.js' };
uiManifest.dsh.client.external = ['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-conversation/client', '@deepseek-ai/dsh-client-ui-primitives'];
await writeFile(uiDir + '/package.json', JSON.stringify(uiManifest, null, 2));
await copyFile('packages/vtsuite-library-ui/dist/index.js', uiDir + '/index.js');
await copyFile('packages/vtsuite-library-ui/dist/client.js', uiDir + '/client.js');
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
  for (const dir of ['packages/vtsuite-library-ui/dist/panel', uiDir + '/panel']) {
    await mkdir(dir, { recursive: true });
    for (const name of ['VTSuite.Panel.exe', 'WebView2Loader.dll', 'Microsoft.Web.WebView2.Core.dll',
      'Microsoft.Web.WebView2.WinForms.dll', 'LICENSE.txt', 'NOTICE.txt']) {
      await copyFile('.local/panel-native/' + name, dir + '/' + name);
    }
  }
}

console.log('Built VTSuite Client UI and Host Remote adapter.');

// Professional Host modules remain independent of every client UI package.
for (const folder of ['vtsuite-runtime-host', 'vtsuite-events', 'vtsuite-telecommand', 'vtsuite-telecommand-ui', 'vtsuite-telemetry', 'vtsuite-telemetry-ui', 'vtsuite-monitoring', 'vtsuite-testing', 'vtsuite-testing-ui']) {
  await build({ entryPoints: [`packages/${folder}/src/index.ts`], bundle: true, platform: 'node', format: 'esm', target: 'node22', banner: nodeBanner, external: ['@deepseek-ai/cordis', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-typert-protocol'], outfile: `packages/${folder}/dist/index.js` });
}
await build({ entryPoints: ['packages/vtsuite-events/src/client.tsx'], bundle: true, platform: 'browser', format: 'esm', target: 'es2022', external: ['react', 'react/jsx-runtime'], loader: { '.css': 'text' }, outfile: 'packages/vtsuite-events/dist/client.js' });
const tcClient = await build({ entryPoints: ['packages/vtsuite-telecommand-ui/src/client.tsx'], bundle: true, platform: 'browser', format: 'cjs', target: 'es2022', external: ['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-conversation/client', '@deepseek-ai/dsh-client-ui-primitives'], loader: { '.css': 'text' }, write: false });
await writeFile('packages/vtsuite-telecommand-ui/dist/client.js', `window.__ModuleLoader__.load({id:'@vtsuite/telecommand-ui',factory:(require)=>{var module={exports:{}};var exports=module.exports;\n${tcClient.outputFiles[0].text}\nreturn module.exports;}});\n`);
console.log('Built Runtime Host, public events, TC Host/Tools and TC Client UI.');
await writeFile('packages/vtsuite-telemetry-ui/dist/client.js', `window.__ModuleLoader__.load({id:'@vtsuite/telemetry-ui',factory:(require)=>{var module={exports:{}};var exports=module.exports;\n${tmClient.outputFiles[0].text}\nreturn module.exports;}});\n`);
console.log('Built TM Host/Tools and Telemetry Client UI.');

const monitorClient = await build({entryPoints:['packages/vtsuite-monitoring/src/client.tsx'],bundle:true,platform:'browser',format:'cjs',target:'es2022',external:['react','react/jsx-runtime'],loader:{'.css':'text'},write:false});
await writeFile('packages/vtsuite-monitoring/dist/client.js',`window.__ModuleLoader__.load({id:'@vtsuite/monitoring',factory:(require)=>{var module={exports:{}};var exports=module.exports;\n${monitorClient.outputFiles[0].text}\nreturn module.exports;}});\n`);
const historyClient = await build({
  entryPoints: ['packages/vtsuite-history/src/client.tsx'], bundle: true, platform: 'browser', format: 'cjs',
  target: 'es2022', external: ['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-conversation/client'],
  loader: { '.css': 'text' }, write: false,
});
await writeFile('packages/vtsuite-history/dist/client.js', `window.__ModuleLoader__.load({id:'@vtsuite/history',factory:(require)=>{var module={exports:{}};var exports=module.exports;\n${historyClient.outputFiles[0].text}\nreturn module.exports;}});\n`);

const testingClient = await build({
  entryPoints: ['packages/vtsuite-testing-ui/src/client.tsx'], bundle: true, platform: 'browser', format: 'cjs',
  target: 'es2022', external: ['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-conversation/client', '@deepseek-ai/dsh-client-ui-primitives'],
  loader: { '.css': 'text' }, write: false,
});
await writeFile('packages/vtsuite-testing-ui/dist/client.js', `window.__ModuleLoader__.load({id:'@vtsuite/testing-ui',factory:(require)=>{var module={exports:{}};var exports=module.exports;\n${testingClient.outputFiles[0].text}\nreturn module.exports;}});\n`);
