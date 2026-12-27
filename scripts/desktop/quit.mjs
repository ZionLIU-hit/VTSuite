// The shell must keep the Host alive until the renderer actually closes.
// Electron's normal beforeunload protection remains the last word.
export function createQuitHandler({ dialog, current, stopped, confirmTasks, close }) {
  let pending;
  async function decide() {
    if (!await confirmTasks() || stopped()) return;
    const window = current();
    if (window && !window.isDestroyed() && window.webContents.getURL().startsWith('dsh-app://app/')) {
      const run = expression => window.webContents.executeJavaScript(expression);
      const pages = await run('window.vtsuiteQuit?.inspect()');
      if (pages?.length) {
        if (window.isMinimized()) window.restore();
        window.show();
        window.focus();
        const { response } = await dialog.showMessageBox(window, {
          type: 'question', title: '退出 VTSuite', noLink: true,
          message: '有 ' + pages.length + ' 个遥测页面尚未保存，是否保存后退出？',
          detail: pages.slice(0, 8).join('\n') + (pages.length > 8 ? '\n…' : '') +
            '\n\n保存会将页面写入对应型号。放弃会丢弃临时页及未保存的修改。',
          buttons: ['保存并退出', '放弃并退出', '取消'], defaultId: 0, cancelId: 2,
        });
        if (response !== 0 && response !== 1) return;
        if (stopped() || current() !== window) return;
        await run(response === 0 ? 'window.vtsuiteQuit.finish("save")' : 'window.vtsuiteQuit.finish("discard")');
      }
    }
    if (!stopped() && current() === window) close(window);
  }
  return function requestQuit() {
    if (stopped()) return;
    pending ??= decide().catch(async error => {
      const window = current();
      if (!window || window.isDestroyed()) return;
      window.show();
      await dialog.showMessageBox(window, {
        type: 'error', title: 'VTSuite', message: '未能完成退出，工作台已保留。',
        detail: error.message, buttons: ['返回工作台'],
      });
    }).finally(() => { pending = undefined; });
    return pending;
  };
}
