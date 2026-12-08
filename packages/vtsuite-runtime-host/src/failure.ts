export class RuntimeFailure extends Error {
  constructor(readonly code: string, message: string, readonly detail?: unknown) { super(message); }
}
