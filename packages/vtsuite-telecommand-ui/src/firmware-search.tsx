import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ClearSearch } from '../../vtsuite-library-ui/src/search-highlight.js';
import type { TcState, TelecommandController } from './controller.js';

type Firmware = Pick<TcState, 'modelId' | 'firmwareId' | 'firmwareInfo' | 'firmwareParseRevision'>;
type Client = Pick<TelecommandController, 'api'> & { getSnapshot(): Firmware };
type Page = { query: string; offset: number; symbols: Record<string, any>[]; total: number; nextOffset?: number };
type CachedPage = Pick<Page, 'query' | 'nextOffset'>;
type Handlers = { clear(): void; page(value: Page): void; status(loading: boolean, error?: string): void };

export function firmwareSearchKey(state: Firmware) {
  return JSON.stringify([state.modelId, state.firmwareId, state.firmwareInfo?.version, state.firmwareParseRevision]);
}

// Keep a single pending timer/request per editor. The server may return fewer
// than 100 symbols to meet its response size limit, so follow its cursor.
export function createFirmwareSearch(client: Client, state: Firmware, initial: CachedPage | undefined, handlers: Handlers) {
  const key = firmwareSearchKey(state), version = state.firmwareInfo?.version;
  let query = initial?.query ?? '', composing = false;
  let cursor = query ? initial?.nextOffset : 0;
  let busy = false, failure: string | undefined;
  const status = (loading: boolean, error?: string) => {
    if (busy === loading && failure === error) return;
    busy = loading; failure = error;
    handlers.status(loading, error);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let request: AbortController | undefined;
  const cancel = () => {
    clearTimeout(timer);
    request?.abort();
    request = undefined;
  };
  const submit = async (offset = 0) => {
    if (!query || !state.firmwareId || request || composing || offset !== cursor
      || key !== firmwareSearchKey(client.getSnapshot())) return;
    clearTimeout(timer);
    const abort = request = new AbortController();
    const current = () => request === abort && !abort.signal.aborted && key === firmwareSearchKey(client.getSnapshot());
    status(true);
    try {
      const result = await client.api('tc.symbol.search', {
        firmwareResourceId: state.firmwareId, ...(version ? { firmwareVersion: version } : {}),
        query, offset, limit: 100,
      }, state.modelId, abort.signal);
      if (!current()) return;
      if (result.firmwareResourceId !== state.firmwareId || (version && result.firmwareVersion !== version))
        throw new Error('固件已变化，请重新解析。');
      if (!Array.isArray(result.symbols) || (result.offset != null && result.offset !== offset) ||
          (result.nextOffset != null && (!Number.isInteger(result.nextOffset) || result.nextOffset <= offset)))
        throw new Error('固件符号分页结果无效，请重试。');
      handlers.page({ query, offset, symbols: result.symbols, total: result.total ?? 0, nextOffset: result.nextOffset ?? undefined });
      cursor = result.nextOffset ?? undefined;
      status(false);
    } catch (error) {
      if (current()) status(false, error instanceof Error ? error.message : String(error));
    } finally {
      if (request === abort) request = undefined;
    }
  };
  const edit = (raw: string, ime = false) => {
    const text = raw.trim();
    if (text === query && composing === ime) return;
    cancel();
    composing = ime;
    if (text !== query) {
      if (cursor !== 0) handlers.clear();
      query = text;
      cursor = 0;
    }
    const pending = !!query && !!state.firmwareId && cursor === 0;
    status(pending);
    if (pending && !composing) timer = setTimeout(() => void submit(), 350);
  };
  return { edit, submit, cancel, initial: initial?.query ?? '', key };
}

export function useFirmwareSearch(controller: TelecommandController, state: TcState, initial: CachedPage | undefined,
  handlers: Pick<Handlers, 'clear' | 'page'>) {
  const actions = useRef(handlers);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  useLayoutEffect(() => { actions.current = handlers; });
  const key = firmwareSearchKey(state);
  const search = useMemo(() => createFirmwareSearch(controller, state, initial, {
    clear: () => actions.current.clear(),
    page: page => actions.current.page(page),
    status: (busy, message) => { setLoading(busy); setError(message ?? ''); },
  }), [controller, key]);
  useLayoutEffect(() => {
    setLoading(false); setError('');
    return search.cancel;
  }, [search]);
  return { search, loading, error };
}

// Keep unfinished keystrokes local so an operation grid with hundreds of rows
// doesn't re-render on every key. Only committed queries drive highlighting.
export function FirmwareSearchField({ search, label, disabled }: {
  search: ReturnType<typeof createFirmwareSearch>; label: string; disabled?: boolean;
}) {
  const [value, setValue] = useState(search.initial);
  const ime = useRef(false);
  const edit = (text: string) => { setValue(text); search.edit(text, ime.current); };
  return <>
    <input type="search" aria-label={label} placeholder="搜索变量名、成员名或类型" title="多个关键词用空格分隔"
      disabled={disabled} value={value} onChange={event => edit(event.currentTarget.value)}
      onCompositionStart={event => { ime.current = true; search.edit(event.currentTarget.value, true); }}
      onCompositionEnd={event => { ime.current = false; edit(event.currentTarget.value); }}
      onKeyDown={event => {
        if (event.key !== 'Enter' || ime.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        void search.submit();
      }}/>
    <ClearSearch value={value} onClear={() => { ime.current = false; edit(''); }}/>
  </>;
}
