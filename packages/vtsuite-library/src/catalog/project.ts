import { randomUUID } from 'node:crypto';
import { mkdir, realpath, open, rm, lstat } from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CatalogService } from './catalog.js';
import { checkSignal, fail, text, type Catalog, type Model } from '../types.js';
import { organizeProject, standardSource } from './project-layout.js';
import { projectFolders, RECORDING_SUBDIRECTORY } from '../resource-kinds.js';
export { projectFolders } from '../resource-kinds.js';

const exec = promisify(execFile);
export interface ProjectRuntime {
  createWorkspace(root: string, title: string): Promise<{ workspaceId: string }>;
  sessionWorkspace(sessionId: string): Promise<string | undefined>;
}
export interface GitDiagnostic {
  status: string; gitState: string; message?: string; root?: string; repoRoot?: string | null; workingDirectory?: string;
  branch?: string | null; hasCommit?: boolean; hasUncommittedChanges?: boolean; changedCount?: number;
  target?: { kind: string; modelId?: string; workingDirectory?: string };
}
const identity = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
export class ProjectService {
  runtime?: ProjectRuntime;
  constructor(readonly catalog: CatalogService) {}
  organize(modelId: unknown, signal: AbortSignal) {
    return organizeProject(this.catalog, text(modelId, 'modelId', true), signal);
  }
  async initialize(args: Record<string, unknown>, signal: AbortSignal) {
    const input = text(args.rootPath, 'rootPath', true, 32767);
    if (!path.isAbsolute(input) || input.includes('\0')) fail('INVALID_ARGUMENT', '主文件夹必须是本机绝对路径。');
    if (!this.runtime) fail('WORKSPACE_UNAVAILABLE', 'DSH 工作区服务尚未就绪，请重试。');
    const runtime = this.runtime;
    return this.catalog.change(signal, async data => {
      const existing = args.modelId ? data.models.find(m => m.id === args.modelId) ?? fail('NOT_FOUND', '型号不存在。') : undefined;
      if (existing?.rootPath && identity(await realpath(existing.rootPath)) !== identity(await realpath(input).catch(() => path.resolve(input)))) fail('ROOT_ALREADY_SET', '已有主文件夹不能直接替换；现有资料和会话保持原关联。');
      const name = existing?.name ?? text(args.name, 'name', true, 256);
      await mkdir(input, { recursive: true });
      const rootPath = await realpath(input);
      for (const model of data.models) {
        if (model.id === existing?.id || !model.rootPath) continue;
        const other = await realpath(model.rootPath).catch(() => path.resolve(model.rootPath!));
        if (identity(other) === identity(rootPath)) fail('ROOT_IN_USE', `该主文件夹已关联型号“${model.name}”，请选择独立目录。`);
      }
      const probe = path.join(rootPath, `.vtsuite-write-${randomUUID()}`);
      const handle = await open(probe, 'wx');
      await handle.close(); await rm(probe);
      for (const [folder] of projectFolders) {
        checkSignal(signal);
        const target = path.join(rootPath, folder);
        try { await mkdir(target, { recursive: true }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') fail('PATH_CONFLICT', `“${folder}”被同名文件占用，请调整名称或选择其他主目录。原文件未修改。`); throw error; }
        if (!(await lstat(target)).isDirectory()) fail('PATH_CONFLICT', `“${folder}”必须是实际目录，不能是同名文件、符号链接或 Junction。`);
      }
      const database = path.join(rootPath, '数据', RECORDING_SUBDIRECTORY);
      await mkdir(database, { recursive: true });
      if (!(await lstat(database)).isDirectory()) fail('PATH_CONFLICT', '数据库必须是实际目录。');
      let gitStatus = '未请求初始化 Git';
      if (args.initializeGit === true) {
        let top: string | undefined;
        try { top = (await exec('git', ['-C', rootPath, 'rev-parse', '--show-toplevel'], { windowsHide: true, signal })).stdout.trim(); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') fail('GIT_UNAVAILABLE', '未找到 Git，请安装 Git 或取消初始化选项。'); }
        if (top && identity(await realpath(top)) !== identity(rootPath)) fail('NESTED_GIT', `主文件夹位于已有 Git 仓库 ${top} 内，请使用独立目录或取消 Git 初始化。`);
        if (top) gitStatus = '已存在本地 Git 仓库，直接复用';
        else { await exec('git', ['-C', rootPath, 'init'], { windowsHide: true, signal }); gitStatus = '本地 Git 仓库已初始化'; }
      }
      const workspace = await runtime.createWorkspace(rootPath, name);
      const now = new Date().toISOString();
      const model: Model = existing ?? { id: randomUUID(), name, code: text(args.code, 'code', false, 128), description: text(args.description, 'description'), createdAt: now, updatedAt: now };
      Object.assign(model, { rootPath, workspaceId: workspace.workspaceId, updatedAt: now });
      if (!existing) data.models.push(model);
      for (const [folder, category] of projectFolders) {
        const absolutePath = path.join(rootPath, folder);
        if (data.sources.some(s => s.modelId === model.id && identity(s.absolutePath) === identity(absolutePath))) continue;
        data.sources.push(standardSource(model.id, absolutePath, category));
      }
      return { status: 'OK', ...model, rootPath, workspaceId: workspace.workspaceId, modelId: model.id, gitStatus };
    });
  }
  async modelForSession(sessionId: string, signal: AbortSignal, snapshot?: Catalog) {
    const data = snapshot ?? await this.catalog.load(signal);
    if (data.revokedSessionIds?.includes(sessionId)) fail('SESSION_MODEL_REBIND_REQUIRED', '此 DSH 会话曾关联已取消登记的型号。为避免扩大资料访问范围，请在型号工作台将会话重新绑定到明确型号。');
    // A deliberate Session binding also supports retained legacy sessions whose
    // immutable DSH cwd differs from the model's current Workspace.
    const explicit = data.models.filter(m => m.agentSessionId === sessionId || m.agentSessionIds?.includes(sessionId));
    if (explicit.length > 1) fail('SESSION_SCOPE_CONFLICT', '此会话关联多个型号，请明确重新绑定。');
    if (explicit.length === 1) return explicit[0];
    const workspaceId = await this.runtime?.sessionWorkspace(sessionId);
    if (workspaceId && data.revokedWorkspaceIds?.includes(workspaceId)) fail('SESSION_MODEL_REBIND_REQUIRED', '此 DSH 会话位于已取消登记型号的工作区。为避免扩大资料访问范围，请在型号工作台将会话重新绑定到明确型号。');
    const matches = data.models.filter(m => workspaceId && m.workspaceId === workspaceId);
    if (matches.length > 1) fail('SESSION_SCOPE_CONFLICT', '此会话关联多个型号，请新建型号工作区会话。');
    return matches[0];
  }
  async diagnoseGit(modelId: unknown, signal: AbortSignal): Promise<GitDiagnostic> {
    const id = text(modelId, 'modelId', true);
    const data = await this.catalog.load(signal), model = data.models.find(m => m.id === id) || fail('NOT_FOUND', '型号不存在。');
    if (!model.rootPath) return { status: 'ROOT_REQUIRED', gitState: 'NO_ROOT', message: '此型号尚未设置主文件夹。' };
    return { ...(await this.diagnoseGitPath(model.rootPath, signal)), target: { kind: 'model-root', modelId: model.id, workingDirectory: model.rootPath } };
  }
  async diagnoseGitPath(workingDirectory: string, signal: AbortSignal): Promise<GitDiagnostic> {
    if (typeof workingDirectory !== 'string' || !path.isAbsolute(workingDirectory) || workingDirectory.includes('\0')) return { status: 'OK', gitState: 'STATUS_READ_FAILED', message: 'DSH 会话没有提供有效的绝对工作目录。' };
    const run = async (...args: string[]) => exec('git', ['-C', workingDirectory, ...args], { windowsHide: true, signal, timeout: 5000, maxBuffer: 65536, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
    let root: string;
    try { root = (await run('rev-parse', '--show-toplevel')).stdout.trim(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') fail('GIT_UNAVAILABLE', '未找到 Git，无法读取当前主目录的仓库状态。');
      if (signal.aborted) fail('CANCELLED', 'Git 状态读取已取消。');
      const detail = String((error as NodeJS.ErrnoException & { stderr?: string }).stderr ?? '');
      const ceilings = new Set((process.env.GIT_CEILING_DIRECTORIES ?? '')
        .split(path.delimiter).filter(Boolean).map(directory => identity(path.resolve(directory))));
      let directory = path.resolve(workingDirectory), hasGitMetadata = false;
      while (true) {
        if (ceilings.has(identity(directory))) break;
        try { await lstat(path.join(directory, '.git')); hasGitMetadata = true; break; }
        catch (metadataError) { if ((metadataError as NodeJS.ErrnoException).code !== 'ENOENT') break; }
        const parent = path.dirname(directory); if (parent === directory) break; directory = parent;
      }
      if (/not a git repository/i.test(detail) && !hasGitMetadata) return { status: 'OK', gitState: 'NOT_A_REPOSITORY', workingDirectory, repoRoot: null, branch: null, hasCommit: false, hasUncommittedChanges: false };
      return { status: 'OK', gitState: 'STATUS_READ_FAILED', workingDirectory, repoRoot: null, message: detail.trim() || (error instanceof Error ? error.message : String(error)) };
    }
    let branch: string | null = null, hasCommit = false;
    try { branch = (await run('symbolic-ref', '--quiet', '--short', 'HEAD')).stdout.trim() || null; }
    catch (error) { if (signal.aborted) fail('CANCELLED', 'Git 状态读取已取消。'); }
    try { await run('rev-parse', '--verify', 'HEAD'); hasCommit = true; }
    catch (error) {
      if (signal.aborted) fail('CANCELLED', 'Git 状态读取已取消。');
      if ((error as { code?: number }).code === undefined) return { status: 'OK', gitState: 'STATUS_READ_FAILED', workingDirectory, repoRoot: root, message: error instanceof Error ? error.message : String(error) };
    }
    const gitState = branch ? hasCommit ? 'BRANCH' : 'NO_INITIAL_COMMIT' : hasCommit ? 'DETACHED_HEAD' : 'STATUS_READ_FAILED';
    try {
      const result = await run('status', '--porcelain', '--untracked-files=normal');
      const rows = result.stdout.split(/\r?\n/).filter(Boolean);
      return { status: 'OK', gitState, workingDirectory, repoRoot: root, branch, hasCommit, hasUncommittedChanges: rows.length > 0, changedCount: rows.length };
    } catch (error) {
      if (signal.aborted) fail('CANCELLED', 'Git 状态读取已取消。');
      return { status: 'OK', gitState: 'STATUS_READ_FAILED', workingDirectory, repoRoot: root, branch, hasCommit, message: error instanceof Error ? error.message : String(error) };
    }
  }
}
