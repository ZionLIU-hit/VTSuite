import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, open, readdir, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { CatalogService } from './catalog.js';
import { organizeProjectRecordings } from './recording-directory.js';
import { isGeneratedBin, RECORDING_SUBDIRECTORY, resourceCategory, sourceResourceKind } from '../resource-kinds.js';
import { sourceRoot } from '../search/resources.js';
import { checkSignal, fail, type Source } from '../types.js';

export function standardSource(modelId: string, absolutePath: string, category: string): Source {
  const now = new Date().toISOString();
  return { id: randomUUID(), modelId, type: 'directory', absolutePath, displayName: path.basename(absolutePath),
    category, tags: [], createdAt: now, updatedAt: now,
    resourceKind: category === '测试细则' ? 'test_specification' : category === '指令' ? 'command_library' : 'unspecified' };
}

const same = (a: string, b: string) => path.relative(a, b) === '';
async function directory(parent: string, name: string, create = true) {
  const target = path.join(parent, name);
  if (create) await mkdir(target).catch(e => { if (e.code !== 'EEXIST') throw e; });
  const stat = await lstat(target).catch(e => { if (e.code !== 'ENOENT') throw e; });
  if (!stat && !create) return undefined;
  if (!stat?.isDirectory() || stat.isSymbolicLink()) fail('PATH_CONFLICT', '目录不可用或为链接，未整理 ' + target);
  return target;
}

async function legacyDraftFolder(root: string) {
  let folder: string | undefined = root;
  for (const part of ['.vtsuite', 'testing', 'drafts']) {
    folder = await directory(folder, part, false);
    if (!folder) return undefined;
  }
  return folder;
}

function commandDate(iso: string) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return '日期未知';
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(v => String(v).padStart(2, '0')).join('-');
}

async function digest(file: string) {
  if (!(await lstat(file)).isFile()) throw new Error('文件不是普通文件。');
  const hash = createHash('sha256');
  for await (const block of createReadStream(file)) hash.update(block);
  return hash.digest('hex');
}

async function draftId(file: string, modelId: string) {
  try {
    if (!(await lstat(file)).isFile()) return;
    const content = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
    if (content.model_id !== modelId || content.schema_version !== '2.0') return;
    const id: unknown = content.specification_id;
    return typeof id === 'string' && id ? id : undefined;
  } catch { return undefined; }
}

