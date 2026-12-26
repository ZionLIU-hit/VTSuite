import type { Json } from './model.js';

type Reader = () => Promise<Json>;
type Subscriber = { delay: number; read: Reader; notify(reply: Json): void; failed(reason: unknown): void };
type Entry = { subscribers: Set<Subscriber>; promise?: Promise<Json>; timer?: ReturnType<typeof setTimeout>; started: number };

// Each mounted shell owns one coordinator. Only read-only status requests
// participate. No reply is reused after its in-flight request has settled.
export class StatusReads {
  private entries = new Map<string, Entry>();
  private entry(key: string) {
    let item = this.entries.get(key);
    if (!item) {
      item = { subscribers: new Set(), started: 0 };
      this.entries.set(key, item);
    }
    return item;
  }

  private schedule(key: string, item: Entry) {
    if (this.entries.get(key) !== item) return;
    clearTimeout(item.timer);
    if (item.promise) return;
    if (!item.subscribers.size) {
      this.entries.delete(key);
      return;
    }
    const delay = Math.min(...Array.from(item.subscribers, s => s.delay));
    item.timer = setTimeout(() => {
      const first = item.subscribers.values().next().value;
      if (first) void this.read(key, first.read).catch(() => {});
    }, Math.max(0, item.started + delay - Date.now()));
  }

  read(key: string, read: Reader) {
    const item = this.entry(key);
    if (item.promise) return item.promise;
    clearTimeout(item.timer);
    item.started = Date.now();
    const pending = item.promise = read();
    const finish = (send: (s: Subscriber) => void) => {
      if (this.entries.get(key) !== item) return;
      item.promise = undefined;
      try {
        for (const subscriber of [...item.subscribers]) {
          if (item.subscribers.has(subscriber)) send(subscriber);
        }
      } finally { this.schedule(key, item); }
    };
    void pending.then(value => finish(s => s.notify(value)), error => finish(s => s.failed(error)));
    return pending;
  }

  subscribe(key: string, subscription: Subscriber) {
    const item = this.entry(key);
    item.subscribers.add(subscription);
    if (!item.promise && !item.timer) void this.read(key, subscription.read).catch(() => {});
    else this.schedule(key, item);
    return () => {
      item.subscribers.delete(subscription);
      this.schedule(key,item);
    };
  }

  watched(key: string) { return !!this.entries.get(key)?.subscribers.size; }
}

const coordinators = new WeakMap<object, StatusReads>();
export function statusReads(owner: object) {
  let reads = coordinators.get(owner);
  if (!reads) coordinators.set(owner, reads = new StatusReads());
  return reads;
}
