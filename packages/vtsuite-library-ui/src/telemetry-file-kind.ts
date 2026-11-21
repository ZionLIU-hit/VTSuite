import { readFile, stat } from 'node:fs/promises';

export type TelemetryFileKind = 'set' | 'protocol' | 'external';

export class TelemetryFileKinds {
  private readonly json = new Map<string, { size: number; modified: number; changed: number; kind?: TelemetryFileKind }>();

  async read(file: string): Promise<TelemetryFileKind | undefined> {
    if (!/\.json$/i.test(file)) return /\.(xml|lzp|docx|xls)$/i.test(file) ? 'external' : undefined;
    try {
      const { size, mtimeMs, ctimeMs } = await stat(file);
      if (size > 64 * 1024 * 1024) return;
      const cached = this.json.get(file);
      if (cached?.size === size && cached.modified === mtimeMs && cached.changed === ctimeMs) return cached.kind;
      let kind: TelemetryFileKind | undefined;
      try {
        const content = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
        if (content?.documentType === 'vtm.protocol-set') {
          if (Array.isArray(content.sources)) kind = 'set';
        } else if (Array.isArray(content?.telemetry)) kind = 'protocol';
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
      this.json.set(file, { size, modified: mtimeMs, changed: ctimeMs, kind });
      return kind;
    } catch {
      this.json.delete(file);
      return;
    }
  }
}
