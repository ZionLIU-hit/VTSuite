import { formatPlotState } from '../../vtsuite-telemetry-ui/src/plot-callout.js';

type Reading = {
  raw?: unknown;
  raw_value?: unknown;
  engineering?: unknown;
  engineering_value?: unknown;
  display?: unknown;
  display_value?: unknown;
  enumText?: unknown;
  enum_text?: unknown;
};

export function historyEnum(sample: Reading) {
  const display = String(sample.display ?? sample.display_value ?? '').trim();
  const engineering = String(sample.engineering ?? sample.engineering_value ?? '').trim();
  const raw = String(sample.raw ?? sample.raw_value ?? '').trim();
  const state = String(sample.enumText ?? sample.enum_text ?? '').trim() ||
    (display && display !== engineering && display !== raw ? display : '');
  return state || undefined;
}

export function historyStateText(sample: Reading) {
  const raw = sample.raw ?? sample.raw_value;
  const engineering = sample.engineering ?? sample.engineering_value;
  const state = historyEnum(sample);
  if (!state) return undefined;
  const code = String(engineering ?? '').trim() || String(raw ?? '').trim();
  if (code && (state.startsWith(`${code}（`) || state.startsWith(`${code} (`) || state.startsWith(`${code}(`))) {
    return state;
  }
  return formatPlotState(raw, engineering, state);
}

export function historyDecodedText(sample: Reading) {
  const raw = sample.raw ?? sample.raw_value;
  const engineering = sample.engineering ?? sample.engineering_value;
  const state = historyEnum(sample);
  if (state) {
    const code = String(engineering ?? '').trim() || String(raw ?? '').trim();
    if (!code || state === code || state.includes(`（${code}）`) || state.includes(`(${code})`)) {
      return state;
    }
    return `${state}（${code}）`;
  }
  const value = engineering ?? sample.display ?? sample.display_value;
  return value == null ? '' : String(value);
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
