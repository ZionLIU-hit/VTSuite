import test from 'node:test';
import assert from 'node:assert/strict';
import { TelecommandController } from '../packages/vtsuite-telecommand-ui/src/controller.js';

test('successful operation notices float for three seconds, clear on navigation, and leave errors available', async () => {
  const originalWindow = (globalThis as any).window;
  (globalThis as any).window = { innerWidth: 1280 };
  const library = { subscribe: () => () => {}, getSnapshot: () => ({ selectedId: 'migration-model' }) };
  const controller = new TelecommandController(library as any, async () => ({ status: 'OK' }) as any);
  try {
    controller.patch({ error: '需要继续处理的错误', notice: '协议库已保存' });
    assert.equal(controller.getSnapshot().notice, '协议库已保存');
    await new Promise(resolve => setTimeout(resolve, 3100));
    assert.equal(controller.getSnapshot().notice, '');
    assert.equal(controller.getSnapshot().error, '需要继续处理的错误');
    controller.patch({ notice: 'BIN 已打开' });
    controller.patch({ page: 'generate' });
    assert.equal(controller.getSnapshot().notice, '');
  } finally {
    await controller.dispose();
    if (originalWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = originalWindow;
  }
});
