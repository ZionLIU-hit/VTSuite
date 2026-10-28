import { randomUUID } from 'node:crypto';
import { mkdir, realpath, open, rm, lstat } from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CatalogService } from './catalog.js';
import { checkSignal, fail, text, type Model, type Source } from '../types.js';

const exec = promisify(execFile);
export const projectFolders = [
  ['协议', '协议与配置'], ['工程资料', '工程资料'], ['代码', '代码与脚本'], ['数据', '试验数据'],
] as const;
export interface ProjectRuntime {
  createWorkspace(root: string, title: string): Promise<{ workspaceId: string }>;
  sessionWorkspace(sessionId: string): Promise<string | undefined>;
}
const identity = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
export class ProjectService {
  runtime?: ProjectRuntime;
  constructor(readonly catalog: CatalogService) {}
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
        const source: Source = { id: randomUUID(), modelId: model.id, type: 'directory', absolutePath, displayName: folder, category, tags: [], createdAt: now, updatedAt: now };
        data.sources.push(source);
      }
      return { status: 'OK', ...model, rootPath, workspaceId: workspace.workspaceId, modelId: model.id, gitStatus };
    });
  }
  async modelForSession(sessionId: string, signal: AbortSignal) {
    const data = await this.catalog.load(signal);
    const workspaceId = await this.runtime?.sessionWorkspace(sessionId);
    const matches = data.models.filter(m => workspaceId && m.workspaceId === workspaceId || m.agentSessionId === sessionId || m.agentSessionIds?.includes(sessionId));
    if (matches.length > 1) fail('SESSION_SCOPE_CONFLICT', '此会话关联多个型号，请新建型号工作区会话。');
    return matches[0];
  }
}
