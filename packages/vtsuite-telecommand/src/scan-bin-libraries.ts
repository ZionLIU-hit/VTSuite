import { resourceId, sourceRoot } from '../../vtsuite-library/src/search/resources.js';
import type { NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import type { TelecommandService } from './service.js';

export async function scanBinLibraries(scope: NativeModelScope, service: Pick<TelecommandService, 'forModel'>, signal: AbortSignal) {
  const errors: string[] = [];
  let scanned = 0, skipped = 0;
  const roots = scope.sources.filter(source => source.type === 'directory' && source.resourceKind === 'command_library');
  for (const root of roots) {
    signal.throwIfAborted();
    try {
      await sourceRoot(root, signal);
      const result = await service.forModel('tc.bin.workset.openDirectory',
        { modelId: scope.modelId, resourceId: resourceId(root.id, '') }, signal);
      if (result.status !== 'OK') throw new Error(String(result.message ?? result.status));
      scanned++;
      skipped += Number(result.skippedUnindexed ?? 0);
    } catch (error) {
      signal.throwIfAborted();
      errors.push(`${root.absolutePath}：${(error as Error).message}`);
    }
  }
  return { status: 'OK', scanned, skipped, errors };
}
