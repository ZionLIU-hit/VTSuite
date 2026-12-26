import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { fail } from '../types.js';

/** Serialize cooperating Hosts by model file, even before the first write.
 * Re-read and compare the relevant revision inside this callback. */
export async function withConfigurationLock<T>(file: string, action: (check: () => void) => Promise<T>): Promise<T> {
  const directory = path.dirname(file);
  await mkdir(directory, { recursive: true });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) return fail('CONFIGURATION_PATH_INVALID', '型号配置目录不能是链接或非文件夹。');
  const canonical = path.join(await realpath(directory), path.basename(file));
  let compromised: Error | undefined;
  const release = await lockfile.lock(canonical, {
    realpath: false, retries: { retries: 40, minTimeout: 10, maxTimeout: 125, factor: 1.4 },
    onCompromised: error => { compromised = error; },
  }).catch(error => {
    if (error.code === 'ELOCKED') return fail('CONFIGURATION_BUSY', '另一窗口正在保存型号配置，请稍后再试。');
    throw error;
  });
  try {
    const current = await lstat(file).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (current && !current.isFile()) return fail('CONFIGURATION_PATH_INVALID', '型号配置必须为普通文件。');
    return await action(() => {
      if (compromised) fail('VERSION_CONFLICT', '型号配置写入锁已失效，未提交更改。');
    });
  } finally { if (!compromised) await release(); }
}

export async function replaceConfiguration(file: string, value: unknown, check: () => void) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    const handle = await open(temporary, 'wx');
    try { await handle.writeFile(JSON.stringify(value, null, 2) + '\n', 'utf8'); await handle.sync(); }
    finally { await handle.close(); }
    check();
    await rename(temporary, file);
  } finally { await rm(temporary, { force: true }); }
}
