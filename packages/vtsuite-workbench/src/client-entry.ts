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
    let controller: AbortController | undefined;
    let mounted: string | undefined;
    let online = false, incompatible = false;
    const reason = '工作台组件配置已变更，请重新打开 VTSuite。';
    let retry: ReturnType<typeof setTimeout> | undefined;
    const start = async (signal: AbortSignal) => {
      if (signal.aborted) return;
      try {
        const reply = await library.request('workbench.features', {}, signal);
        if (signal.aborted) return;
        if (!reply.ok || reply.value?.status !== 'OK' || !Array.isArray(reply.value.disabled)) {
          throw new Error(reply.error?.message ?? '无法取得工作台组件配置。');
        }
        const features = JSON.stringify([...new Set(reply.value.disabled)].sort());
        online = true;
        if (mounted === undefined) {
          mounted = features;
          // Cordis may still be waiting for layout or remote contracts on
          // reconnect. Gate the controller before it reads its first snapshot.
          ctx.plugin(workspace, {
            disabled: reply.value.disabled,
            initializeLibrary(library: Context['vtsuiteWorkbench']['library']) {
              if (incompatible) library.freeze(reason);
              else if (!online) library.connectionChanged(false);
            },
          });
        } else {
          const current = ctx.get('vtsuiteWorkbench')?.library;
          incompatible ||= mounted !== features;
          if (incompatible) current?.freeze(reason);
          else await current?.connectionChanged(true);
        }
      } catch (error) {
        if (signal.aborted) return;
        console.error('[VTSuite] 工作台配置读取失败，稍后重试。', error);
        retry = setTimeout(() => void start(signal), 3000);
      }
    };
    const changed = () => {
      online = false;
      controller?.abort();
      clearTimeout(retry);
      if (mounted !== undefined) ctx.get('vtsuiteWorkbench')?.library.connectionChanged(false);
      if (generation.getSnapshot() === undefined) return;
      controller = new AbortController();
      void start(controller.signal);
    };
    const unsubscribe = generation.subscribe(changed);
    changed();
    return () => { controller?.abort(); clearTimeout(retry); unsubscribe(); };
  });
}
