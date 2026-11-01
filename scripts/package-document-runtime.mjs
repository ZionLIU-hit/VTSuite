import { cp, mkdir, readdir, readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { zipSync } from 'fflate';

// Word/Excel protocol adapters run locally, using a private Python installation.
// The source installation is a build input; no source path is written to the package.
const [source, destination] = process.argv.slice(2);
if (!source || !destination) throw new Error('Usage: package-document-runtime.mjs <Python root> <Runtime root>');
const runtimeRoot = path.resolve(destination), workspace = path.resolve('.');
if (!runtimeRoot.startsWith(workspace + path.sep)) throw new Error('Document runtime output must remain inside this worktree.');
const python = path.join(runtimeRoot, 'python');
// Replacing this generated subtree prevents removed Python test modules from
// surviving an incremental package build.
await rm(python, { recursive: true, force: true });
await mkdir(python, { recursive: true });
for (const file of ['python.exe', 'python3.dll', 'python313.dll', 'vcruntime140.dll', 'vcruntime140_1.dll', 'LICENSE.txt']) {
  await cp(path.join(source, file), path.join(python, file));
}
await cp(path.join(source, 'DLLs'), path.join(python, 'DLLs'), { recursive: true, filter: file => !/(?:__pycache__|\.pdb$|\.ico$|[\\/]_test[^\\/]*|[\\/]_ctypes_test\.pyd$|[\\/]_tkinter\.pyd$|[\\/](?:tcl|tk)86t\.dll$)/.test(file) });
const entries = {};
const excluded = new Set(['site-packages', '__pycache__', 'test', 'tests', 'idlelib', 'tkinter', 'turtledemo', 'ensurepip', 'venv', 'unittest']);
async function collect(directory, prefix = '') {
  for (const item of await readdir(directory, { withFileTypes: true })) {
    if (excluded.has(item.name) || item.name.endsWith('.pyc')) continue;
    const relative = prefix + item.name;
    if (item.isDirectory()) await collect(path.join(directory, item.name), relative + '/');
    else entries[relative] = new Uint8Array(await readFile(path.join(directory, item.name)));
  }
}
await collect(path.join(source, 'Lib'));
await writeFile(path.join(python, 'python313.zip'), zipSync(entries));
const site = path.join(python, 'Lib', 'site-packages'); await mkdir(site, { recursive: true });
for (const item of await readdir(path.join(source, 'Lib', 'site-packages'))) {
  if (!/^(docx|lxml|xlrd|xlwt|python_docx|typing_extensions)([.-]|$)/.test(item)) continue;
  await cp(path.join(source, 'Lib', 'site-packages', item), path.join(site, item), { recursive: true, filter: file => !/(?:^|[\\/])(?:__pycache__|tests?)(?:[\\/]|$)|\.pyc$/.test(file) });
}
await writeFile(path.join(python, 'python313._pth'), 'python313.zip\nDLLs\nLib/site-packages\nimport site\n');
const bridge = path.join(runtimeRoot, 'tools', 'word_bridge');
await rm(bridge, { recursive: true, force: true });
await cp('native/vtsuite-runtime/tm/tools/word_bridge', bridge, { recursive: true, filter: file => !/(?:__pycache__|\.pyc$)/.test(file) });
console.log('Packaged isolated Word/Excel Python runtime and protocol bridge.');
