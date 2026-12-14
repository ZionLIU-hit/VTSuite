import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, stat, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { zipSync } from 'fflate';

// Word/Excel protocol adapters run locally, using a private Python installation.
// The source installation is a build input; no source path is written to the package.
const [source, destination] = process.argv.slice(2);
if (!source || !destination) throw new Error('Usage: package-document-runtime.mjs <Python root> <Runtime root>');
const workspace = await realpath('.');
const requestedRuntime = path.resolve(destination);
function withinWorkspace(candidate) {
  const relative = path.relative(workspace, candidate);
  return Boolean(relative) && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}
if (!withinWorkspace(requestedRuntime)) throw new Error('Document runtime output must remain inside this worktree.');
await mkdir(requestedRuntime, { recursive: true });
const runtimeRoot = await realpath(requestedRuntime);
if (!withinWorkspace(runtimeRoot)) throw new Error('Document runtime output must remain inside this worktree.');

const sourceRoot = await realpath(source);
const python = path.join(runtimeRoot, 'python');
const run = promisify(execFile);
const isolatedPath = 'python313.zip\nDLLs\nLib/site-packages\nimport site\n';
const excluded = new Set(['site-packages', '__pycache__', 'test', 'tests', 'idlelib', 'tkinter', 'turtledemo', 'ensurepip', 'venv', 'unittest']);
async function exists(file) {
  try { await stat(file); return true; }
  catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}
async function collect(directory, entries, prefix = '') {
  for (const item of await readdir(directory, { withFileTypes: true })) {
    if (excluded.has(item.name) || item.name.endsWith('.pyc')) continue;
    const relative = prefix + item.name;
    if (item.isDirectory()) await collect(path.join(directory, item.name), entries, relative + '/');
    else entries[relative] = new Uint8Array(await readFile(path.join(directory, item.name)));
  }
}
async function verifyRuntime(directory) {
  try {
    await run(path.join(directory, 'python.exe'), ['-I', '-B', '-c',
      'import sys; assert sys.version_info[:2] == (3, 13); import docx, lxml.etree, xlrd, xlwt'],
    { timeout: 30_000, maxBuffer: 64 * 1024, windowsHide: true });
  } catch (error) {
    throw new Error('The offline Python 3.13 runtime must import docx, lxml.etree, xlrd and xlwt.', { cause: error });
  }
}
async function stageRuntime(target) {
  await mkdir(target);
  for (const file of ['python.exe', 'python3.dll', 'python313.dll', 'vcruntime140.dll', 'vcruntime140_1.dll', 'LICENSE.txt']) {
    await cp(path.join(sourceRoot, file), path.join(target, file));
  }
  await cp(path.join(sourceRoot, 'DLLs'), path.join(target, 'DLLs'), {
    recursive: true,
    filter: file => !/(?:__pycache__|\.pdb$|\.ico$|[\\/]_test[^\\/]*|[\\/]_ctypes_test\.pyd$|[\\/]_tkinter\.pyd$|[\\/](?:tcl|tk)86t\.dll$)/.test(file),
  });
  const existingArchive = path.join(sourceRoot, 'python313.zip');
  const targetArchive = path.join(target, 'python313.zip');
  if (await exists(existingArchive)) {
    await cp(existingArchive, targetArchive);
  } else {
    const entries = {};
    await collect(path.join(sourceRoot, 'Lib'), entries);
    await writeFile(targetArchive, zipSync(entries));
  }
  const siteSource = path.join(sourceRoot, 'Lib', 'site-packages');
  const siteTarget = path.join(target, 'Lib', 'site-packages');
  await mkdir(siteTarget, { recursive: true });
  for (const item of await readdir(siteSource)) {
    if (!/^(docx|lxml|xlrd|xlwt|python_docx|typing_extensions)([.-]|$)/.test(item)) continue;
    await cp(path.join(siteSource, item), path.join(siteTarget, item), {
      recursive: true,
      filter: file => !/(?:^|[\\/])(?:__pycache__|tests?)(?:[\\/]|$)|\.pyc$/.test(file),
    });
  }
  await writeFile(path.join(target, 'python313._pth'), isolatedPath);
  // Compile only the staged archive, never mutate the operator's source.
  const compiled = targetArchive + '.tmp';
  await run(path.join(target, 'python.exe'), ['-I', '-B', 'scripts/precompile-document-runtime.py', compiled],
    { timeout: 30_000, maxBuffer: 64 * 1024, windowsHide: true });
  await rename(compiled, targetArchive);
  await verifyRuntime(target);
}

const existingPath = path.join(python, 'python313._pth');
const samePrivateRuntime = await exists(python) && path.relative(sourceRoot, await realpath(python)) === '' &&
  await exists(path.join(python, 'python313.zip')) && await exists(existingPath) &&
  (await readFile(existingPath, 'utf8')).replaceAll('\r\n', '\n') === isolatedPath;
if (samePrivateRuntime) {
  // Reusing the destination in place must only validate it. It is also the source.
  await verifyRuntime(python);
} else {
  const staging = await mkdtemp(path.join(runtimeRoot, '.python-stage-'));
  const staged = path.join(staging, 'runtime');
  const previous = path.join(staging, 'previous');
  let keepPrevious = false;
  try {
    await stageRuntime(staged);
    const hasPrevious = await exists(python);
    if (hasPrevious) await rename(python, previous);
    try { await rename(staged, python); }
    catch (error) {
      try { if (hasPrevious) await rename(previous, python); }
      catch (restoreError) {
        keepPrevious = true;
        throw new AggregateError([error, restoreError], 'The previous Python runtime is available at ' + previous);
      }
      throw error;
    }
  } finally {
    if (!keepPrevious) await rm(staging, { recursive: true, force: true });
  }
}
const bridge = path.join(runtimeRoot, 'tools', 'word_bridge');
await rm(bridge, { recursive: true, force: true });
await cp('native/vtsuite-runtime/tm/tools/word_bridge', bridge, { recursive: true, filter: file => !/(?:__pycache__|\.pyc$)/.test(file) });
const testing = path.join(runtimeRoot, 'tools', 'testing');
await mkdir(testing, { recursive: true });
await cp('native/vtsuite-runtime/testing/document_renderer.py', path.join(testing, 'document_renderer.py'));
console.log('Packaged isolated Word/Excel Python runtime with protocol and testing bridges.');
