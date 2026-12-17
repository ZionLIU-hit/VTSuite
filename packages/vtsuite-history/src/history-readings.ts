import { formatPlotState } from '../../vtsuite-telemetry-ui/src/plot-callout.js';

type Reading = { raw?: unknown; engineering?: unknown; display?: unknown; enumText?: unknown };

export function historyEnum(sample: Reading) {
  const display = String(sample.display ?? '').trim();
  const state = String(sample.enumText ?? '').trim() ||
    (display !== String(sample.engineering ?? '').trim() && display !== String(sample.raw ?? '').trim() ? display : '');
  return state || undefined;
}

export function historyStateText(sample: Reading) {
  return formatPlotState(sample.raw, sample.engineering, historyEnum(sample));
}

export function historyReading(sample: Reading, mode: 'raw' | 'engineering' | 'both' | 'decoded') {
  const state = historyStateText(sample);
  if (state) return state;
  const raw = String(sample.raw ?? '').trim();
  const decoded = String(sample.engineering ?? '').trim() || String(sample.display ?? '').trim();
  if (mode === 'both' && raw && decoded) return raw + ' / ' + decoded;
  return (mode === 'raw' ? raw || decoded : decoded || raw) || '无值';
}

export function historyTelemetryId(referenceId: unknown, sampleId: unknown, variableId: string) {
  return String(referenceId ?? '').trim() || String(sampleId ?? '').trim() || variableId;
}
