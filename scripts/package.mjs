import { execFileSync } from 'node:child_process';
import { mkdir, copyFile, cp, readdir, readFile, writeFile, mkdtemp, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { zipSync } from 'fflate';
import { panelFiles, verifyRuntimeRelease } from './verify-runtime-release.mjs';
const root = process.cwd(), output = path.resolve('artifacts');
await mkdir(output, { recursive: true });
execFileSync(process.execPath, ['scripts/build.mjs', '--native', '--panel'], { stdio: 'inherit' });
if (!process.env.npm_execpath) throw new Error('Run through pnpm pack:bundle.');
const pm = process.env.npm_execpath;
const runPm = (cwd, args) => execFileSync(pm.endsWith('.exe') ? pm : process.execPath, pm.endsWith('.exe') ? args : [pm, ...args], { cwd, stdio: 'inherit', windowsHide: true });
const manifest = JSON.parse(await readFile('packages/vtsuite-all/package.json', 'utf8')), version = manifest.version;
const userGuides = ['installation.md', 'architecture.md', 'sqlite-history.md', 'model-workspace.md', 'library-ui.md',
  'resource-kinds.md', 'agent-tools.md', 'telecommand-api.md', 'tc-api-tool-audit.md',
  'tc-agent-api-validation.md', 'telecommand-agent-tools.md'];
async function copyUserGuides(destination) {
  await mkdir(destination, { recursive: true });
  for (const guide of userGuides) await copyFile(path.join('docs', guide), path.join(destination, guide));
}
const runtime = path.resolve('packages/vtsuite-all/runtime');
const runtimeFiles = [
  'vtsuite-runtime.exe', 'Qt6Core.dll', 'Qt6Network.dll', 'Qt6Sql.dll', 'libgcc_s_seh-1.dll',
  'libstdc++-6.dll', 'libwinpthread-1.dll', 'plugins/sqldrivers/qsqlite.dll', 'qt.conf',
  'python/python.exe', 'python/python313.zip', 'tools/word_bridge/main.py',
  'tools/word_bridge/testing_excel.py', 'tools/word_bridge/telemetry_xlsx.py', 'tools/testing/document_renderer.py',
];
for (const file of runtimeFiles) {
  const entry = await stat(path.join(runtime, file));
  if (!entry.isFile() || !entry.size) throw new Error('Missing Runtime dependency: ' + file);
}
const nativeVersion = execFileSync(path.join(runtime, 'vtsuite-runtime.exe'), ['--version'], { encoding: 'utf8', env: { ...process.env, PATH: `${process.env.SystemRoot}\\System32;${process.env.SystemRoot}`, QT_PLUGIN_PATH: path.join(runtime, 'plugins') }, windowsHide: true }).trim();
if (!nativeVersion.endsWith(version)) throw new Error(`Runtime/Bundle version mismatch: ${nativeVersion} / ${version}`);
await verifyRuntimeRelease({
  runtime, build: path.resolve('.local/native-release'),
  renderer: path.resolve('native/vtsuite-runtime/testing/document_renderer.py'),
  revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  version: nativeVersion, manifest,
});
await mkdir('.local', { recursive: true });
const temp = await mkdtemp(path.resolve('.local/package-stage-'));
try {
  const stage = path.join(temp, 'bundle'); await mkdir(stage);
  // DSH provides its version-pinned SDK. No package-manager SDK download is needed on the target.
  const packed = { ...manifest, dependencies: Object.fromEntries(manifest.bundledDependencies.map(name => [name, version])) }; delete packed.peerDependencies;
  await writeFile(path.join(stage, 'package.json'), JSON.stringify(packed, null, 2));
  await writeFile(path.join(stage, 'pnpm-workspace.yaml'), 'nodeLinker: hoisted\n');
  for (const file of manifest.files) {
    if (file === 'docs') { await copyUserGuides(path.join(stage, file)); continue; }
    try { await cp(path.join(root, 'packages/vtsuite-all', file), path.join(stage, file), { recursive: true }); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  for (const name of manifest.bundledDependencies) {
    const source = path.resolve('packages', 'vtsuite-' + name.split('/')[1]), destination = path.join(stage, 'node_modules', ...name.split('/'));
    const child = JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8'));
    if (child.version !== version) throw new Error('Child version mismatch: ' + name);
    delete child.peerDependencies; delete child.devDependencies;
    await mkdir(destination, { recursive: true }); await writeFile(path.join(destination, 'package.json'), JSON.stringify(child, null, 2));
    for (const file of child.files) await cp(path.join(source, file), path.join(destination, file), { recursive: true });
    const required = [child.main, child.exports['./client'], 'dist/reader-worker.cjs'];
    required.push(...panelFiles);
    for (const file of required) {
      const entry = await stat(path.join(destination, file));
      if (!entry.isFile() || !entry.size) throw new Error('Missing workbench file: ' + file);
    }
  }
  runPm(stage, ['pack', '--pack-destination', output]);
} finally {
  if (!temp.startsWith(path.resolve('.local') + path.sep)) throw new Error('Unexpected staging directory');
  await rm(temp, { recursive: true, force: true });
}
const deliveryName = `VTSuite-${version}-testing-setup`;
const delivery = path.join(output, deliveryName); await mkdir(delivery, { recursive: true });
await copyFile(path.join(output, `vtsuite-all-${version}.tgz`), path.join(delivery, `vtsuite-all-${version}.tgz`));
await copyUserGuides(path.join(delivery, 'docs'));
await copyFile('packages/vtsuite-all/README.md', path.join(delivery, 'README.md'));
for (const name of ['Install-VTSuite.cmd', 'Start-VTSuite.cmd', 'Share-VTSuiteCatalog.cmd', 'Find-VTSuiteDsh.ps1', 'Install-VTSuite.ps1', 'Start-VTSuite.ps1', 'Share-VTSuiteCatalog.ps1', 'VTSuiteCatalogPatch.ps1', 'Uninstall-VTSuite.ps1', 'Repair-DSHGitPicker.ps1']) await copyFile('scripts/' + name, path.join(delivery, name));
await cp('patches', path.join(delivery, 'patches'), { recursive: true });
const entries = {};
async function collect(dir, relative) { for (const entry of await readdir(dir, { withFileTypes: true })) { const name = relative + '/' + entry.name; if (entry.isDirectory()) await collect(path.join(dir, entry.name), name); else entries[name] = new Uint8Array(await readFile(path.join(dir, entry.name))); } }
await collect(delivery, path.basename(delivery));
await writeFile(path.join(output, `${deliveryName}.zip`), zipSync(entries));
console.log('Delivery:', delivery);
