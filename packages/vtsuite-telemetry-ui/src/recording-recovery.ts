import type { LibraryController } from '../../vtsuite-library-ui/src/client.js';
import type { TmCall } from './remote.js';

type Catalog = Pick<LibraryController, 'getSnapshot' | 'subscribe' | 'refresh'>;

/** Follow the selected model even if the telemetry panel is closed. No scans in live polling. */
export function watchRecordingRecovery(library: Catalog, call: TmCall) {
  let selection = '';
  let pending: AbortController | undefined;
  const sync = () => {
    const { selectedId, sources, loading } = library.getSnapshot();
    if (loading) return;
    const directories = sources.filter(source => source.modelId === selectedId && source.type === 'directory'
      && source.category === '试验数据' && source.exists).map(source => [source.id, source.absolutePath]);
    const key = selectedId && directories.length ? JSON.stringify([selectedId, directories]) : '';
    if (key === selection) return;
    selection = key;
    pending?.abort();
    if (!key) return;
    pending = new AbortController();
    const { signal } = pending;
    void call('recover_recordings', { modelId: selectedId }, signal).then(async result => {
      if (!signal.aborted && result.status === 'OK' && (result.removed > 0 || result.unlocked > 0)
        && library.getSnapshot().selectedId === selectedId) await library.refresh();
    }).catch(() => {
      // Recovery is best effort. Model selection or next startup retries an unavailable Runtime.
    });
  };
  const unsubscribe = library.subscribe(sync);
  sync();
  return () => { unsubscribe(); pending?.abort(); };
}
