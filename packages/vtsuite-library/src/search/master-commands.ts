import path from 'node:path';
import { lstat, open, realpath } from 'node:fs/promises';
import { checkSignal, fail, type Source } from '../types.js';

export const MASTER_DIRECTORY = '主控导出';
export const MASTER_MANIFEST = '.vtc-master.json';
const batchName = /^VTC-SW-[A-F0-9]{12}$/;
const maxManifestBytes = 8 * 1024 * 1024;

type LibrarySource = Pick<Source, 'type' | 'resourceKind'>;
type MasterManifest = { origins: ReadonlyMap<string, string>; legacyIndexes: ReadonlyMap<string, string>; settingsSha256: string; catalogSha256: string };

export function isMasterManifest(source: LibrarySource, relative: string) {
  return source.type === 'directory' && source.resourceKind === 'command_library' && relative === MASTER_DIRECTORY + '/' + MASTER_MANIFEST;
}

function validKey(key: string) {
  return (key === 'command_catalog.json' || /\.bin$/i.test(key)) &&
    !/[\\:\0]/.test(key) && key.split('/').every(part => part && !/[. ]$/.test(part));
}

async function statIfPresent(file: string) {
  try { return await lstat(file); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
}

function invalid(): never {
  fail('VTC_INDEX_INVALID', '主控导出来源索引无效，请核对后再加载指令。');
}

// root must be the canonical, registered command library directory.
export async function readMasterManifest(root: string, signal: AbortSignal): Promise<MasterManifest | undefined> {
  checkSignal(signal);
  const dir = path.join(root, MASTER_DIRECTORY);
  const folder = await statIfPresent(dir);
  if (!folder) return;
  if (folder.isSymbolicLink() || path.relative(dir, await realpath(dir))) fail('OUTSIDE_REGISTERED_SCOPE', '主控导出目录不能是链接。');
  if (!folder.isDirectory()) return;
  const file = path.join(dir, MASTER_MANIFEST);
  const info = await statIfPresent(file);
  if (!info) return;
  if (info.isSymbolicLink() || path.relative(file, await realpath(file))) fail('OUTSIDE_REGISTERED_SCOPE', '主控导出来源索引不能是链接。');
  if (!info.isFile() || info.size > maxManifestBytes) invalid();
  const handle = await open(file, 'r');
  let raw: string;
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size ||
        path.relative(file, await realpath(file))) invalid();
    raw = await handle.readFile({ encoding: 'utf8', signal });
  } finally { await handle.close(); }
  checkSignal(signal);
  let parsed;
  try { parsed = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch { invalid(); }
  if (parsed?.schemaVersion !== 1 || !parsed.origins || typeof parsed.origins !== 'object' || Array.isArray(parsed.origins)) invalid();
  const origins = new Map<string, string>(), seen = new Set<string>();
  for (const [key, batch] of Object.entries(parsed.origins)) {
    checkSignal(signal);
    const folded = key.toLowerCase();
    if (!validKey(key) || seen.has(folded) || typeof batch !== 'string' || !batchName.test(batch)) invalid();
    seen.add(folded);
    origins.set(key, batch);
  }
  if (!origins.size) invalid();
  const legacyIndexes = new Map<string, string>();
  const batches = new Set(origins.values());
  for (const [id, hash] of Object.entries(parsed.legacyIndexes ?? {})) {
    if (!batches.has(id) || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) invalid();
    legacyIndexes.set(id, hash);
  }
  return { origins, legacyIndexes, settingsSha256: typeof parsed.settingsSha256 === 'string' ? parsed.settingsSha256 : '',
    catalogSha256: typeof parsed.catalogSha256 === 'string' ? parsed.catalogSha256 : '' };
}

// Share the index and old-directory checks within a single search or browse request only.
export class MasterCommandPaths {
  private manifests = new Map<string, Promise<MasterManifest | undefined>>();
  private oldPaths = new Map<string, Promise<boolean>>();

  private present(root: string, batch: string) {
    const file = path.join(root, batch);
    if (!this.oldPaths.has(file)) this.oldPaths.set(file, statIfPresent(file).then(Boolean));
    return this.oldPaths.get(file)!;
  }

  async resolve(source: LibrarySource, root: string, relative: string, signal: AbortSignal) {
    const unchanged = { physical: relative, identity: relative };
    if (source.type !== 'directory' || source.resourceKind !== 'command_library') return unchanged;
    const slash = relative.indexOf('/');
    if (slash < 1) return unchanged;
    const folder = relative.slice(0, slash), tail = relative.slice(slash + 1);
    if ((folder !== MASTER_DIRECTORY && !batchName.test(folder)) || !validKey(tail)) return unchanged;
    checkSignal(signal);
    if (folder !== MASTER_DIRECTORY && await this.present(root, folder)) return unchanged;
    if (!this.manifests.has(root)) this.manifests.set(root, readMasterManifest(root, signal));
    const batch = (await this.manifests.get(root))?.origins.get(tail);
    if (!batch || (folder !== MASTER_DIRECTORY && folder !== batch) || await this.present(root, batch)) return unchanged;
    return { physical: MASTER_DIRECTORY + '/' + tail, identity: batch + '/' + tail };
  }
}
