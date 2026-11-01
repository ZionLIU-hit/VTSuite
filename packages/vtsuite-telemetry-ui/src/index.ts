import type { Context } from '@deepseek-ai/cordis';
import type { TypertRegistry } from '@deepseek-ai/dsh-typert-registry';
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import type { createServices } from '../../vtsuite-library/src/tools/index.js';
import type { TelemetryService } from '../../vtsuite-telemetry/src/service.js';
import { inspectSourcePath } from '../../vtsuite-library/src/catalog/catalog.js';
import { resourceId, sourceRoot } from '../../vtsuite-library/src/search/resources.js';
import { LibraryScopeResolver, runtimeErrorResult } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { telemetryRemote } from './remote.js';
export const name = 'vtsuite-telemetry-ui';
export const inject = ['typert', 'vtsuiteLibrary', 'vtsuiteTelemetry'];
export class TelemetryGateway extends TypertRemoteService {
  static inject = inject;
  constructor(ctx: Context) { super(ctx, 'vtsuiteTelemetryUi', { namespace: 'vtsuiteTm' }); (ctx.typert as TypertRegistry).register({ package: telemetryRemote.package, face: 'host', schemas: [], model: { services: [], events: [], objects: [] }, invocations: telemetryRemote.descriptors }); }
  @Remote
  async request(operation: string, args: Record<string, unknown>, signal: AbortSignal) {
    try {
      const library = this.ctx.get('vtsuiteLibrary') as ReturnType<typeof createServices>;
      const service = this.ctx.get('vtsuiteTelemetry') as TelemetryService | undefined;
      if (!service) throw new RuntimeFailure('CAPABILITY_UNAVAILABLE', '遥测服务未启用，请检查插件依赖。');
      if (operation === 'status') return JSON.parse(JSON.stringify(await service.status()));
      if (operation === 'restart') return JSON.parse(JSON.stringify(await service.restartForOperator()));
      if (operation === 'synchronize') return JSON.parse(JSON.stringify(await service.synchronize(args, signal)));
      const access = new LibraryScopeResolver(library), scope = await access.forModel(args.modelId, signal);
      if (operation === 'pick_path') {
        const picker = this.ctx.get('vtsuiteLibraryUi') as { request(operation: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> } | undefined;
        if (!picker) throw new RuntimeFailure('PICKER_UNAVAILABLE', '原生文件选择器不可用，请输入文件路径。');
        return await picker.request('pick_file', {}, signal);
      }
      if (operation === 'resolve_path') {
        const selected = await inspectSourcePath(args.path, signal), actual = await realpath(selected.absolutePath);
        for (const source of scope.sources) {
          let root: string; try { root = await sourceRoot(source, signal); } catch { continue; }
          const relative = path.relative(root, actual), same = relative === '', inside = same || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
          if (source.type === 'file' ? same : inside) return { status: 'OK', resourceId: resourceId(source.id, source.type === 'file' ? '' : relative.replaceAll('\\', '/')), path: selected.absolutePath };
        }
        return { status: 'REGISTRATION_REQUIRED', path: selected.absolutePath, message: '文件尚未登记到当前型号。登记后原位引用，不移动原文件。' };
      }
      if (operation === 'locate') { access.checkReferences(scope, args); return await library.native.locate(String(args.resourceId), true, signal); }
      if (operation === 'register_resource') return JSON.parse(JSON.stringify(await service.registerResource(args, signal)));
      if (operation === 'api') return JSON.parse(JSON.stringify(await service.forModel(String(args.method), args, signal)));
      throw new RuntimeFailure('METHOD_NOT_FOUND', '未知遥测界面操作。');
    } catch (error) { return runtimeErrorResult(error, signal); }
  }
}
export function apply(ctx: Context) { ctx.plugin(TelemetryGateway); }
