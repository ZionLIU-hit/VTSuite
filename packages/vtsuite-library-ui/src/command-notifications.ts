// Only invalidate local lists. Windows must re-read the model through the host.
const topic = 'vtsuite:tc-workset-change';
type Kind = 'protocol' | 'bins' | 'routes' | 'firmware';
export function notifyCommandChange(modelId: string, kind: Kind) {
  if (typeof window === 'undefined' || !window.BroadcastChannel) return;
  const channel = new BroadcastChannel(topic);
  channel.postMessage({ modelId, kind });
  channel.close();
}

export function watchCommandChanges(modelId: string, changed: (kind: Kind) => void) {
  if (typeof window === 'undefined' || !window.BroadcastChannel) return;
  const channel = new BroadcastChannel(topic);
  channel.onmessage = ({ data }) => {
    if (data?.modelId === modelId && (data.kind === 'protocol' || data.kind === 'bins' || data.kind === 'routes' || data.kind === 'firmware')) changed(data.kind);
  };
  return () => channel.close();
}
