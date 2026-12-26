import type { ReportVariable } from '../../vtsuite-core/src/report/report-types.js';
import type { HistoryResult } from './remote.js';

export type Column = ReportVariable & {id: string; recordingId: string; referenceSourceId?: string; isState?: boolean};
export type Request = (operation: string, args: Record<string, unknown>) => Promise<HistoryResult>;

export async function resolveColumn(request: Request, directory: string, recordingId: string, variable: ReportVariable) {
  const keyword = variable.telemetryId.trim();
  if (!keyword) throw new Error('查询变量缺少遥测 ID。');
  let offset = 0;
  const matches: Column[] = [];
  for (;;) {
    const result = await request('variables.list', {
      directory, recordingId, useRecordingProtocol: true, keyword, offset, limit: 500,
    });
    for (const candidate of (result.variables ?? result.items ?? []) as Column[]) {
      if (candidate.recordingId !== recordingId) throw new Error('遥测目录与本次录制不符。');
      if (candidate.id !== keyword && candidate.telemetryId !== keyword) continue;
      if (variable.sourceId && variable.sourceId !== candidate.referenceSourceId) continue;
      if (variable.packetId && variable.packetId !== candidate.packetId) continue;
      matches.push(candidate);
    }
    if (result.nextOffset == null) break;
    if (!Number.isSafeInteger(result.nextOffset) || result.nextOffset <= offset) throw new Error('遥测目录分页无效。');
    offset = result.nextOffset;
  }
  if (!matches.length) throw new Error('录制协议中未找到遥测 ' + keyword + '，请核对来源和分包。');
  if (matches.length !== 1) throw new Error('录制协议中遥测 ' + keyword + ' 有多个匹配项，请指定来源和分包。');
  return matches[0];
}
