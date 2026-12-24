import { eventHistoryPayload, offersHistory } from './event-history.js';
import { isSend, presentEvent } from './presentation.js';
import { verdictDetails } from './verdict.js';
import type { EventRequest, VTSuiteEvent } from './types.js';

type Row = Record<string,unknown>;
const text = (...values:unknown[]) => values.find((v):v is string=>typeof v==='string' && !!v.trim())?.trim();
const written = (e:VTSuiteEvent) => e.type==='tc.send.udpWritten' && e.status==='LOCAL_UDP_WRITTEN';
const maxNs = 9223372036854775807n;

function instant(event:VTSuiteEvent) {
  // Use the same precedence as eventTimeMs without dropping sub-millisecond data.
  if (isSend(event)) {
    const sent = String(event.details?.sentAtNs ?? '');
    if (/^\d{16,19}$/.test(sent)) return BigInt(sent);
  }
  const verdict = verdictDetails(event);
  for (const stamp of [verdict?.observed_at_utc,verdict?.occurred_at_utc,verdict?.timestampUtc,event.timestampUtc]) {
    if (typeof stamp !== 'string') continue;
    const ms=Date.parse(stamp);
    if (!Number.isFinite(ms)) continue;
    const fraction=/\.(\d{4,9})(?:Z|[+-]\d\d:?\d\d)?$/i.exec(stamp)?.[1];
    return BigInt(ms)*1000000n + BigInt(fraction?.padEnd(9,'0').slice(3) || 0);
  }
}

export function canMultiHistory(event:VTSuiteEvent):boolean {
  if (!offersHistory(event) || (isSend(event) && !written(event))) return false;
  const ns=instant(event);
  return ns!=null && ns>=0n && ns<maxNs;
}

function recording(items:Row[]) {
  let recordingId:string|undefined, databasePath:string|undefined;
  const pathKey=(path:string)=>path.replaceAll('\\','/').replace(/\/+$/,'').toLowerCase();
  const result:Row={};
  for (const item of items) {
    const context=item.recordingContext as Row | undefined;
    if (!context || typeof context!=='object' || Array.isArray(context)) continue;
    const id=text(context.recordingId,context.recording_id,context.sessionId,context.session_id);
    const path=text(context.databasePath,context.database_path);
    if ((id && recordingId && id!==recordingId) || (path && databasePath && pathKey(path)!==pathKey(databasePath)))
      throw Error('所选记录关联了不同的录制数据库，请按同一录制分别查询。');
    recordingId ??= id;
    databasePath ??= path;
    Object.assign(result,context);
  }
  if (recordingId) result.recordingId=recordingId;
  if (databasePath) result.databasePath=databasePath;
  return Object.keys(result).length ? result : undefined;
}

async function commands(request:EventRequest,modelId:string,selected:VTSuiteEvent[],start:bigint,end:bigint,signal?:AbortSignal) {
  const found=new Map<string,{time:bigint; name:string; seq:number}>();
  const seen=new Set<string>();
  function add(event:VTSuiteEvent) {
    if (event.modelId!==modelId || !written(event)) return;
    const time=instant(event);
    if (time==null || time<start || time>end) return;
    const id=text(event.requestId,event.details?.requestId);
    const key=id ? 'request:'+id : 'event:'+event.eventId;
    if (found.has(key) || seen.has(event.eventId)) return;
    seen.add(event.eventId);
    const name=text(event.details?.commandName) ?? text(presentEvent(event).name) ?? '未命名指令';
    found.set(key,{time,name,seq:event.seq});
  }
  selected.forEach(add);
  // Never use the list filters, display boundary or timestampUtc range. Physical
  // sends can be journalled after the selected end. Older hosts ignore the
  // sent-time filter, so verify every marker and follow their sequence cursor.
  let after=0;
  for (;;) {
    signal?.throwIfAborted();
    const page=await request('query',{modelId,category:'send',status:'LOCAL_UDP_WRITTEN',includeCleared:true,
      sentFromNs:String(start),sentToNs:String(end),latest:false,after,limit:200},signal);
    signal?.throwIfAborted();
    if (page.status!=='OK') throw Error(page.message || '无法读取所选时段的发令记录。');
    if (!Array.isArray(page.events)) throw Error('发令记录返回不完整，请重试。');
    page.events.forEach(add);
    if (!page.hasMore) break;
    const next=page.cursor ?? page.events.at(-1)?.seq;
    if (next==null || !Number.isSafeInteger(next) || next<=after || !page.events.length)
      throw Error('发令记录分页异常，请重新查询。');
    after=next;
  }
  return [...found.values()].sort((a,b)=>a.time<b.time?-1:a.time>b.time?1:a.seq-b.seq)
    .map(({time,name})=>({timeNs:String(time),name}));
}

export async function multiHistoryPayload(request:EventRequest,modelId:string,selected:VTSuiteEvent[],
  signal?:AbortSignal):Promise<Row> {
  signal?.throwIfAborted();
  if (!modelId || !selected.length) throw Error('请先选择要查询的记录。');
  if (selected.some(e=>e.modelId!==modelId)) throw Error('只能同时查询同一型号的记录。');
  const rows=selected.map(event=>{
    if (!canMultiHistory(event)) throw Error('所选记录缺少有效时间或没有成功发令，请重新选择。');
    const item=eventHistoryPayload(event);
    if (!item) throw Error('记录缺少有效时间，无法定位历史数据。');
    return {time:instant(event)!,item};
  }).sort((a,b)=>a.time<b.time?-1:a.time>b.time?1:0);
  const start=rows[0].time,end=rows[rows.length-1].time;
  const context=recording(rows.map(r=>r.item));
  const runId=rows[0].item.runId;
  const variables=new Map<string,Row>();
  for (const {item} of rows) {
    for (const v of (item.evidence as {criteria:Row[]}).criteria) {
      const key=JSON.stringify([v.sourceId || '',v.packetId || '',v.telemetryId]);
      const prior=variables.get(key);
      if (!prior || prior.name===prior.telemetryId) variables.set(key,v);
    }
  }
  const commandMarkers=await commands(request,modelId,selected,start,end,signal);
  signal?.throwIfAborted();
  return {
    modelId,multiRecord:true,rule_name:'运行记录 · '+selected.length+' 条',
    ...(runId && rows.every(r=>r.item.runId===runId) ? {runId} : {}),
    ...(context ? {recordingContext:context} : {}),
    occurred_at_utc:rows[0].item.occurred_at_utc,receiveNs:String(start),beforeNs:String(start),
    intervalEndNs:String(end),afterNs:String(end+1n),commandMarkers,
    evidence:{criteria:[...variables.values()]},...(!variables.size ? {timeOnly:true} : {}),
  };
}
