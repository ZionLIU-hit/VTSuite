type RecordValue = Record<string, unknown>;
type Read = (method: 'test.run.snapshot' | 'test.record.list' | 'test.record.get', params: RecordValue) => Promise<RecordValue>;

// The event store records a run ID, but older start/end events have no
// specification name. Resolve the frozen name, never a current draft or queue.
export async function readRunNames(modelId: string, input: unknown, signal: AbortSignal, read: Read) {
  if (!Array.isArray(input) || input.length > 32 || input.some(id => typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(id)))
    throw new Error('运行编号无效。');
  const missing = new Set<string>(input);
  const names: { runId: string; name: string }[] = [];
  const accept = (value: unknown, expected?: string) => {
    if (!value || typeof value !== 'object') return;
    const { modelId: owner, runId, name } = value as RecordValue;
    if (owner !== modelId || typeof runId !== 'string' || (expected && expected !== runId)
        || typeof name !== 'string' || !name.trim() || !missing.delete(runId)) return;
    names.push({ runId, name: name.trim() });
  };
  const lookup = async (method: Parameters<Read>[0], args: RecordValue) => {
    signal.throwIfAborted();
    try {
      const page = await read(method, args);
      signal.throwIfAborted();
      if (page.status === 'OK') return page;
    } catch { signal.throwIfAborted(); } // Unavailable archives must not hide other runs.
  };
  if (missing.size) {
    const live = await lookup('test.run.snapshot', {});
    if (Array.isArray(live?.runs)) for (const run of live.runs) accept(run);
  }
  // Batch recent historical runs. For sparse or older pages, look up only
  // the requested IDs instead of scanning all archived test evidence.
  if (missing.size >= 4) {
    const archive = await lookup('test.record.list', { offset: 0, limit: 32 });
    if (Array.isArray(archive?.records)) for (const run of archive.records) accept(run);
  }
  for (const runId of missing) {
    const record = await lookup('test.record.get', { runId, limit: 1 });
    accept(record?.summary, runId);
  }
  return { status: 'OK', modelId, names };
}
