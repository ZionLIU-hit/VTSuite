import type { Context } from '@deepseek-ai/cordis';
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client';
import { libraryRemote } from '../../vtsuite-library-ui/src/remote.js';
import * as workspace from './client.js';

export const name = 'vtsuite-workbench';
export const inject = ['remote', 'connection'];

type LibraryRemote = {
  request(operation: string, args: object, signal: AbortSignal): Promise<{
    ok: boolean; value?: { status: string; disabled?: string[] }; error?: { message?: string };
  }>;
};

export async function apply(ctx: Context) {
  await ctx.remote.$mount(libraryRemote);
  const library = ctx.get('remote.vtsuiteLibrary') as LibraryRemote;
  const { generation } = ctx.get('connection') as ConnectionHandle;
  // DSH starts transport after loading client plugins. Never await a Host RPC
  // inside the loader. Reconnects must not replace already-open drafts.
  ctx.effect(() => {
    const controller = new AbortController();
    let starting = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const start = async () => {
      if (starting || controller.signal.aborted || generation.getSnapshot() === undefined) return;
      starting = true;
      try {
        const reply = await library.request('workbench.features', {}, controller.signal);
        if (controller.signal.aborted) return;
        if (!reply.ok || reply.value?.status !== 'OK' || !Array.isArray(reply.value.disabled)) {
          throw new Error(reply.error?.message ?? '无法取得工作台组件配置。');
        }
        unsubscribe();
        // A failed child is reported by Cordis. Never retry a partial UI mount.
        ctx.plugin(workspace, { disabled: reply.value.disabled });
      } catch (error) {
        if (controller.signal.aborted) return;
        console.error('[VTSuite] 工作台配置读取失败，稍后重试。', error);
        starting = false;
        clearTimeout(retry);
        retry = setTimeout(start, 3000);
      }
    };
    const unsubscribe = generation.subscribe(start);
    void start();
    return () => { controller.abort(); clearTimeout(retry); unsubscribe(); };
  });
}
