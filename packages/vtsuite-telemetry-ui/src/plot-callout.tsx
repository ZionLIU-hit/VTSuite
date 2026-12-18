import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';

const useIsomorphicLayoutEffect = typeof document === 'undefined' ? useEffect : useLayoutEffect;
type PlotPoint2D = { x: number; y: number };
type SampleLeaderProps = { seriesId: string; color: string; anchor: PlotPoint2D };

export function PlotSampleLeader({ seriesId, color, anchor, x, y, width, height }: SampleLeaderProps & {
  x: number; y: number; width: number; height: number;
}) {
  // Intersect the ray from the card centre to the sample with the card edge.
  const cx = x + width / 2, cy = y + height / 2;
  const dx = anchor.x - cx, dy = anchor.y - cy;
  const ratio = Math.max(Math.abs(dx) / (width / 2), Math.abs(dy) / (height / 2));
  if (!(ratio > 1)) return null;
  return <g data-sample-leader={seriesId} pointerEvents="none" aria-hidden="true">
    <line x1={anchor.x} y1={anchor.y} x2={cx + dx / ratio} y2={cy + dy / ratio}
      stroke={color} strokeWidth="1.25" vectorEffect="non-scaling-stroke" />
    <circle cx={anchor.x} cy={anchor.y} r="3.5" fill={color} stroke="#fff" strokeWidth="1.25" />
  </g>;
}

export function PlotPointCallout({ seriesId, color, anchor, containerW, containerH, offsetX = 0, offsetY = 0, ...card }:
  SampleLeaderProps & React.HTMLAttributes<HTMLDivElement> & {
    containerW: number; containerH: number; offsetX?: number; offsetY?: number;
  }) {
  const ref = useRef<HTMLDivElement>(null);
  const [{ width, height }, setSize] = useState({ width: 224, height: 74 });
  useIsomorphicLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = () => setSize(size => node.offsetWidth === size.width && node.offsetHeight === size.height
      ? size : { width: node.offsetWidth, height: node.offsetHeight });
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const baseX = anchor.x + 14 + width > containerW - 8 ? anchor.x - width - 14 : anchor.x + 14;
  const left = Math.max(8, Math.min(baseX + offsetX, containerW - width - 8));
  const top = Math.max(8, Math.min(anchor.y - 18 + offsetY, containerH - height - 8));
  return <>
    <svg className="vh-callout-leader" aria-hidden="true">
      <PlotSampleLeader seriesId={seriesId} color={color} anchor={anchor} x={left} y={top} width={width} height={height} />
    </svg>
    <div ref={ref} {...card} style={{ left, top }} />
  </>;
}

function compactEngineeringReading(match: RegExpExecArray): string | undefined {
  const [, sign = '', integer = '', decimal = '', exponentText = '0'] = match;
  const exponent = Number(exponentText);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 400) return undefined;
  const digits = integer + decimal;
  const point = integer.length + exponent;
  const whole = (point <= 0 ? '0' : digits.slice(0, point).padEnd(point, '0')).replace(/^0+(?=\d)/, '');
  const fraction = point < 0 ? '0'.repeat(-point) + digits : digits.slice(point);
  // Keep six decimal places in ordinary values. For a smaller nonzero
  // value, retain its first six significant digits rather than showing zero.
  const firstNonzero = fraction.search(/[1-9]/);
  const places = whole === '0' && firstNonzero >= 6 ? firstNonzero + 6 : 6;
  if (fraction.length <= places || Number(fraction[places]) < 5) {
    const displayFraction = fraction.slice(0, places).replace(/0+$/, '');
    return sign + whole + (displayFraction ? '.' + displayFraction : '');
  }
  const rounded = (BigInt(whole + fraction.slice(0, places)) + 1n).toString().padStart(places + 1, '0');
  const displayFraction = rounded.slice(-places).replace(/0+$/, '');
  return sign + rounded.slice(0, -places) + (displayFraction ? '.' + displayFraction : '');
}

/** Same state convention as VTM PlotValueFormat::observationValue, even in raw mode. */
export function formatPlotState(raw: unknown, engineering: unknown, stateText: unknown): string | undefined {
  const state = String(stateText ?? '').trim().replace(/\s+/g, ' ');
  if (!state) return undefined;
  const code = String(raw ?? '').trim() || String(engineering ?? '').trim();
  return code && state !== code ? `${code}（${state}）` : state;
}

export function formatCalloutValue(rawText: string, maxChars = 20, preserveRaw = false): { display: string; full: string; truncated: boolean } {
  const full = String(rawText ?? '');
  if (!full) return { display: '', full: '', truncated: false };
  const prefix = full.startsWith('≈ ') ? '≈ ' : '';
  const core = prefix ? full.slice(prefix.length) : full;
  const numeric = /^([+-]?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(core);
  if (numeric) {
    if (preserveRaw || (numeric[3] === undefined && numeric[4] === undefined))
      return { display: full, full, truncated: false };
    const compact = compactEngineeringReading(numeric);
    if (compact !== undefined) {
      const display = `${prefix}${compact}`;
      return { display, full, truncated: display !== full };
    }
  }
  if (preserveRaw || (core.includes('（') && core.endsWith('）')) || /^0x[\da-f]+$/i.test(core)) return { display: full, full, truncated: false };
  if (full.length > maxChars) {
    return { display: `${full.slice(0, Math.max(1, maxChars - 1))}…`, full, truncated: true };
  }
  return { display: full, full, truncated: false };
}

export function formatCompactCalloutText(name: string, telemetryId: string | undefined, timeText: string, valueText: string, unit?: string): string {
  const cleanId = telemetryId && telemetryId !== name ? telemetryId : '';
  const head = cleanId ? `${name} (${cleanId})` : name;
  const cleanUnit = unit && unit.toLocaleLowerCase() !== 'code' ? unit : '';
  const valueLine = cleanUnit ? `${valueText} ${cleanUnit}` : valueText;
  return `${head}\n${timeText}\n${valueLine}`;
}

export interface PlotCalloutInfo {
  color: string;
  name: string;
  telemetryId?: string;
  unit?: string;
  timeText: string;
  valueText: string;
  fullValueText: string;
  valueTruncated: boolean;
  paired?: string[];
  pairedIds?: string[];
  referenceValue?: string;
}

export function PlotCalloutContent(info: PlotCalloutInfo) {
  return <>
    <div className="vh-callout-head">
      <span className="vh-callout-swatch" style={{ background: info.color }}/>
      <span className="vh-callout-name" title={info.name}>{info.name}</span>
      {info.telemetryId && info.telemetryId !== info.name && <span className="vh-callout-id" title={info.telemetryId}>{info.telemetryId}</span>}
    </div>
    <div className="vh-callout-time">{info.timeText}</div>
    {info.paired ? <div className="vh-callout-paired">
      {info.paired.map((value, index) => {
        const reading = formatCalloutValue(value);
        return <div className="vh-callout-paired-row" key={index}>
          <span>{'XYZ'[index]}{info.pairedIds?.[index] && ' · ' + info.pairedIds[index]}</span><strong title={reading.full}>{reading.display}</strong>
        </div>;
      })}
    </div> : <div className="vh-callout-value" title={info.valueTruncated ? '精确值：' + info.fullValueText : undefined}>
      <span>{info.valueText}</span>
      {info.unit && <small className="vh-callout-unit">{info.unit}</small>}
      {info.referenceValue && <small>参考 {info.referenceValue}</small>}
    </div>}
  </>;
}
