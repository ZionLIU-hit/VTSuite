export function nsToLocalInput(ns?: string, fallback = new Date()) {
  const date = ns && /^-?\d+$/.test(ns) ? new Date(Number(BigInt(ns) / 1_000_000n)) : fallback;
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function formatReceiveTime(timeNs: string, fractionDigits: 3 | 9 = 9) {
  if (!/^-?\d+$/.test(timeNs)) return timeNs;
  const nanoseconds = BigInt(timeNs);
  const remainder = (nanoseconds % 1_000_000_000n + 1_000_000_000n) % 1_000_000_000n;
  const date = nsToLocalInput(String(nanoseconds - remainder)).replace('T', ' ');
  return date + '.' + String(remainder).padStart(9, '0').slice(0, fractionDigits);
}
