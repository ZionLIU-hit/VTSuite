import React from 'react';
export function SatelliteMark({ size = 22 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" aria-hidden="true"><path d="M9 8h6v8H9zM2 9h7v6H2zM15 9h7v6h-7M5.5 9v6M18.5 9v6M12 4v4M10 4h4M12 16v4"/></svg>;
}
export function SidebarMark() {
  return <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/></svg>;
}
export function TelemetryMark({ size = 24 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="2.5" y="4" width="19" height="15" rx="2"/><path d="M5 12h3l2-5 3 10 2.5-7 1.5 2h2M9 22h6M12 19v3"/></svg>;
}

const featureGlyphs = {
  telecommand: <path d="M21 3 13.4 21 10 14 3 10.6 21 3ZM21 3 10 14" />,
  telemetry: <path d="M2 12h4l3-7 4 14 3-9 2 2h4" />,
  monitoring: <path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6Zm7 0 2 2 4-4" />,
  history: <path d="M3 11a9 9 0 1 1 2.5 7M3 5v6h6m3-4v5l3 2" />,
  testing: <>
    <path d="M8 5H6a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2" />
    <rect x="8" y="2.5" width="8" height="5" rx="1.5" />
    <path d="m7.5 12 1.5 1.5 2.5-2.5m2.5 1.5h3m-9 5h3m3 0h3" />
  </>,
  running: <>
    <path d="M5.5 6.5v4m0 3v4m5.5-12.5h9m-9 14h9" />
    <circle cx="5.5" cy="5" r="1.5" />
    <circle cx="5.5" cy="12" r="1.5" />
    <circle cx="5.5" cy="19" r="1.5" />
    <path d="m12.5 8.5 6.5 3.5-6.5 3.5Z" fill="currentColor" stroke="none" />
  </>,
};

export function FeatureMark({ kind, size = 24, receiving, statusTone, statusLabel }: {
  kind: keyof typeof featureGlyphs; size?: number; receiving?: boolean;
  statusTone?: 'good' | 'bad'; statusLabel?: string;
}) {
  const tone = statusTone ?? (kind === 'telemetry' && typeof receiving === 'boolean' ? (receiving ? 'good' : 'bad') : undefined);
  const label = statusLabel ?? (kind === 'telemetry' && typeof receiving === 'boolean'
    ? (receiving ? '遥测接收中' : '遥测接收已停止') : undefined);
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
    role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
    {label && <title>{label}</title>}
    {featureGlyphs[kind]}
    {tone && <circle cx="20" cy="19.5" r="3.3" stroke="var(--dsw-alias-bg-base, #fff)" strokeWidth="1.2"
      fill={tone === 'good' ? '#16b572' : '#e45151'}/>}
  </svg>;
}
