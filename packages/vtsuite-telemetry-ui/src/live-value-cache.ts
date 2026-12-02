import type { Definition } from './controller.js';

export type LiveValue = Definition;
export type ValueCacheContext = { resourceId: string; protocolVersion: string };

export function valueContextKey(context: ValueCacheContext): string {
  return JSON.stringify([context.resourceId, context.protocolVersion]);
}

export function valueSequence(value: LiveValue): bigint {
  try {
    const sequence = BigInt(String(value.updateSequence ?? '0'));
    return sequence < 0n ? 0n : sequence;
  } catch {
    return 0n;
  }
}

function fingerprint(value: LiveValue): string {
  return JSON.stringify(value);
}

/** Current values are independent of the immutable display definitions. */
export class LiveValueCache {
  private readonly entries = new Map<string, LiveValue>();
  private context = '';
  private hitCount = 0;
  private missCount = 0;

  constructor(readonly capacity = 12000) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new Error('Live-value cache capacity must be positive.');
  }

  use(context: ValueCacheContext): boolean {
    const next = valueContextKey(context);
    if (next === this.context) return false;
    this.context = next;
    this.entries.clear();
    return true;
  }

  clear() {
    this.context = '';
    this.entries.clear();
    this.resetMetrics();
  }

  get(key: string): LiveValue | undefined {
    const value = this.entries.get(key);
    if (!value) {
      this.missCount++;
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, value);
    this.hitCount++;
    return value;
  }

  peek(key: string): LiveValue | undefined {
    return this.entries.get(key);
  }

  needsRefresh(key: string): boolean {
    const value = this.peek(key);
    return !value || !value.hasData || !value.hasValidSample;
  }

  set(key: string, value: LiveValue): { changed: boolean; evicted?: string } {
    const previous = this.entries.get(key);
    if (previous) {
      const oldSequence = valueSequence(previous);
      const newSequence = valueSequence(value);
      const sameStream = String(previous.streamEpoch ?? '') === String(value.streamEpoch ?? '');
      if (sameStream && newSequence < oldSequence) return { changed: false };
      if (newSequence === oldSequence && fingerprint(previous) === fingerprint(value)) return { changed: false };
      this.entries.delete(key);
    }
    this.entries.set(key, value);
    let evicted: string | undefined;
    while (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next().value!;
      this.entries.delete(oldest);
      evicted = oldest;
    }
    return { changed: true, evicted };
  }

  deleteExcept(keep: ReadonlySet<string>) {
    for (const key of this.entries.keys()) if (!keep.has(key)) this.entries.delete(key);
  }

  snapshot(): Record<string, LiveValue> {
    return Object.fromEntries(this.entries);
  }

  get size() { return this.entries.size; }
  get metrics() { return { cacheHits: this.hitCount, cacheMisses: this.missCount, cacheSize: this.entries.size }; }
  resetMetrics() { this.hitCount = 0; this.missCount = 0; }
}

export function boundedValueSnapshot(values: ReadonlyMap<string, LiveValue>, capacity = 12000) {
  const output: Record<string, LiveValue> = {};
  const start = Math.max(0, values.size - capacity);
  let index = 0;
  for (const [key, value] of values) if (index++ >= start) output[key] = value;
  return output;
}

export interface CurrentValueHint {
  identity: Definition;
  updateSequence: string;
  quality: string;
  hasData: boolean;
  streamEpoch: string;
}

export function currentValueHint(identity: Definition, value: LiveValue | undefined): CurrentValueHint | undefined {
  if (!value) return undefined;
  return {
    identity,
    updateSequence: String(value.updateSequence ?? '0'),
    quality: String(value.quality ?? 'UNKNOWN'),
    hasData: value.hasData === true,
    streamEpoch: String(value.streamEpoch ?? ''),
  };
}
