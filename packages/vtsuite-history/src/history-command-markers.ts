export type HistoryCommandMarker = {timeNs:string; name:string};
type VisibleCommand = HistoryCommandMarker & {index:number; fraction:number};
type CommandLabel = {left:number; width:number; lane:number; commands:Array<VisibleCommand & {x:number}>};

// Keep the numbers of the original command list across zoom and panel windows.
// Query windows are half-open and must be compared before converting to seconds.
export function visibleCommands(markers: readonly HistoryCommandMarker[], from: bigint, to: bigint,
  range: [number,number]): VisibleCommand[] {
  const [min,max] = range;
  if (from >= to || !(min < max)) return [];
  const result: VisibleCommand[] = [];
  markers.forEach((marker, i) => {
    if (!/^\d{1,19}$/.test(marker.timeNs)) return;
    const time = BigInt(marker.timeNs);
    if (time < from || time >= to) return;
    const seconds = Number(time - from) / 1e9;
    if (seconds < min || seconds > max) return;
    result.push({...marker, index:i+1, fraction:(seconds-min)/(max-min)});
  });
  return result;
}

// Reserve at most 1–3 rows, keeping short subplots useful. The exact pixel
// anchors are calculated after the chart measures its left and right axes.
export function commandLanes(commands: VisibleCommand[], width: number, height: number) {
  const limit = height < 260 ? 1 : height < 360 ? 2 : 3;
  let lanes = 0, first = 0;
  for (const [index, command] of commands.entries()) {
    while (first < index && (command.fraction - commands[first]!.fraction) * width >= 220) first++;
    lanes = Math.max(lanes, index - first + 1);
    if (lanes === limit) return limit;
  }
  return lanes;
}

export function layoutCommandMarkers(commands: VisibleCommand[], lanes: number, plotWidth: number,
  left: number, right: number): CommandLabel[] {
  if (!lanes || !commands.length) return [];
  const points = commands.map(command => ({...command,x:left+command.fraction*(right-left)}));
  const columns = Math.max(1, Math.floor((plotWidth-2)/174));
  const dense = points.length > columns*lanes;
  const groups: (typeof points)[] = [];
  if (dense) {
    // Only combine neighbours in the same part of the time axis. Preserve
    // the first and last names of each cluster when we have three lanes.
    const buckets = Array.from({length:columns}, (): typeof points => []);
    for (const point of points) buckets[Math.min(columns-1,Math.floor(point.x*columns/plotWidth))]!.push(point);
    for (const bucket of buckets) {
      if (bucket.length <= lanes) groups.push(...bucket.map(point => [point]));
      else if (lanes === 1) groups.push(bucket);
      else if (lanes === 2) groups.push([bucket[0]!],bucket.slice(1));
      else groups.push([bucket[0]!],bucket.slice(1,-1),[bucket.at(-1)!]);
    }
  } else groups.push(...points.map(point => [point]));
  const width = Math.min(212,(plotWidth-2)/Math.ceil(groups.length/lanes)-6);
  const next = Array<number>(lanes).fill(4);
  return groups.map((group,i) => {
    const lane = i%lanes;
    const center = (group[0]!.x + group.at(-1)!.x)/2;
    // Leave room for every later label on this row, including the last
    // command at the right boundary. A local greedy fit would merge it.
    const remaining = Math.floor((groups.length-1-i)/lanes);
    const end = plotWidth-4-width-remaining*(width+6);
    const start = Math.max(next[lane]!,Math.min(center-width/2,end));
    next[lane] = start + width + 6;
    return {left:start,width,lane,commands:group};
  });
}
