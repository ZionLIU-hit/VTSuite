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
