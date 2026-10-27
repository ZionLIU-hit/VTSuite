import { execFileSync } from 'node:child_process';
import { mkdir, copyFile, cp, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { zipSync } from 'fflate';
await mkdir('artifacts', { recursive: true });
execFileSync(process.execPath, ['scripts/build.mjs'], { stdio: 'inherit' });
const output = path.resolve('artifacts');
if (!process.env.npm_execpath) throw new Error('Run through pnpm pack:bundle.');
const pnpm = process.env.npm_execpath;
const packArgs = ['--dir', 'packages/vtsuite-all', 'pack', '--pack-destination', output];
execFileSync(pnpm.endsWith('.exe') ? pnpm : process.execPath, pnpm.endsWith('.exe') ? packArgs : [pnpm, ...packArgs], { stdio: 'inherit' });
const version = JSON.parse(await readFile('packages/vtsuite-all/package.json', 'utf8')).version;
const stage = path.join(output, 'VTSuite-Library-' + version);
await mkdir(stage, { recursive: true });
await copyFile(path.join(output, `vtsuite-all-${version}.tgz`), path.join(stage, `vtsuite-all-${version}.tgz`));
await cp('docs', path.join(stage, 'docs'), { recursive: true });
await copyFile('README.md', path.join(stage, 'README.md'));
for (const name of ['Install-VTSuite.ps1', 'Start-VTSuite.ps1']) await copyFile('scripts/' + name, path.join(stage, name));
const entries = {};
async function collect(dir, relative) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const name = relative + '/' + entry.name;
    if (entry.isDirectory()) await collect(path.join(dir, entry.name), name);
    else entries[name] = new Uint8Array(await readFile(path.join(dir, entry.name)));
  }
}
await collect(stage, path.basename(stage));
await writeFile(path.join(output, `VTSuite-Library-${version}.zip`), zipSync(entries));
console.log('Delivery:', stage);
