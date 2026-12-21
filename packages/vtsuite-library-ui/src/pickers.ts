export function pickDesktopFile(accept?: string): Promise<string | null> | undefined {
  const bridge = (globalThis as unknown as { __DSH_HOST_PATHS__?: { pathFor(file: File): string } }).__DSH_HOST_PATHS__;
  if (!bridge) return;
  return new Promise((resolve, reject) => {
    // Desktop's official webUtils bridge supplies the real local path. No file
    // content is read, uploaded or registered until the operator saves the form.
    const picker = document.createElement('input'); picker.type = 'file';
    if (accept) picker.accept = accept;
    picker.oncancel = () => resolve(null);
    picker.onchange = () => {
      try { const file = picker.files?.[0]; const selected = file ? bridge.pathFor(file) : null; if (file && !selected) throw new Error('Desktop 未返回真实文件路径，请手动输入。'); resolve(selected); }
      catch (error) { reject(error); }
    };
    picker.click();
  });
}
