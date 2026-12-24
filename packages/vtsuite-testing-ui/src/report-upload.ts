import type { ReportExport } from '../../vtsuite-library-ui/src/report-types.js';

type Request = (method: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
export type ReportReceipt = {
  path: string; warnings?: string[]; sha256: string; backupPath?: string; xlsxPath?: string; imagesPath?: string;
};

/** Transfer the selection separately from each image, without sending a multi-MB RPC frame. */
export async function exportReport(request: Request, input: ReportExport): Promise<ReportReceipt> {
  const images: string[] = [];
  const metadata = JSON.stringify({ ...input, runs: input.runs.map(run => ({
    // Computation metadata belongs to the local renderer only. The upload
    // carries the rendered PNG and the original report fields.
    ...run, items: run.items.map(({ calculations, directVariables, rawVariables, extraFigures, ...item }) => ({
      ...item, png: item.selected && item.plot && item.png ? images.push(item.png) : undefined,
      extraFigures: item.selected && item.plot && item.png && extraFigures?.length
        ? extraFigures.map(fig => ({...fig, png:images.push(fig.png)})) : undefined,
    })),
  })) });
  const { uploadId } = await request('test.report.begin', {});
  let sequence = 0;
  try {
    for (let file = 0; file <= images.length; file++) {
      const data = file ? images[file - 1] : metadata;
      for (let offset = 0; offset < data.length;) {
        let end = Math.min(offset + (file ? 262144 : 65536), data.length);
        if (!file && end < data.length && /[\ud800-\udbff]/.test(data[end - 1])) end--;
        await request('test.report.chunk', { uploadId, sequence: sequence++, file, data: data.slice(offset, end) });
        offset = end;
      }
    }
    return await request('test.report.finish', { uploadId, sequence }) as ReportReceipt;
  } catch (error) {
    await request('test.report.cancel', { uploadId }).catch(() => {});
    throw error;
  }
}
