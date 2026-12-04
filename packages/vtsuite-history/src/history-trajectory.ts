import type { SeriesLinePattern } from '../../vtsuite-telemetry-ui/src/plot-model.js';

/** One VTM XYZ trajectory bound to the columns in a frozen history query. */
export interface HistoryTrajectory {
  id: string;
  xId: string;
  yId: string;
  zId: string;
  xValueMode?: 'raw' | 'decoded';
  yValueMode?: 'raw' | 'decoded';
  zValueMode?: 'raw' | 'decoded';
  label?: string;
  color?: string;
  visible?: boolean;
  lineWidth?: number;
  linePattern?: SeriesLinePattern;
}