export async function organizeProject(catalog: CatalogService, modelId: string, signal: AbortSignal) {
  const skipped: string[] = [];
  const staged: { from: string; to: string; keep: boolean; hash: string }[] = [];
  const undoRecordings: Array<() => Promise<void>> = [];
  let draftLock: string | undefined;
  let recordings = 0, drafts = 0, bins = 0;
  // Never overwrite user files. Leave both copies in place until the catalog
  // commits, and keep the runtime's private cache even after a successful copy.
  async function stage(from: string, to: string, keep = false) {
    try {
      const hash = await digest(from);
      await copyFile(from, to, constants.COPYFILE_EXCL);
      if (hash !== await digest(to)) throw new Error('复制结果校验失败。');
      staged.push({ from, to, keep, hash });
      return true;
    } catch {
      skipped.push(path.basename(from));
      return false;
    }
  }
  try {
    await catalog.change(signal, async data => {
      const model = data.models.find(row => row.id === modelId) ?? fail('NOT_FOUND', '型号不存在。');
      if (!model.rootPath) fail('ROOT_REQUIRED', '请先设置型号主文件夹。');
      const root = await sourceRoot({ type: 'directory', absolutePath: model.rootPath }, signal);
      if (!same(root, model.rootPath)) fail('PATH_CONFLICT', '型号实际目录已变化，请检查主文件夹。');
      const sources = data.sources.filter(row => row.modelId === modelId);
      const at = (p: string) => sources.find(row => same(row.absolutePath, p));
      const now = new Date().toISOString();
      const dataRoot = (await directory(root, '数据'))!;
      const dbRoot = (await directory(dataRoot, RECORDING_SUBDIRECTORY))!;
      const commands = (await directory(root, '指令'))!;
      const specs = (await directory(root, '测试细则'))!;
      const legacy = await legacyDraftFolder(root);
      const old = at(path.join(root, '.vtsuite', 'testing', 'drafts'));
      function register(folder: string, category: string, reuse?: Source) {
        const entry = at(folder);
        const standard = standardSource(modelId, folder, category);
        if (entry) {
          const kind = sourceResourceKind(entry);
          if (entry.type !== 'directory' || (kind !== 'unspecified' && kind !== standard.resourceKind))
            fail('SOURCE_KIND_CONFLICT', '目录已登记为其他用途，未修改 ' + folder);
          if (entry.category !== category || kind !== standard.resourceKind)
            Object.assign(entry, { category, resourceKind: standard.resourceKind, updatedAt: now });
        } else if (reuse) {
          Object.assign(reuse, { absolutePath: folder, category, resourceKind: standard.resourceKind, updatedAt: now });
        } else data.sources.push(standard);
      }
      register(dataRoot, '试验数据');
      register(commands, '指令');
      const oldSource = old?.resourceKind === 'test_specification' && old.type === 'directory' ? old : undefined;
      const knownIds = new Set<string>();
      if (legacy) {
        const lock = path.join(legacy, '..', '.specifications.lock');
        const handle = await open(lock, 'wx').catch(() => fail('CATALOG_BUSY', '细则正在编辑或目录不可写，请稍后再整理。'));
        draftLock = lock;
        await handle.close();
        for (const name of await readdir(specs)) {
          if (!name.endsWith('.vtspec.json')) continue;
          const id = await draftId(path.join(specs, name), modelId);
          if (id) knownIds.add(id);
        }
      }
      const start = skipped.length;
      for (const name of legacy ? await readdir(legacy) : []) {
        checkSignal(signal);
        if (!name.endsWith('.vtspec.json')) continue;
        const from = path.join(legacy!, name), to = path.join(specs, name);
        const id = await draftId(from, modelId);
        if (!id || knownIds.has(id) || at(to)) { skipped.push(name); continue; }
        knownIds.add(id);
        if (!await stage(from, to)) continue;
        const entry = at(from);
        if (entry) Object.assign(entry, { absolutePath: to, category: '测试细则', updatedAt: now });
        drafts++;
      }
      const complete = skipped.length === start;
      if (complete && oldSource && at(specs)) data.sources.splice(data.sources.indexOf(oldSource), 1);
      register(specs, '测试细则', complete ? oldSource : undefined);
      for (const entry of sources) {
        checkSignal(signal);
        if (!isGeneratedBin(entry) || resourceCategory(entry) !== '指令') continue;
        const from = entry.absolutePath;
        const filename = path.basename(from);
        if (!/\.bin$/i.test(filename)) continue;
        const parent = path.dirname(from);
        const cached = path.basename(parent) === 'generated' && /^artifact_[\w-]+\.bin$/i.test(filename)
          && path.basename(path.dirname(parent)) === modelId && path.basename(path.dirname(path.dirname(parent))) === 'models';
        if (!cached && !same(parent, commands)) continue;
        const folder = (await directory(commands, '独立指令'))!;
        const date = (await directory(folder, commandDate(entry.createdAt)))!;
        const to = path.join(date, filename);
        if (at(to)) { skipped.push(filename); continue; }
        if (!await stage(from, to, cached)) continue;
        Object.assign(entry, { absolutePath: to, previousBinPath: from, category: '指令', updatedAt: now });
        bins++;
      }
      const result = await organizeProjectRecordings(root, signal, undo => undoRecordings.push(undo));
      recordings = result.moved.length;
      skipped.push(...result.skipped);
      for (const name of result.moved) {
        for (const file of [name, name.replace(/\.sqlite$/i, '.protocol.json')]) {
          const entry = at(path.join(dataRoot, file));
          if (entry) {
            const target = path.join(dbRoot, file);
            if (at(target)) fail('SOURCE_ALREADY_REGISTERED', '录波目标已有登记，已停止整理 ' + file);
            Object.assign(entry, { absolutePath: target, updatedAt: now });
          }
        }
      }
    });
  } catch (error) {
    for (const file of staged) {
      if (await digest(file.to).catch(() => '') === file.hash) await unlink(file.to).catch(() => {});
    }
    if (draftLock) await unlink(draftLock).catch(() => {});
    const outcomes = await Promise.allSettled(undoRecordings.reverse().map(undo => undo()));
    const failure = outcomes.find(outcome => outcome.status === 'rejected');
    if (failure) throw failure.reason;
    throw error;
  }
  for (const file of staged) {
    if (file.keep) continue;
    try {
      if (await digest(file.from) !== file.hash || await digest(file.to) !== file.hash) throw new Error('文件已变化。');
      await unlink(file.from);
    } catch { skipped.push(path.basename(file.from)); }
  }
  if (draftLock) await unlink(draftLock);
  const summary = '已整理录波 ' + recordings + ' 组、测试细则 ' + drafts + ' 份、独立指令 ' + bins + ' 个。';
  return { status: 'OK', recordings, drafts, bins, skipped,
    message: summary + (skipped.length ? ' 有 ' + skipped.length + ' 项未完全迁移，请检查占用、权限或同名文件。' + skipped.slice(0, 3).join('、') : '') };
}
