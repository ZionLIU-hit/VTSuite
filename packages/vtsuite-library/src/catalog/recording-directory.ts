import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, rename, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { RECORDING_SUBDIRECTORY } from '../resource-kinds.js';
import { sourceRoot } from '../search/resources.js';
import type { Source } from '../types.js';

type RecordingSource = Pick<Source, 'type' | 'category' | 'displayName' | 'absolutePath'>;

export { experimentDataSource } from '../resource-kinds.js';

export async function recordingDirectory(source: RecordingSource, signal: AbortSignal, create = false) {
  const root = await sourceRoot(source, signal);
  const destination = path.join(root, RECORDING_SUBDIRECTORY);
  if (create) {
    await mkdir(destination).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    });
  }
  return sourceRoot({ absolutePath: destination, type: 'directory' }, signal);
}

const sessionName = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}\.sqlite$/i;
const observations = '.observations-v2';

async function info(file: string) {
  try { return await lstat(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function ensurePlainFolder(folder: string, create: boolean) {
  if (create) await mkdir(folder).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  });
  const meta = await info(folder);
  if (meta && !meta.isDirectory()) throw new Error('录波目录已重定向或类型错误。');
}

async function recordingGroup(root: string, database: string, file: string) {
  const group: string[] = [];
  // Only session-specific files follow the recording. Do not move a shared
  // observations directory, its other sessions, or a live SQLite writer lock.
  for (const sub of ['', observations]) {
    for (const base of [root, database]) {
      const folder = path.join(base, sub);
      if (await info(path.join(folder, 'writer.lock'))) return;
      for (const suffix of ['.writer.lock', '-journal']) {
        if (await info(path.join(folder, file + suffix))) return;
      }
    }
    let present = false;
    for (const suffix of ['', '-wal', '-shm', '.lock-diagnostic.json']) {
      const relative = path.join(sub, file + suffix);
      if (await info(path.join(database, relative))) return;
      const meta = await info(path.join(root, relative));
      if (!meta) continue;
      if (!meta.isFile() || meta.nlink !== 1 || (suffix && !present)) return;
      present = true;
      group.push(relative);
    }
  }
  const snapshot = file.slice(0, -'.sqlite'.length) + '.protocol.json';
  const meta = await info(path.join(root, snapshot));
  if (group[0] !== file || !meta?.isFile() || meta.nlink !== 1 || await info(path.join(database, snapshot))) return;
  group.push(snapshot);
  return group;
}

async function relocateRecording(root: string, database: string, file: string) {
  for (const folder of [root, database]) await ensurePlainFolder(path.join(folder, observations), false);
  const group = await recordingGroup(root, database, file);
  if (!group) return false;
  if (group.some(item => item.startsWith(observations + path.sep)))
    await ensurePlainFolder(path.join(database, observations), true);

  // Withdraw the raw file before moving its companions. On Windows SQLite
  // readers deny this rename while the file is open. Publish the raw file last.
  const staged = path.join(database, '.' + randomUUID() + '.moving');
  const moved: [string, string][] = [];
  const move = async (from: string, to: string) => {
    if (await info(to)) throw new Error('目标文件已存在。');
    await rename(from, to);
    moved.push([from, to]);
  };
  try {
    await move(path.join(root, file), staged);
    for (const relative of group.slice(1))
      await move(path.join(root, relative), path.join(database, relative));
    await move(staged, path.join(database, file));
    return true;
  } catch {
    for (const [from, to] of moved.reverse()) {
      if (await info(from)) throw new Error('同名文件阻止回滚，已保留文件，请检查录波 ' + file);
      await rename(to, from);
    }
    return false;
  }
}

// Explicit resource organization only. Do not change files on list/query/start.
export async function organizeProjectRecordings(projectRoot: string, signal: AbortSignal,
    onMoved?: (undo: () => Promise<void>) => void) {
  const model = await sourceRoot({ absolutePath: projectRoot, type: 'directory' }, signal);
  const source = { absolutePath: path.join(model, '数据'), type: 'directory' as const, category: '试验数据', displayName: '数据' };
  const root = await sourceRoot(source, signal);
  const database = await recordingDirectory(source, signal, true);
  const result = { moved: [] as string[], skipped: [] as string[] };
  for (const file of await readdir(root)) {
    if (!sessionName.test(file)) continue;
    signal.throwIfAborted();
    const moved = await relocateRecording(root, database, file);
    if (moved) {
      onMoved?.(async () => {
        if (!await relocateRecording(database, root, file))
          throw new Error('录波已被占用或同名，无法退回原目录 ' + file);
      });
      result.moved.push(file);
    } else result.skipped.push(file);
  }
  // Non-recursive only. An active writer or a different session keeps it alive.
  if (result.moved.length) await rmdir(path.join(root, observations)).catch(() => {});
  return result;
}
