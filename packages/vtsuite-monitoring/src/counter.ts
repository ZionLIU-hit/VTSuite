import type { IncrementMode } from '../../vtsuite-core/src/testing/counter.js';
export type { IncrementMode };

// Only the editor uses the suffixed choices. All three persist as counter_increment.
export const counterChoices: [string, string][] = [
  ['counter_increment:any', '计数增加'],
  ['counter_increment:none', '计数不增加'],
  ['counter_increment', '精确增加 N'],
];

export function modeForChoice(choice: string): IncrementMode | undefined {
  if (choice === 'counter_increment:any') return 'any';
  if (choice === 'counter_increment:none') return 'none';
  if (choice === 'counter_increment') return 'exact';
}

export function counterChoice(mode: unknown): string {
  return mode === 'any' || mode === 'none' ? 'counter_increment:' + mode : 'counter_increment';
}

export function counterSummary(mode: unknown, count: unknown): string {
  if (mode === 'any') return '计数增加';
  if (mode === 'none') return '计数不增加';
  return '计数增加 ' + String(count);
}

// The runtime supplies a delta from the baseline, not the current raw count.
export function sampleText(c: Record<string, unknown>, fallback = '计算值', showRequirement = false): string {
  const value = c.actual_display ?? c.actual_value;
  if (value == null) return '';
  const name = String(c.telemetry_id || c.telemetry_name || fallback);
  if (c.op !== 'counter_increment') return name + '=' + value;
  const requirement = showRequirement ? '（' + counterSummary(c.increment_mode, c.increment ?? c.counter_increment ?? 1) + '）' : '';
  return 'Δ' + name + '=' + value + requirement;
}
