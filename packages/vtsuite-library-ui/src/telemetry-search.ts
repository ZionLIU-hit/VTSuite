import { createContext, useContext, useEffect, useState } from 'react';
import type { VTSuiteWorkbench } from './workbench.js';

type Search = NonNullable<VTSuiteWorkbench['telemetrySelection']>['search'];
export const TelemetrySearch = createContext<Search>(undefined);

export function useTelemetrySearch(query: string, local: Record<string, any>[]) {
  const search = useContext(TelemetrySearch);
  const [response, setResponse] = useState<{ search: Search; term: string; rows: Record<string, any>[]; error?: string }>();
  const term = query.trim();
  useEffect(() => {
    setResponse(undefined);
    if (!search || !term) return;
    let current = true;
    const timer = setTimeout(() => {
      search(term).then(rows => {
        if (current) setResponse({ search, term, rows });
      }, error => {
        if (current) setResponse({ search, term, rows: [], error: error instanceof Error ? error.message : '遥测搜索失败' });
      });
    }, 180);
    return () => { current = false; clearTimeout(timer); };
  }, [search, term]);
  if (!search || !term) return { rows: local, pending: false, error: undefined, search };
  const result = response?.term === term && response.search === search ? response : undefined;
  return { rows: result?.rows ?? [], pending: !result, error: result?.error, search };
}
