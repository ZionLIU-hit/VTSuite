import test from 'node:test';
import assert from 'node:assert/strict';
import { watchHistoryPaint } from '../packages/vtsuite-history/src/history-paint.js';

test('Agent render acknowledgement distinguishes a paused renderer from an ongoing query', () => {
  let next = 0;
  const frames = new Map<number, FrameRequestCallback>();
  const timers = new Map<number, () => void>();
  const view = {
    requestAnimationFrame(callback: FrameRequestCallback) { frames.set(++next, callback); return next; },
    cancelAnimationFrame(id: number) { frames.delete(id); },
    setTimeout(handler: TimerHandler) { timers.set(++next, handler as () => void); return next; },
    clearTimeout(id?: number) { if (id !== undefined) timers.delete(id); },
  };
  const errors: Error[] = [];
  const stop = watchHistoryPaint(view, error => errors.push(error));
  for (let i = 0; i < 2; i++) {
    const [id, frame] = [...frames][0]!;
    frames.delete(id); frame(i * 16);
  }
  assert.equal(timers.size, 0);
  assert.equal(errors.length, 0);
  stop();
  const cancel = watchHistoryPaint(view, error => errors.push(error));
  const timer = [...timers.values()][0]!;
  timer();
  assert.equal(frames.size, 0);
  assert.match(errors[0]!.message, /显示当前 DSH 窗口/);
  cancel();
  assert.equal(timers.size, 0);
});
