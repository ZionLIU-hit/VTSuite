/** Every GUI entry that prepares a send must use the same ownership gate. */
export function preparesSend(method: unknown) {
  return method === 'tc.send.prepare' || method === 'tc.command.send'
    || method === 'tc.bin.send' || method === 'tc.artifact.send';
}
