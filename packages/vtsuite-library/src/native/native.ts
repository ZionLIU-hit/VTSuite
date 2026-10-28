import { canOpenNativePath, openNativeAssociatedPath, revealNativePath } from '@deepseek-ai/dsh-native-command';
import { ResourceResolver, sourceRoot, resourceId } from '../search/resources.js';
import { DOCUMENT_FORMATS } from '../readers/reader.js';
import { checkSignal, fail } from '../types.js';
import { lstat, realpath } from 'node:fs/promises';
export interface NativeAdapter {
  available(): boolean;
  open(path: string, signal: AbortSignal): Promise<void>;
  reveal(path: string, signal: AbortSignal): Promise<void>;
}
export const nativeAdapter: NativeAdapter = {
  // DSH's Windows probe only checks the platform. Session 0 has no interactive desktop.
  available: () => canOpenNativePath() && !(process.platform === 'win32' && process.env.SESSIONNAME?.toLowerCase() === 'services'),
  open: openNativeAssociatedPath,
  reveal: revealNativePath,
};
export class NativeFileService {
  constructor(readonly resolver: ResourceResolver, readonly adapter: NativeAdapter = nativeAdapter) {}
  async locate(id: string, reveal: boolean, signal: AbortSignal) {
    const resource = await this.resolver.resolve(id, signal);
    if (reveal) {
      if (!this.adapter.available()) fail('UNSUPPORTED_HOST', '此 Host 没有可交互桌面，无法打开文件资源管理器。');
      checkSignal(signal); await this.adapter.reveal(resource.absolutePath, signal); checkSignal(signal);
    }
    return { ...resource, status: 'OK', revealRequested: reveal, revealResult: reveal ? 'REQUEST_ACCEPTED' : 'NOT_REQUESTED' };
  }
  async open(id: string, signal: AbortSignal) {
    const resource = await this.resolver.resolve(id, signal);
    if (!DOCUMENT_FORMATS.has(resource.extension)) fail('UNSUPPORTED_FORMAT', '首版只打开已支持的普通资料格式；不允许运行可执行文件、脚本或快捷方式。');
    if (!this.adapter.available()) fail('UNSUPPORTED_HOST', '此 Host 没有可交互桌面，无法使用默认程序打开文件。');
    checkSignal(signal); await this.adapter.open(resource.absolutePath, signal); checkSignal(signal);
    return { status: 'OPEN_REQUEST_ACCEPTED', resourceId: id, absolutePath: resource.absolutePath, message: '系统已接收打开请求；这不代表关联程序已完成加载。' };
  }
  async sourceAction(sourceId: string, action: 'open' | 'locate', signal: AbortSignal) {
    const data = await this.resolver.catalog.load(signal);
    const source = data.sources.find(s => s.id === sourceId) || fail('NOT_FOUND', '资料来源不存在。');
    const absolutePath = await sourceRoot(source, signal);
    if (source.type === 'file') return action === 'open' ? this.open(resourceId(sourceId, ''), signal) : this.locate(resourceId(sourceId, ''), true, signal);
    if (!this.adapter.available()) fail('UNSUPPORTED_HOST', '此 Host 没有可交互桌面。');
    checkSignal(signal);
    await (action === 'open' ? this.adapter.open(absolutePath, signal) : this.adapter.reveal(absolutePath, signal));
    checkSignal(signal);
    return { status: 'OPEN_REQUEST_ACCEPTED', sourceId, absolutePath, message: '系统已接收请求，请检查实际窗口。' };
  }
  async modelRootAction(rootPath: string, action: 'open' | 'locate', signal: AbortSignal) {
    checkSignal(signal);
    const info = await lstat(rootPath);
    if (info.isSymbolicLink() || !info.isDirectory()) fail('SOURCE_MISSING', '型号主文件夹已不可访问或路径类型已变化。');
    const absolutePath = await realpath(rootPath);
    if (!this.adapter.available()) fail('UNSUPPORTED_HOST', '此 Host 没有可交互桌面。');
    await (action === 'open' ? this.adapter.open(absolutePath, signal) : this.adapter.reveal(absolutePath, signal));
    checkSignal(signal);
    return { status: 'OPEN_REQUEST_ACCEPTED', absolutePath };
  }
}
