// Protocol and saved drafts use integer milliseconds; only the UI edits seconds.
export function formatSeconds(milliseconds: unknown): string {
  const ms = typeof milliseconds === 'string' && milliseconds.trim() ? Number(milliseconds) : milliseconds;
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  return String(ms / 1000);
}

export function formatDuration(milliseconds: unknown): string {
  const value = formatSeconds(milliseconds);
  return value === '—' ? value : value + ' s';
}

export function formatRelativeTime(milliseconds: number): string {
  return (milliseconds < 0 ? '−' : '+') + formatDuration(Math.abs(milliseconds));
}

export function parseSeconds(text: string, minimumMs = 0): number | undefined {
  // Parse the decimal as digits so e.g. 1.001 s maps exactly to 1001 ms.
  const match = /^([+-]?)(\d*)(?:\.(\d{0,3}))?$/.exec(text.trim());
  if (!match || (!match[2] && !match[3])) return;
  const ms = Number((match[2] || '0') + (match[3] ?? '').padEnd(3, '0')) * (match[1] === '-' ? -1 : 1);
  return Number.isSafeInteger(ms) && ms >= minimumMs ? ms || 0 : undefined;
}
