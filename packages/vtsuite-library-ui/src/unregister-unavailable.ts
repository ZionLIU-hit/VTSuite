import type { CatalogService } from '../../vtsuite-library/src/catalog/catalog.js';
import { sourceRoot } from '../../vtsuite-library/src/search/resources.js';
import { checkSignal, errorResult, fail } from '../../vtsuite-library/src/types.js';

type Candidate = { id: string; absolutePath: string; type: 'file' | 'directory' };

// Only operate on the entries shown in the confirmation dialog, even if the
// catalog was updated by a different window before the user confirmed.
export async function unregisterUnavailable(catalog: CatalogService, args: Record<string, unknown>,
    signal: AbortSignal, currentModel?: () => string) {
  const { modelId, entries } = args;
  if (typeof modelId !== 'string' || !modelId.trim() || !Array.isArray(entries) || !entries.length)
    fail('INVALID_ARGUMENT', '请选择当前型号下不可访问的登记。');
  const requested = new Map<string, Candidate>();
  for (const row of entries) {
    if (!row || typeof row.id !== 'string' || !row.id.trim() || requested.has(row.id) ||
        typeof row.absolutePath !== 'string' || !row.absolutePath.trim() ||
        (row.type !== 'directory' && row.type !== 'file'))
      fail('INVALID_ARGUMENT', '登记清单无效或重复，请刷新资料后重试。');
    requested.set(row.id, { id: row.id, absolutePath: row.absolutePath, type: row.type });
  }
  const checkModel = () => {
    checkSignal(signal);
    if (currentModel && currentModel() !== modelId) fail('MODEL_CHANGED', '当前型号已变更，请重新确认。');
  };
  return catalog.change(signal, async data => {
    checkModel();
    if (!data.models.some(model => model.id === modelId)) fail('NOT_FOUND', '型号不存在。');
    const remove = new Set<string>();
    for (const source of data.sources) {
      const entry = requested.get(source.id);
      if (!entry) continue;
      if (source.modelId !== modelId) fail('MODEL_SCOPE_DENIED', '不能跨型号取消登记。');
      if (source.absolutePath !== entry.absolutePath || source.type !== entry.type) continue;
      try {
        await sourceRoot(source, signal);
      } catch (error) {
        checkSignal(signal);
        const status = errorResult(error).status;
        if (status === 'SOURCE_MISSING' || status === 'PERMISSION_DENIED' || status === 'OUTSIDE_REGISTERED_SCOPE')
          remove.add(source.id);
      }
    }
    checkModel();
    data.sources = data.sources.filter(source => !remove.has(source.id));
    const removed = remove.size, skipped = requested.size - removed;
    return { status: 'OK', removed, skipped,
      message: '已取消 ' + removed + ' 项登记。' + (skipped ? '另有 ' + skipped + ' 项状态变化或无法核实，已跳过。' : '') };
  });
}
