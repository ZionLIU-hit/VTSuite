import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FigureTool } from '../packages/vtsuite-history/src/figure-tools.js';
import { captureHistoryFigurePng, isFigureCopyShortcut } from '../packages/vtsuite-history/src/history-figure-copy.js';

test('Ctrl/Cmd+C targets the focused plot or its selected tab without overriding existing selections and editors', () => {
  const markup = renderToStaticMarkup(React.createElement(FigureTool, { icon: 'copy', label: '复制图像', onClick() {} }));
  assert.match(markup, /aria-keyshortcuts="Control\+C Meta\+C"/);
  assert.match(markup, /复制整个图窗/);
  let selection = '';
  const figure = { getAttribute: () => 'current', querySelector: () => null };
  const grid = {
    closest: () => figure, contains: (node: { inGrid: boolean }) => node.inGrid,
    ownerDocument: { getSelection: () => selection },
  } as unknown as HTMLElement;
  const panel = { closest: () => null, inGrid: true };
  const tab = (id: string) => ({ closest: (selector: string) =>
    selector.startsWith('[role="tab"]') ? { getAttribute: () => id } : null });
  const check = (change = {}) => isFigureCopyShortcut({ key: 'c', ctrlKey: true, target: panel, ...change } as unknown as KeyboardEvent, grid);
  assert.equal(check(), true);
  assert.equal(check({ key: 'C', ctrlKey: false, metaKey: true }), true);
  assert.equal(check({ target: tab('current') }), true);
  assert.equal(check({ target: tab('other') }), false);
  assert.equal(check({ target: { ...panel, inGrid: false } }), false);
  for (const key of ['input', 'textarea', 'select', 'table', '.vh-table-wrap', '[role="textbox"]'])
    assert.equal(check({ target: { ...panel, closest: (selector: string) => selector.includes(key) ? {} : null } }), false);
  assert.equal(check({ target: { ...panel, isContentEditable: true } }), false);
  for (const other of [{ key: 'v' }, { ctrlKey: false }, { shiftKey: true }, { altKey: true },
    { repeat: true }, { isComposing: true }, { defaultPrevented: true }]) assert.equal(check(other), false);
  selection = 'selected text';
  assert.equal(check(), false);
});

test('figure copy paints every SVG, title, legend and pinned label onto one PNG, preserving grid offsets and empty slots', async t => {
  const positions: number[][] = [], labels: string[] = [], canvases: { width: number; height: number }[] = [];
  const noop = () => {};
  const context = {
    scale: noop, save: noop, restore: noop, rect: noop, beginPath: noop, roundRect: noop, stroke: noop,
    clip: noop, resetTransform: noop, strokeRect: noop, fill: noop, fillRect: noop,
    translate: (...args: number[]) => assert.deepEqual(args, [-100, -50]),
    drawImage: (source: unknown, ...args: number[]) => { if (canvases.includes(source as HTMLCanvasElement)) positions.push(args); },
    fillText: (label: string) => labels.push(label),
  };
  const globals = {
    document: { createElement: () => {
      const canvas = { width: 0, height: 0, getContext: () => context,
        toBlob: (done: (blob: Blob) => void, type: string) => done(new Blob(['grid'], { type })) };
      canvases.push(canvas);
      return canvas;
    } },
    Image: class { onload = noop; set src(_: string) { queueMicrotask(() => this.onload()); } },
    XMLSerializer: class { serializeToString() { return '<svg />'; } },
    getComputedStyle: () => ({ getPropertyValue: () => '#fafafa' }),
  };
  for (const [name, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => { if (old) Object.defineProperty(globalThis, name, old); else Reflect.deleteProperty(globalThis, name); });
  }
  const bounds = (left: number, top: number, width: number, height: number) => () => ({ left, top, width, height });
  const panels = [0, 1, 2, 3].map(index => {
    const left = 108 + index % 2 * 208, top = 58 + Math.floor(index / 2) * 128;
    const label = (textContent: string) => ({ textContent, getBoundingClientRect: bounds(left, top, 80, 18),
      classList: { contains: () => false }, querySelector: () => null });
    const legend = { getBoundingClientRect: bounds(left, top, 80, 18), querySelector: () => null,
      querySelectorAll: () => [label('legend-' + index)] };
    const svg = { getBoundingClientRect: bounds(left, top + 20, 200, 100), querySelectorAll: () => [],
      cloneNode: () => ({ setAttribute: noop, querySelectorAll: () => [] }),
      closest: () => ({ querySelector: () => legend }) };
    const card = { getBoundingClientRect: bounds(left, top, 80, 18), querySelectorAll: () => [label('pinned-' + index)] };
    return { getBoundingClientRect: bounds(left, top, 200, 120),
      querySelector: (selector: string) => selector.includes('title') ? label('title-' + index) : index === 1 ? null : svg,
      querySelectorAll: (selector: string) => selector.includes('callout,') && index === 3 ? [card] : [] };
  });
  const grid = { getBoundingClientRect: bounds(100, 50, 424, 264), scrollWidth: 424, scrollHeight: 264,
    scrollLeft: 0, scrollTop: 0, querySelectorAll: () => panels, querySelector: () => true } as unknown as HTMLElement;
  const png = await captureHistoryFigurePng(grid);
  assert.equal(png.type, 'image/png');
  assert.deepEqual([canvases[0]!.width, canvases[0]!.height], [848, 528]);
  assert.deepEqual(positions, [[108, 78, 200, 100], [108, 206, 200, 100], [316, 206, 200, 100]]);
  assert.deepEqual(labels.sort(), ['legend-0', 'legend-2', 'legend-3', 'pinned-3', 'title-0', 'title-1', 'title-2', 'title-3']);
});
