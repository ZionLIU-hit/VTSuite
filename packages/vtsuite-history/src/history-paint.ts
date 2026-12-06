/** Electron may report a visible document while its native window is minimized
 * or occluded. Test the renderer separately from the query and its data timeout. */
export function watchHistoryPaint(view: Pick<Window, 'requestAnimationFrame' | 'cancelAnimationFrame' | 'setTimeout' | 'clearTimeout'>,
                                  stalled: (reason: Error) => void) {
  let frame = 0;
  const timer = view.setTimeout(() => {
    view.cancelAnimationFrame(frame);
    stalled(new Error('历史界面未收到绘制帧。请显示当前 DSH 窗口，窗口恢复后沿用原 queryId 继续。'));
  }, 3_000);
  frame = view.requestAnimationFrame(() => {
    frame = view.requestAnimationFrame(() => view.clearTimeout(timer));
  });
  return () => { view.cancelAnimationFrame(frame); view.clearTimeout(timer); };
}
