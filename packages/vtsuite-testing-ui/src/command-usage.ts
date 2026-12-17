import { useEffect, useState } from 'react';
import { recentCommandKeys } from './drawer-folders.js';

// Persist references only. Resolve their names, parameters and routes from the
// active model each time the panel opens, never from the stored history.
const storageKey = (model: string) => 'vtsuite.testing.recent-commands.v1.' + model;

export function readRecentCommands(model: string): string[] {
  if (!model || typeof window === 'undefined') return [];
  try {
    const data: unknown = JSON.parse(window.localStorage.getItem(storageKey(model)) ?? '[]');
    if (Array.isArray(data)) return [...new Set<string>(data.filter(value => typeof value === 'string' && value))].slice(0, 10);
  } catch { /* A corrupt entry or unavailable browser storage does not prevent editing. */ }
  return [];
}

export function useRecentCommands(model: string) {
  const [recent, setRecent] = useState(() => readRecentCommands(model));
  useEffect(() => {
    setRecent(readRecentCommands(model));
    const sync = (event: StorageEvent) => {
      if (event.key === storageKey(model) || event.key === null) setRecent(readRecentCommands(model));
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [model]);

  function remember(keys: string[]) {
    if (!model || !keys.length) return;
    const next = recentCommandKeys(recent, keys);
    setRecent(next);
    try { window.localStorage.setItem(storageKey(model), JSON.stringify(next)); }
    catch { /* Continue with session-only history. */ }
  }
  return { recent, remember };
}
