import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';

export interface WinFormsSaveDialogEnvironment {
  initialDirectory: string;
  filename: string;
  ownerPid: number;
}
export interface WinFormsSaveDialogRequest extends WinFormsSaveDialogEnvironment {
  signal: AbortSignal;
}
export type WinFormsSaveDialogRunner = (script: string, env: Record<string, string>, signal: AbortSignal) => Promise<{ stdout: string }>;

export function buildWinFormsOwnerTypeScript() {
  return String.raw`$ownerType = @'
using System;
using System.Windows.Forms;
public sealed class DshExternalWindow : IWin32Window {
  private readonly IntPtr handle;
  public DshExternalWindow(IntPtr value) { handle = value; }
  public IntPtr Handle { get { return handle; } }
}
'@
Add-Type -TypeDefinition $ownerType -ReferencedAssemblies @('System.Windows.Forms')`;
}

/** Static PowerShell source: all data is passed through the child environment, never interpolated into code. */
export function buildWinFormsSaveDialogScript() {
  return String.raw`[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new()
Add-Type -AssemblyName System.Windows.Forms
${buildWinFormsOwnerTypeScript()}
$picker = New-Object System.Windows.Forms.SaveFileDialog
$picker.Title = '导出状态监视数据'
$picker.Filter = 'JSON (*.json)|*.json|JSON Lines (*.jsonl)|*.jsonl|所有文件 (*.*)|*.*'
$picker.AddExtension = $false
$picker.OverwritePrompt = $false
$picker.InitialDirectory = $env:VTSUITE_PICK_SAVE_DIR
$picker.FileName = $env:VTSUITE_PICK_SAVE_NAME
$ownerProcess = $null
$fallbackOwner = $null
try {
  $ownerHandle = [IntPtr]::Zero
  try {
    $ownerProcess = [System.Diagnostics.Process]::GetProcessById([int]$env:VTSUITE_PICK_OWNER_PID)
    $ownerHandle = $ownerProcess.MainWindowHandle
  } catch { $ownerHandle = [IntPtr]::Zero }
  if ($ownerHandle -ne [IntPtr]::Zero) {
    $dialogOwner = [DshExternalWindow]::new($ownerHandle)
  } else {
    $fallbackOwner = New-Object System.Windows.Forms.Form
    $fallbackOwner.TopMost = $true
    $fallbackOwner.ShowInTaskbar = $false
    $fallbackOwner.Opacity = 0
    $fallbackOwner.Show()
    $dialogOwner = $fallbackOwner
  }
  if ($picker.ShowDialog($dialogOwner) -eq [System.Windows.Forms.DialogResult]::OK) {
    [Console]::Write($picker.FileName)
  }
} finally {
  $picker.Dispose()
  if ($fallbackOwner) { $fallbackOwner.Dispose() }
  if ($ownerProcess) { $ownerProcess.Dispose() }
}`;
}

export function winFormsSaveDialogEnvironment(request: WinFormsSaveDialogEnvironment): Record<string, string> {
  return {
    VTSUITE_PICK_SAVE_DIR: request.initialDirectory,
    VTSUITE_PICK_SAVE_NAME: request.filename,
    VTSUITE_PICK_OWNER_PID: String(request.ownerPid),
  };
}

const runPowerShell: WinFormsSaveDialogRunner = async (script, env, signal) => {
  const result = await promisify(execFile)('powershell.exe', ['-NoProfile', '-STA', '-Command', script], {
    windowsHide: true, signal, encoding: 'utf8', env: { ...process.env, ...env },
  });
  return { stdout: result.stdout };
};

export async function runWinFormsSaveDialog(request: WinFormsSaveDialogRequest, run: WinFormsSaveDialogRunner = runPowerShell) {
  let output: { stdout: string };
  try { output = await run(buildWinFormsSaveDialogScript(), winFormsSaveDialogEnvironment(request), request.signal); }
  catch (error) {
    if (request.signal.aborted) throw error;
    throw new RuntimeFailure('SAVE_PICKER_FAILED', '无法打开保存对话框，请重试或检查Desktop窗口。');
  }
  const selected = output.stdout.trim();
  return selected || null;
}
