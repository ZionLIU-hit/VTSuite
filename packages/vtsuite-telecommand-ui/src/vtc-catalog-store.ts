import path from 'node:path';
import { bDisplayIdentity, bNumber, readBWorkbook, writeBWorkbook } from './b-workbook.js';
import { createHash } from 'node:crypto';
import { open, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile, lstat, unlink } from 'node:fs/promises';
import { resourceId, sourceRoot } from '../../vtsuite-library/src/search/resources.js';
import { MASTER_DIRECTORY, MASTER_MANIFEST, readMasterManifest } from '../../vtsuite-library/src/search/master-commands.js';
import type { NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';

const workbookCatalog = Buffer.from('{"commands":[]}');
const workbookVersion = '.b-workbook-version';
const batchPattern = /^VTC-(?:SW-)?[0-9A-F]{12}$/;
const catalogName = 'command_catalog.json', settingsName = 'bin-settings.json';
const invalid = (message: string): never => { throw new RuntimeFailure('INVALID_VTC_CATALOG', message); };
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';
type Json = Record<string, any>;
function parse(bytes: Buffer, name: string): Json {
  try { return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); }
  catch { return invalid(name + ' 不是有效的 UTF-8 JSON。'); }
}
async function regular(file: string, signal: AbortSignal, max = 32 * 1024 * 1024) {
  signal.throwIfAborted();
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size > max) invalid('文件类型或大小异常 ' + path.basename(file));
  return readFile(file, { signal });
}
async function directory(dir: string, signal: AbortSignal) {
  return sourceRoot({ type: 'directory', absolutePath: dir }, signal);
}
async function destination(scope: NativeModelScope, signal: AbortSignal) {
  const source = scope.sources.find(s => s.modelId === scope.modelId && s.resourceKind === 'command_library'
    && s.type === 'directory' && scope.rootPath && !path.relative(path.join(scope.rootPath, '指令'), s.absolutePath));
  if (!source) throw new RuntimeFailure('RESOURCE_NOT_REGISTERED', '请在型号库登记当前型号的「指令」目录。');
  return { root: await sourceRoot(source, signal), source };
}
function commands(data: Buffer) {
  const all = parse(data, catalogName)?.commands;
  if (!Array.isArray(all) || all.length > 10000) invalid('VTC 协议缺少 commands 数组或超过 10000 项。');
  const seen = new Set<string>();
  for (const row of all) {
    if (!row || typeof row.command_id !== 'string' || !row.command_id.trim() || seen.has(row.command_id) ||
        typeof row.name !== 'string' || !row.name.trim() || !Array.isArray(row.parameters ?? []))
      invalid('协议编号、名称或参数列表无效，或编号重复。');
    seen.add(row.command_id);
  }
  return all as Json[];
}
function indexRows(data: Buffer) {
  const obj = parse(data, settingsName);
  if (obj?.schema_version !== '1.0' || !obj.bins || typeof obj.bins !== 'object' || Array.isArray(obj.bins))
    invalid('bin-settings.json 版本或索引格式无效。');
  const rows = Object.entries(obj.bins as Record<string, Json>);
  if (rows.length > 50000) invalid('一次最多导入 50000 条 BIN。');
  const paths = new Set<string>(), ids = new Set<string>();
  for (const [key, item] of rows) {
    const binding = item?.main_control_binding;
    if (!/\.bin$/i.test(key) || paths.has(key.toLowerCase()) || key.split('/').some(part =>
      !part || /[\\:*?"<>|\x00-\x1f]|[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) invalid('无效或重复的 BIN 路径 ' + key);
    const control = binding?.sunwise_control;
    if (!/^[A-Za-z0-9_-]{1,160}$/.test(item?.resource_id || '') ||
      typeof binding?.name !== 'string' || !binding.name.trim() || binding.name.trim().length > 160 ||
      !['VXWORK','VXWORKBB','VXWORKB','VXWORKC'].includes(control?.node) ||
      !['function_id','interface_id','unit_id'].every(k => Number.isSafeInteger(control?.[k]) && control[k] >= 0))
      invalid('主控 BIN 标识或绑定无效 ' + key);
    if (typeof item?.resource_id !== 'string' || !item.resource_id.trim() || ids.has(item.resource_id)
      || !/^[a-f0-9]{64}$/i.test(binding?.sha256 ?? '') || !binding?.sunwise_control?.node || !binding?.name
      || (item.target_type !== undefined && !['standard','dynamics'].includes(item.target_type))
      || item.binary_payload_semantics !== 'command_payload')
      invalid('主控 BIN 绑定缺失、重复或不受支持 ' + key);
    paths.add(key.toLowerCase()); ids.add(item.resource_id);
  }
  return rows;
}
function batchId(catalog?: Buffer, settings?: Buffer) {
  const hash = createHash('sha256');
  if (catalog) hash.update(catalog);
  if (settings) hash.update(settings);
  return (settings ? 'VTC-SW-' : 'VTC-') + hash.digest('hex').slice(0, 12).toUpperCase();
}
type ImportSource = 'file' | 'commands';
async function inspect(file: string, signal: AbortSignal, source: ImportSource | 'managed' = 'file') {
  if (source === 'file' && path.extname(file).toLowerCase() === '.xlsx') {
    const {settings,payloads}=await readBWorkbook(await regular(file,signal),signal);
    const catalog=workbookCatalog;
    return {id:batchId(catalog,settings),definitions:[] as Json[],catalog,rows:indexRows(settings),bins:'',settings,payloads};
  }
  // Only a managed batch can contain both a protocol and a BIN index.
  // A file selection never inspects siblings, and a directory selection never reads a catalog.
  const managed = source === 'managed';
  const bins = source === 'commands' ? await directory(file, signal) : path.dirname(file);
  const master = managed && path.basename(bins) === MASTER_DIRECTORY;
  const managedBins = master || managed && path.basename(bins).startsWith('VTC-SW-');
  const catalog = source === 'commands' ? undefined : await regular(file, signal).catch(e => {
    if (managedBins && missing(e)) return undefined;
    throw e;
  });
  const definitions = catalog ? commands(catalog) : [];
  const settings = source === 'commands' || managedBins
    ? await regular(path.join(bins, settingsName), signal).catch(e => {
        if (missing(e)) invalid('所选目录缺少 bin-settings.json。普通 BIN 请使用「导入 BIN」。');
        throw e;
      })
    : undefined;
  const rows = settings ? indexRows(settings) : [];
  if (!rows.length && !definitions.length) invalid(settings ? '指令库索引中没有 BIN。' : '文件中没有遥控协议。');
  const digest = batchId(catalog, settings);
  const id = managed ? path.basename(bins) : digest;
  // The installed master has a fixed physical path. Validate its two immutable
  // indices and retain each original batch ID for worksets and scene snapshots.
  if (master) {
    const manifest = await readMasterManifest(path.dirname(bins), signal);
    if (!manifest || !catalog || !settings || !rows.length || !definitions.length ||
        manifest.settingsSha256 !== workbookHash(settings) || manifest.catalogSha256 !== workbookHash(catalog) ||
        manifest.origins.size !== rows.length + 1 || !manifest.origins.has(catalogName) ||
        rows.some(([file]) => !manifest.origins.has(file)))
      return invalid('主控导出的协议或指令索引与安装清单不一致，请核对型号资料。');
    return { id, definitions, catalog, rows, bins, settings, origins: manifest.origins, payloads: undefined, workbook: false };
  }
  // Only standalone workbooks can acquire a new content hash at a stable path.
  const workbook = managed && catalog?.equals(workbookCatalog) && settings && rows.length &&
    rows.every(([key, item]) => {
      const serial = bNumber(item.resource_id);
      return serial && key === 'B令/' + serial + '.bin';
    }) &&
    parse(settings, settingsName).b_commands === true;
  const version = workbook ? await optionalVersion(bins, signal) : undefined;
  if (version ? version !== workbookHash(settings!) : id !== digest)
    invalid('本地目录的协议或索引已改变，请重新导入。');
  return { id, definitions, catalog, rows, bins, settings, payloads:undefined, workbook: !!workbook, version };
}
type Bundle = Awaited<ReturnType<typeof inspect>>;
type EditPage = (folderId: string, offset: number) => Promise<Json>;
type BEdit = { name: string; node: string; content: Buffer };

// A workbook is a snapshot of one imported batch plus its local edits. Never
// pair commands by name, number or bytes: two rows can share all but their path.
async function workbookChanges(folderId: string, rows: Bundle['rows'], signal: AbortSignal, editPage?: EditPage) {
  const edits = new Map<string, BEdit>();
  if (!editPage) return edits;
  const originals = new Map(rows.filter(([, item]) => bNumber(item.resource_id)));
  let revision: string | undefined, offset = 0, total = 0;
  for (;;) {
    signal.throwIfAborted();
    const page = await editPage(folderId, offset);
    if (page.status !== 'OK' || !Array.isArray(page.items) || typeof page.revision !== 'string')
      invalid('无法读取指令库修改，请刷新后重新导出。');
    if (revision !== undefined && page.revision !== revision)
      invalid('导出期间指令库已变化，请重新导出。');
    revision = page.revision;
    for (const edit of page.items) {
      const key = edit?.relativePath;
      const binding = originals.get(key)?.main_control_binding;
      if (!binding || edits.has(key) || typeof edit.originalHash !== 'string' ||
          binding.sha256.toLowerCase() !== edit.originalHash.toLowerCase())
        invalid('B 令修改与当前批次的原文件不匹配，请刷新后重新导出。');
      const hex = typeof edit.hex === 'string' ? edit.hex.replace(/\s/g, '') : '';
      if (typeof edit.name !== 'string' || !edit.name.trim() || edit.name.length > 160 ||
          !['VXWORK','VXWORKBB','VXWORKB','VXWORKC'].includes(edit.node) ||
          hex.length > 32766 || !/^(?:[a-f\d]{2})+$/i.test(hex))
        invalid('B 令名称、发送方向或码字无效 ' + key);
      total += hex.length / 2 + 3;
      if (total > 32 * 1024 * 1024) invalid('B 令总大小超过 32 MiB。');
      edits.set(key, { name: edit.name.trim(), node: edit.node, content: Buffer.from(hex, 'hex') });
    }
    if (page.nextOffset === null) return edits;
    if (!page.items.length || page.nextOffset !== offset + page.items.length || page.nextOffset >= originals.size)
      invalid('B 令修改分页位置无效，请重新导出。');
    offset = page.nextOffset;
  }
}

function describe(b: Bundle) {
  const bCount=b.rows.filter(([,v])=>bNumber(v.resource_id)).length;
  return { id: b.id,bCount,bWorkbook:!!b.catalog && !!bCount && bCount===b.rows.length && !b.definitions.length, count: b.definitions.length, bins: b.rows.length,
    special: b.definitions.some(r => r.packet_format === 'sunwise_control' || r.metadata?.sunwise_control),
    fields: b.definitions.reduce((n, r) => n + (r.parameters?.length ?? 0), 0) };
}
async function verifyBins(bundle: Bundle, signal: AbortSignal, stage?: string) {
  const parents = new Map<string, Promise<void>>();
  let cursor = 0, total = 0;
  async function run() {
    for (;;) {
      const i = cursor++;
      if (i >= bundle.rows.length) return;
      signal.throwIfAborted();
      const [key, binding] = bundle.rows[i], parent = path.dirname(key);
      if (!parents.has(parent)) parents.set(parent, (async () => {
        let start = bundle.bins;
        if (!bundle.payloads && parent !== '.') for (const part of parent.split('/')) {
          start = path.join(start, part);
          await directory(start, signal);
        }
        if (stage && parent !== '.') await mkdir(path.join(stage, parent), { recursive: true });
      })());
      await parents.get(parent);
      const bytes = bundle.payloads?.get(key) ?? await regular(path.join(bundle.bins, key), signal, 16 * 1024 * 1024);
      total += bytes.length;
      if (total > 256 * 1024 * 1024) invalid('本批 BIN 超过 256 MiB。');
      if (createHash('sha256').update(bytes).digest('hex') !== binding.main_control_binding.sha256.toLowerCase())
        invalid('BIN 校验不一致 ' + key);
      if (stage) await writeFile(path.join(stage, key), bytes, { flag: 'wx', signal });
    }
  }
  const done = await Promise.allSettled(Array.from({ length: 8 }, run));
  for (const result of done) if (result.status === 'rejected') throw result.reason;
}

export async function installCatalog(scope: NativeModelScope, file: string, signal: AbortSignal, expected?: string, source: ImportSource = 'file') {
  const { root } = await destination(scope, signal);
  const b = await inspect(file, signal, source);
  if (expected && b.id !== expected) invalid('预览后 VTC 资料已变化，请重新选择。');
  // Reuse the verified local installation even when an identical export was
  // selected elsewhere. An old subset must never silently open the whole set.
  if (source === 'commands' && b.settings) {
    const master = await readMasterManifest(root, signal);
    if (master) {
      const digest = workbookHash(b.settings);
      const home = path.join(root, MASTER_DIRECTORY);
      if (digest === master.settingsSha256 || !path.relative(home, b.bins)) {
        const installed = await inspect(path.join(home, catalogName), signal, 'managed');
        if (!installed.settings?.equals(b.settings)) invalid('预览后 VTC 资料已变化，请重新选择。');
        await verifyBins(installed, signal);
        return { ...describe(b), id: MASTER_DIRECTORY, existing: true };
      }
      if ([...master.legacyIndexes.values()].includes(digest))
        return invalid('该批次已合并到「主控导出」，请从已导入的指令库加载。');
    }
  }
  const target = path.join(root, b.id);
  const exists = await lstat(target).then(() => true, e => { if (missing(e)) return false; throw e; });
  if (exists) {
    await directory(target, signal);
    await verifyBins(await inspect(path.join(target, catalogName), signal, 'managed'), signal);
  } else {
    // Stage outside the registered BIN tree so a scan cannot open a partial batch.
    const model = path.dirname(root);
    const stage = await mkdtemp(path.join(model, '.vtc-stage-'));
    try {
      if (b.catalog) await writeFile(path.join(stage, catalogName), b.catalog, { flag: 'wx', signal });
      if (b.settings) await writeFile(path.join(stage, settingsName), b.settings, { flag: 'wx', signal });
      await verifyBins(b, signal, stage);
      signal.throwIfAborted();
      if (await directory(root, signal) !== root) invalid('指令目录已更改。');
      await rename(stage, target);
    } finally { await rm(stage, { force: true, recursive: true }); }
  }
  return { ...describe(b), existing: exists };
}

function workbookHash(settings: Buffer) {
  return createHash('sha256').update(settings).digest('hex');
}

async function optionalVersion(home: string, signal: AbortSignal) {
  const data = await regular(path.join(home, workbookVersion), signal, 64).catch(e => {
    if (!missing(e)) throw e;
  });
  if (data && !/^[a-f0-9]{64}$/.test(data.toString())) invalid('B 令版本记录无效。');
  return data?.toString();
}

const directIndex = '.vtc-b-workbook.json';
const directId = /^B-XLSX-[A-F0-9]{24}$/;
const pointer = (root: string, id: string) => path.join(root, '.' + id + '.json');
const present = (file: string) => lstat(file).then(() => true, e => { if (missing(e)) return false; throw e; });
function locationId(relative: string) {
  return 'B-XLSX-' + createHash('sha256').update(relative).digest('hex').slice(0, 24).toUpperCase();
}

// Never accept a batch ID as a path. Verify each directory component including
// intermediate junctions again at confirmation, even when a native picker was used.
async function workbookLocation(root: string, selected: string, signal: AbortSignal) {
  if (typeof selected !== 'string' || !path.isAbsolute(selected) || selected.split(/[\\/]/).includes('..'))
    return invalid('请选择当前型号「指令」目录或其已有子目录。');
  const relative = path.relative(root, selected).replaceAll('\\', '/');
  if (path.isAbsolute(relative) || relative.includes(':')) return invalid('目标超出当前型号「指令」目录。');
  let home = root;
  for (const part of relative ? relative.split('/') : []) {
    if (!part || part === '.' || part === '..' || /[. ]$|[\\:*?"<>|\x00-\x1f]/.test(part))
      return invalid('目标超出当前型号「指令」目录。');
    const next = path.join(home, part);
    home = await directory(next, signal);
    if (path.relative(next, home)) return invalid('目标目录包含重定向。');
  }
  const rel = path.relative(root, home).replaceAll('\\', '/');
  if (rel.split('/')[0] === MASTER_DIRECTORY && await present(path.join(root, MASTER_DIRECTORY, MASTER_MANIFEST)))
    return invalid('不能写入受管的主控导出目录，请选择普通指令目录或原 B 令目录。');
  return { home, relative: rel, id: locationId(rel) };
}

async function directBundle(root: string, id: string, signal: AbortSignal): Promise<Bundle> {
  const entry = parse(await regular(pointer(root, id), signal, 65536), 'B 令位置记录');
  if (typeof entry.relative !== 'string' || locationId(entry.relative) !== id) return invalid('B 令位置记录无效。');
  const { home, id: actual } = await workbookLocation(root, path.join(root, entry.relative), signal);
  if (actual !== id) return invalid('B 令位置已改变。');
  const settings = await regular(path.join(home, directIndex), signal);
  const rows = indexRows(settings);
  if (workbookHash(settings) !== entry.hash || !rows.length || parse(settings, directIndex).b_commands !== true ||
      rows.some(([key, item]) => !/^\d{4,12}\.bin$/.test(key) || key !== bNumber(item.resource_id) + '.bin'))
    return invalid('所选目录的 B 令索引已改变，请核对原文件。');
  return { id, bins: home, settings, rows, catalog: workbookCatalog, definitions: [], workbook: true, payloads: undefined, version: entry.hash };
}

type WorkbookTarget = { id: string; hash: string; relative?: string };
async function prepareWorkbook(root: string, selected: string, incoming: Bundle, signal: AbortSignal): Promise<WorkbookTarget> {
  const {home, relative, id} = await workbookLocation(root, selected, signal);
  const legacy = /^(VTC-SW-[A-F0-9]{12})\/B令$/.exec(relative);
  if (legacy) {
    const prior = await inspect(path.join(root, legacy[1], catalogName), signal, 'managed');
    if (!prior.workbook || !prior.settings) return invalid('该目录不属于单独导入的 B 令工作簿。');
    return {id: legacy[1], hash: workbookHash(prior.settings)};
  }
  if (relative.split('/').some(part => batchPattern.test(part.toUpperCase())))
    return invalid('不能写入已有的受管协议批次，请选择普通指令目录或原 B 令目录。');
  const prior = await present(pointer(root, id)) ? await directBundle(root, id, signal) : undefined;
  if (!prior && await present(path.join(home, directIndex))) return invalid('目标已存在未登记的 B 令索引，不能覆盖。');
  const owned = new Set(prior?.rows.map(([key]) => key));
  const existing = new Set((await readdir(home)).map(name => name.toLowerCase()));
  for (const [key] of incoming.rows) {
    const name = path.posix.basename(key);
    if (existing.has(name) && !owned.has(name)) return invalid('目标目录已存在同名文件，未覆盖：' + name);
  }
  return { id, relative, hash: prior?.settings ? workbookHash(prior.settings) : '' };
}

// Created exclusively by mkdtemp outside the command tree. Retain recovery
// files only if rollback itself fails or the OS keeps a file locked.
async function discardRollback(folder: string) {
  await rm(folder, { recursive:true, force:true, maxRetries:3 }).catch(() => undefined);
}

async function publishWorkbook(root: string, target: WorkbookTarget, incoming: Bundle, signal: AbortSignal,
    activate: () => Promise<Json>) {
  const home = path.join(root, target.relative!);
  const current = await prepareWorkbook(root, home, incoming, signal);
  if (current.hash !== target.hash || current.id !== target.id || !incoming.payloads)
    return invalid('预览后 B 令目录或索引已变化，请重新选择。');
  const prior = current.hash ? await directBundle(root, current.id, signal) : undefined;
  if (prior) await verifyBins(prior, signal);
  const bins = Object.fromEntries(incoming.rows.map(([key, item]) => [path.posix.basename(key), item]));
  const settings = Buffer.from(JSON.stringify({schema_version:'1.0', b_commands:true, bins}));
  const marker = pointer(root, target.id);
  const index = path.join(home, directIndex);
  const record = JSON.stringify({relative: target.relative, hash: workbookHash(settings)});
  if (prior?.settings?.equals(settings)) return activate();
  let rollback: string | undefined;
  const moved: [string,string][] = [], written: string[] = [];
  const publish = async (file: string, bytes: Buffer | string) => {
    signal.throwIfAborted();
    const handle = await open(file, 'wx');
    written.push(file);
    try { await handle.writeFile(bytes, {signal}); } finally { await handle.close(); }
  };
  try {
    if (prior) {
      rollback = await mkdtemp(path.join(path.dirname(root), '.vtc-rollback-'));
      for (const file of [...prior.rows.map(([key]) => path.join(home, key)), index, marker]) {
        signal.throwIfAborted();
        const dest = path.join(rollback, path.basename(file));
        await rename(file, dest);
        moved.push([file,dest]);
      }
    }
    for (const [key, bytes] of incoming.payloads) await publish(path.join(home, path.posix.basename(key)), bytes);
    await publish(index, settings);
    await publish(marker, record);
    const result = await activate();
    // Cleanup errors must not roll back an already committed workset.
    if (rollback) await discardRollback(rollback);
    return result;
  } catch (error) {
    for (const file of written.reverse()) await unlink(file);
    for (const [file, dest] of moved.reverse()) await rename(dest, file);
    if (rollback) await discardRollback(rollback);
    throw error;
  }
}

async function replaceBWorkbook(root: string, target: WorkbookTarget, next: Bundle, signal: AbortSignal,
    activate: () => Promise<Json>) {
  const home = await directory(path.join(root, target.id), signal);
  const original = await inspect(path.join(home, catalogName), signal, 'managed');
  if (!original.workbook || !original.settings || workbookHash(original.settings) !== target.hash ||
      !next.payloads || !next.settings) return invalid('预览后原 B 令批次已变化，请重新选择。');
  await verifyBins(original, signal);
  if (original.settings.equals(next.settings)) return activate();

  // These are the only files owned by the import. Leave siblings, the original
  // workbook and any other catalog untouched. Do not overwrite unindexed BINs.
  const previous = new Set(original.rows.map(([key]) => key));
  const dir = await directory(path.join(home, 'B令'), signal);
  for (const entry of await readdir(dir)) {
    if (/\.bin$/i.test(entry) && !previous.has('B令/' + entry))
      invalid('B 令目录包含未登记的 BIN，请先移出该文件：' + entry);
  }
  const model = path.dirname(root);
  const stage = await mkdtemp(path.join(model, '.vtc-stage-'));
  try {
    await verifyBins(next, signal, stage);
    await writeFile(path.join(stage, settingsName), next.settings, { flag: 'wx', signal });
    await writeFile(path.join(stage, workbookVersion), workbookHash(next.settings), { flag: 'wx', signal });
    if (await directory(path.join(home, 'B令'), signal) !== dir ||
        !original.settings.equals(await regular(path.join(home, settingsName), signal)))
      return invalid('原 B 令目录已变化。');
    const moved: string[] = [], published: string[] = [];
    const backup = await mkdtemp(path.join(model, '.vtc-rollback-'));
    try {
      await mkdir(path.join(backup, 'B令'));
      const archive = [...previous, settingsName, ...(original.version ? [workbookVersion] : [])];
      for (const key of archive) {
        signal.throwIfAborted();
        await rename(path.join(home, key), path.join(backup, key));
        moved.push(key);
      }
      for (const key of [...next.payloads.keys(), settingsName, workbookVersion]) {
        signal.throwIfAborted();
        await rename(path.join(stage, key), path.join(home, key));
        published.push(key);
      }
      const result = await activate();
      await discardRollback(backup);
      return result;
    } catch (error) {
      // Roll back without the aborted signal.
      for (const key of published.reverse()) await rename(path.join(home, key), path.join(stage, key));
      for (const key of moved.reverse()) await rename(path.join(backup, key), path.join(home, key));
      await discardRollback(backup);
      throw error;
    }
  } finally {
    await rm(stage, { recursive:true, force:true });
  }
}

function binRows(rows: Bundle['rows'], info: ReturnType<typeof describe>, cursor: unknown) {
  const start = Number(cursor ?? 0);
  if (!Number.isSafeInteger(start) || start < 0 || start > rows.length) invalid('无效的指令列表位置。');
  const items = rows.slice(start, start + 240).map(([key, item]) => {
    const binding = item.main_control_binding;
    const index = bNumber(item.resource_id);
    const serial = index && (typeof binding.b_number === 'string' && binding.b_number || index);
    const { code, name } = item.resource_id.startsWith('SW_')
      ? bDisplayIdentity(binding.name, binding.description, serial) : { code: undefined, name: binding.name };
    return {
      code: code || item.resource_id, ...(serial && { serial }),
      ...(code && { resourceId: item.resource_id }), ...(name !== binding.name && { originalName: binding.name }),
      name, control: !info.bWorkbook,
      group: info.bWorkbook ? 'B令' : path.posix.dirname(key) === '.' ? '' : path.posix.dirname(key),
      count: 0, node: info.bWorkbook ? String(binding.description ?? '').slice(0, 120)
        : binding.sunwise_control.node,
    };
  });
  return {status:'OK',info,items,fields:[],next:start+items.length<rows.length ? start+items.length : null};
}

async function* presetBatches(root: string, ids: string[], signal: AbortSignal) {
  for (const id of ids) {
    const home = await directory(path.join(root, id), signal);
    if (id === MASTER_DIRECTORY) {
      const master = await inspect(path.join(home, catalogName), signal, 'managed');
      if (!master.origins || !master.settings) return invalid('缺少主控导出来源记录。');
      const origins = master.origins;
      const presets = parse(master.settings, settingsName).preset_batches ?? {};
      for (const [origin, catalog] of Object.entries(presets as Record<string, Json>)) {
        const rows = master.rows.filter(([file]) => origins.get(file) === origin);
        if (!rows.length) invalid('指令实例来源与主控导出目录不匹配。');
        yield {id: origin, catalog, rows};
      }
    } else {
      const settings = await regular(path.join(home, settingsName), signal);
      const catalog = parse(settings, settingsName).preset_instances;
      if (!catalog) continue;
      if (batchId(undefined, settings) !== id) invalid('已安装的指令索引已变化，请重新导入。');
      yield {id, catalog, rows: indexRows(settings)};
    }
  }
}

export class VtcCatalogStore {
  // Retain only the last immutable protocol for row selection. Loading a batch
  // always revalidates its manifest against the current registered directory.
  private viewed?: { file: string; model: string; definitions: Json[] };
  private binPage?: { file: string; model: string; info: ReturnType<typeof describe>; rows: Bundle['rows'] };
  private picked = new Map<string, {file: string; id: string; source: ImportSource; target?: WorkbookTarget; choose?: boolean; root?: string}>();
  private installing = new Set<string>();
  async request(scope: NativeModelScope, args: Json, signal: AbortSignal, pick: () => Promise<string | null>,
      open: (id: string, replaceWorkbook?: boolean, workbookOnly?: boolean) => Promise<Json>, register: (file: string) => Promise<string>, editPage?: EditPage): Promise<Json> {
    if (['startup','template_instances'].includes(args.action) && (!scope.rootPath || !scope.sources.some(s => s.type === 'directory' && s.resourceKind === 'command_library' &&
        !path.relative(s.absolutePath, path.join(scope.rootPath!, '指令'))))) return {status:'OK'};
    const { root, source } = await destination(scope, signal);
    const model = scope.modelId;
    if (['pick', 'pick_protocol', 'pick_commands', 'pick_b'].includes(args.action)) {
      this.picked.delete(model);
      const kind = args.action === 'pick_commands' ? 'commands' : 'file';
      const file = kind === 'commands' ? args.path : await pick();
      if (!file) return {status: 'OK', cancelled: true};
      if (typeof file !== 'string' || !path.isAbsolute(file)) invalid('请选择有效的绝对路径。');
      if (args.action === 'pick_b') {
        if (path.extname(file).toLowerCase() !== '.xlsx') invalid('请选择主控的发送指令集.xlsx。');
      } else if (kind === 'file' && path.extname(file).toLowerCase() !== '.json') invalid('请选择遥控协议 JSON 文件。');
      const b = await inspect(file, signal, kind);
      let target: WorkbookTarget | undefined;
      if (args.action === 'pick_b' && args.chooseLocation === true) {
        this.picked.set(model, {file, id: b.id, source: kind, choose: true, root});
        return {status: 'OK', preview: {...describe(b), root, fileName: path.basename(file)}};
      }
      if (args.action === 'pick_b') {
        const listed = await this.request(scope, {action:'list'}, signal, pick, open, register);
        const workbooks = (listed.workbooks as string[]).filter(id => batchPattern.test(id));
        if (args.workbookId && !workbooks.includes(args.workbookId)) invalid('原 B 令批次已变化，请刷新后重新选择。');
        const chosen = args.workbookId || (workbooks.length === 1 ? workbooks[0] : undefined);
        if (!chosen && workbooks.length) invalid('有多份 B 令，请先在已导入的批次中选择要更新的表。');
        if (chosen) {
          const home = await directory(path.join(root, chosen), signal);
          const prior = await inspect(path.join(home, catalogName), signal, 'managed');
          if (!prior.workbook || !prior.settings) return invalid('仅能更新单独导入的 B 令工作簿。');
          target = {id: chosen, hash: workbookHash(prior.settings)};
        }
      }
      this.picked.set(model, {file, id: b.id, source: kind, target});
      return {status: 'OK', preview: {...describe(b), ...(target && {targetId: target.id})}};
    }
    if (args.action === 'b_destination') {
      const selected = this.picked.get(model);
      if (!selected?.choose || selected.root !== root || selected.id !== args.id)
        return invalid('请重新选择工作簿。');
      selected.target = undefined;
      const incoming = await inspect(selected.file, signal);
      if (incoming.id !== selected.id) return invalid('预览后的工作簿已变化，请重新选择。');
      const target = await prepareWorkbook(root, args.path, incoming, signal);
      if (this.picked.get(model) !== selected) return invalid('工作簿已变化，请重新选择。');
      selected.target = target;
      return {status:'OK', targetId:target.id, replacing:!!target.hash,
        folder:path.join(root, target.relative ?? path.join(target.id, 'B令'))};
    }
    if (args.action === 'template_instances') {
      // Only read an installed, content-addressed command batch. The protocol
      // file and the interface registry are independent resources.
      const key = String(args.templateId ?? '');
      if (!/^T[0-9]{2,6}$/.test(key)) invalid('协议模板编号无效。');
      const batches = await this.request(scope, {action:'list'}, signal, pick, open, register, editPage) as Json;
      // A model may open the main scene library and a small add-on together.
      // Snapshot identifiers are local to one batch, as are enum profile indices.
      const merged = new Map<string, Json>();
      const snapshots: Json = {};
      const profiles: Json[] = [];
      for await (const {id, catalog, rows: batchRows} of presetBatches(root, batches.directories, signal)) {
        if (!catalog || typeof args.commandId !== 'string' || !args.commandId || catalog.template_ids?.[key] !== args.commandId) continue;
        if (!Array.isArray(catalog.instances)) invalid('指令实例索引无效。');
        const rows = new Map(batchRows.filter(([,item]) => item.template_id === key)
          .map(([file,item]) => [item.resource_id, { file, binding:item.main_control_binding }]));
        const instances = catalog.instances.filter((c: Json) => c.template_id === key).map((c: Json) => {
          const row = rows.get(c.command_id);
          if (!row || row.binding.name !== c.name || path.posix.dirname(row.file) !== c.category)
            return invalid('指令实例的名称、编号或目录与 BIN 不匹配。');
          rows.delete(c.command_id);
          const slots = c.scene_slots?.map((ref: string | null) => {
            if (ref === null) return null;
            const snapshot = catalog.scene_snapshots?.[ref];
            if (!/^S[0-9]+$/.test(ref) || snapshot?.template_id !== key) invalid('场景快照与模板不匹配。');
            const localKey = id + '/' + ref;
            if (!snapshots[localKey]) {
              const options = catalog.enum_profiles?.[snapshot.enum_profile];
              if (!Array.isArray(options)) invalid('场景枚举配置无效。');
              let index = profiles.findIndex(p => JSON.stringify(p) === JSON.stringify(options));
              if (index < 0) index = profiles.push(options) - 1;
              snapshots[localKey] = { ...snapshot, enum_profile:index };
            }
            return localKey;
          });
          return { command_id:c.command_id, name:c.name, category:c.category, values:c.values,
            scene_slots:slots, totalLength:c.totalLength, unitId:c.unitId,
            resourceId:resourceId(source.id, id + '/' + row.file),
            control:row.binding.sunwise_control, hash:row.binding.sha256 };
        });
        if (rows.size || !instances.length) invalid('指令实例与 BIN 索引数量不符。');
        if (!instances.some((item: Json) => item.scene_slots)) return { status:'OK', instances, snapshots, profiles };
        for (const item of instances) {
          if (!merged.has(item.command_id)) merged.set(item.command_id, item);
        }
      }
      return { status:'OK', instances:[...merged.values()], snapshots, profiles };
    }
    if (args.action === 'list') {
      const entries = await readdir(root, {withFileTypes:true});
      const ids = entries.filter(e => e.isDirectory() && batchPattern.test(e.name)).map(e => e.name);
      if (entries.some(e => e.isDirectory() && e.name === MASTER_DIRECTORY)
          && await present(path.join(root, MASTER_DIRECTORY, MASTER_MANIFEST))) ids.push(MASTER_DIRECTORY);
      const locations: Record<string, string> = {};
      const imported: Record<string, number> = {};
      const directories = new Set<string>();
      const workbooks = await Promise.all(ids.map(async id => {
        const dir = await directory(path.join(root,id), signal);
        const data = await lstat(dir);
        imported[id] = data.birthtimeMs || data.mtimeMs;
        if (id === MASTER_DIRECTORY) { directories.add(id); return null; }
        if (!id.startsWith('VTC-SW-')) return null;
        const catalog = await lstat(path.join(dir, catalogName)).catch(e => { if (missing(e)) return; throw e; });
        if (!catalog) { directories.add(id); return null; }
        if (catalog.size !== workbookCatalog.length || !(await regular(path.join(dir, catalogName), signal)).equals(workbookCatalog)) return null;
        const version = await lstat(path.join(dir, workbookVersion)).catch(e => { if (!missing(e)) throw e; });
        if (version?.isFile()) imported[id] = version.mtimeMs;
        return lstat(path.join(dir, 'B令')).then(s => s.isDirectory() ? id : null, e => {
          if (missing(e)) return null;
          throw e;
        });
      }));
      for (const entry of entries) {
        const id = /^\.(B-XLSX-[A-F0-9]{24})\.json$/.exec(entry.name)?.[1];
        if (!id || !entry.isFile()) continue;
        const location = parse(await regular(pointer(root,id), signal, 65536), 'B 令位置记录');
        if (typeof location.relative !== 'string' || locationId(location.relative) !== id) continue;
        const home = path.join(root, location.relative);
        if (path.relative(root,home).replaceAll('\\','/') !== location.relative || location.relative.startsWith('..')) continue;
        ids.push(id);
        workbooks.push(id);
        locations[id] = home;
        imported[id] = (await lstat(pointer(root,id))).mtimeMs;
      }
      for (const id of workbooks) if (id && !locations[id]) locations[id] = path.join(root, id, 'B令');
      ids.sort((a,b) => imported[b] - imported[a] || a.localeCompare(b));
      return {status:'OK', ids, imported, locations, directories: ids.filter(id => directories.has(id)), workbooks: workbooks.filter(Boolean)};
    }
    const marker = path.join(root, '.vtc-load-once');
    let binsOnly = args.action === 'load_bins';
    if (args.action === 'startup') {
      const queued = await regular(marker, signal, 32).catch(e => {if (missing(e)) return; throw e;});
      if (!queued) return {status: 'OK'};
      let id = queued.toString('utf8').trim();
      if (batchPattern.test(id) && !await present(path.join(root, id))) {
        const master = await readMasterManifest(root, signal);
        if (master && [...master.origins.values()].includes(id)) {
          binsOnly = master.origins.get(catalogName) !== id;
          id = MASTER_DIRECTORY;
        }
      }
      args = {...args, id};
    }
    let id = String(args.id ?? '');
    const direct = directId.test(id);
    if (!batchPattern.test(id) && !direct && id !== MASTER_DIRECTORY) invalid('无效的 VTC 资料编号。');
    if (args.action === 'install') {
      const picked = this.picked.get(model);
      if (!picked || picked.id !== id) return invalid('请重新选择 VTC 文件。');
      if (path.extname(picked.file).toLowerCase() === '.xlsx') {
        if (picked.choose && (!picked.target || picked.root !== root || args.targetId !== picked.target.id))
          return invalid('请先选定并核对 B 令导入目录。');
        if (this.installing.has(root)) return invalid('正在更新 B 令，请稍后再试。');
        this.installing.add(root);
        try {
          const batch = picked.target?.id ?? id;
          const incoming = await inspect(picked.file, signal);
          if (incoming.id !== id) return invalid('预览后 VTC 资料已变化，请重新选择。');
          const info = {...describe(incoming), id: batch};
          const relative = picked.target?.relative;
          const activate = async () => {
            const response = await open(resourceId(source.id, relative ?? batch), true, relative != null);
            if (response.status !== 'OK' || response.openedCount !== info.bins)
              return invalid(response.message || 'B 令工作集与导入表数量不一致。');
            return {status:'OK', loaded:info, folder:path.join(root, relative ?? batch), workbookOnly:relative != null};
          };
          let result: Json;
          if (picked.target && relative != null) {
            result = await publishWorkbook(root, picked.target, incoming, signal, activate);
          } else if (picked.target) {
            result = await replaceBWorkbook(root, picked.target, incoming, signal, activate);
          } else {
            await installCatalog(scope, picked.file, signal, id, picked.source);
            result = await activate();
          }
          if (this.picked.get(model) === picked) this.picked.delete(model);
          this.binPage = undefined;
          return result;
        } finally { this.installing.delete(root); }
      }
      const installed = await installCatalog(scope, picked.file, signal, id, picked.source);
      id = installed.id;
      binsOnly = picked.source === 'commands';
      this.picked.delete(model);
    }
    const selected = direct ? await directBundle(root, id, signal) : undefined;
    const home = selected?.bins ?? path.join(root, id);
    const relative = path.relative(root, home).replaceAll('\\','/');
    await directory(home, signal);
    const file = path.join(home, catalogName);
    if (args.action === 'browse' && args.code && this.viewed?.file === file && this.viewed.model === model)
      return {status: 'OK', fields: parameterRows(this.viewed.definitions, args.code)};
    // Subsequent pages are read from one verified snapshot. Loading and
    // exporting still reopen the files and verify the selected batch.
    if (args.action === 'browse' && args.start && this.binPage?.file === file && this.binPage.model === model)
      return binRows(this.binPage.rows, this.binPage.info, args.start);
    const b = selected ?? await inspect(file, signal, 'managed');
    const info = describe(b);
    if(args.action==='export_b'){
      const edits = await workbookChanges(resourceId(source.id, relative), b.rows, signal, editPage);
      const rows: Bundle['rows'] = b.rows.map(([key, item]) => {
        const edit = edits.get(key);
        if (!edit) return [key, item];
        const binding = item.main_control_binding;
        // Edits contain the shortened display name. Restore its original prefix
        // on export so that re-import can recover the code, even without a note.
        const original = bDisplayIdentity(binding.name, binding.description, bNumber(item.resource_id));
        let name = edit.name;
        if (name === original.name) name = binding.name;
        else if (original.prefix && bDisplayIdentity(name, '').code !== original.code) {
          const separator = /[0-9]$/.test(original.prefix) && /^[0-9]/.test(name) ? ' ' : '';
          name = original.prefix + separator + name;
        }
        if (name.trim().length > 160) invalid('导出的 B 令名称含编号超过 160 字，请缩短名称。');
        return [key, { ...item, main_control_binding: { ...binding, name,
          sunwise_control: { ...binding.sunwise_control, node: edit.node } } }];
      });
      let total=0, originalTotal=0;
      const data=await writeBWorkbook(rows,async (key,expected)=>{
        let parent=home;
        for(const segment of key.split('/').slice(0,-1)) {
          parent=path.join(parent,segment); await directory(parent,signal);
        }
        const bytes=await regular(path.join(home,key),signal,16386);
        originalTotal+=bytes.length;
        if(originalTotal>32*1024*1024||createHash('sha256').update(bytes).digest('hex')!==expected)
          invalid('B 令总大小超过 32 MiB 或校验失败 '+key);
        const edit = edits.get(key);
        if (edit && bytes.length <= 3) invalid('B 令原文件缺少有效内容 ' + key);
        const payload = edit ? Buffer.concat([bytes.subarray(0, 3), edit.content]) : bytes;
        total += payload.length;
        if (total > 32 * 1024 * 1024) invalid('B 令总大小超过 32 MiB。');
        return payload;
      });
      await directory(root,signal);
      const target=path.join(root,'发送指令集-'+new Date().toISOString().replace(/\D/g,'')+'.xlsx');
      await writeFile(target,data,{flag:'wx',signal});
      return {status:'OK',path:target,count:info.bCount};
    }
    if (['install','load','startup','load_protocol','load_bins'].includes(args.action)) {
      if (args.action === 'load_protocol' && !info.count) invalid('当前库没有可加载的遥控协议。');
      if (args.action === 'load_bins' && !info.bins) invalid('当前库没有可加载的 BIN。');
      let skippedB=0;
      if (b.rows.length && args.action !== 'load_protocol') {
        const response = await open(resourceId(source.id, relative), args.action === 'install' && info.bWorkbook, direct);
        if (response.status !== 'OK') return response;
        skippedB=response.skippedB??0;
        if (response.openedCount + skippedB !== b.rows.length) invalid('工作集与 VTC 索引数量不一致。');
      }
      let protocolId: string | undefined;
      if (b.catalog && info.count && !binsOnly) {
        // Keep the imported snapshot immutable. The editor owns a separate copy.
        const editable = path.join(home, 'protocol.json');
        try { await writeFile(editable, b.catalog, {flag:'wx',signal}); }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; await regular(editable, signal); }
        protocolId = await register(editable);
      }
      if (args.action === 'startup') await unlink(marker).catch(e => { if (!missing(e)) throw e; });
      return {status:'OK', loaded: info, skippedB, folder: home, workbookOnly:direct, ...(protocolId && {protocolId})};
    }
    if (args.action !== 'browse') invalid('未知 VTC 资料操作。');
    if (!b.catalog || info.bWorkbook || (id === MASTER_DIRECTORY && args.view !== 'protocol' && !args.code)) {
      this.binPage = {file, model, info, rows:b.rows};
      return binRows(b.rows, info, args.start);
    }
    const items = b.definitions.map(c => ({ code: String(c.command_id), name: String(c.name),
      group: String(c.category ?? ''), count: c.parameters?.length ?? 0, control: !!c.metadata?.sunwise_control,
      node: String(c.metadata?.sunwise_control?.node ?? c.packet_format ?? '') }));
    this.viewed = {model, file, definitions: b.definitions};
    const fields = parameterRows(b.definitions, args.code);
    if (JSON.stringify([items, fields]).length > 270000) invalid('单次预览过大，请按库拆分后再打开。');
    return {status:'OK', info, items, fields};
  }
}

function parameterRows(definitions: Json[], code?: string) {
  const active = definitions.find(c => c.command_id === code);
  const fields = (active?.parameters ?? []).map((p: Json) => {
      const raw = String(p?.fixed_value ?? p?.metadata?.xlsx_initial_value ?? p?.default_value ?? p?.value ?? '');
      const options = Array.isArray(p?.input_options) ? p.input_options : [];
      const label = options.find((o: Json) => String(o?.value) === raw)?.label;
      return { name: String(p?.name ?? ''), type: String(p?.input_type ?? ''), order: String(p?.byte_order ?? ''),
        value: label ? label + ' (' + raw + ')' : raw, unit: String(p?.unit ?? ''), note: String(p?.remark ?? '') };
    });
  if (JSON.stringify(fields).length > 270000) invalid('该指令的参数超过单次预览限制。');
  return fields;
}
