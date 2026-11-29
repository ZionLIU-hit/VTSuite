function Resolve-VTSuiteDsh {
  param([string]$Command, [string]$ProfileDirectory, [switch]$Interactive)

  $relativeCli = 'resources\runtime\cli\bin\dsh.cmd'
  $candidates = if ($Command) {
    @($Command)
  } else {
    $remembered = Join-Path $ProfileDirectory 'vtsuite-dsh-command.txt'
    if (Test-Path -LiteralPath $remembered) { (Get-Content -LiteralPath $remembered -Raw -Encoding UTF8).Trim() }
    foreach ($process in (Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)) {
      if ($process.Path) { $process.Path }
    }
    foreach ($registry in @(
      'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
      'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*'
    )) {
      foreach ($app in (Get-ItemProperty $registry -ErrorAction SilentlyContinue)) {
        if ($app.DisplayName -eq 'DeepSeek Harness' -and $app.InstallLocation) { $app.InstallLocation }
      }
    }
    foreach ($folder in @(
      (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness'),
      (Join-Path $env:ProgramFiles 'DeepSeek Harness')
    )) { $folder }
    foreach ($drive in (Get-PSDrive -PSProvider FileSystem)) {
      Join-Path $drive.Root 'DSH'
    }
    'dsh'
  }

  foreach ($candidate in ($candidates | Select-Object -Unique)) {
    $cli = if (Test-Path -LiteralPath $candidate -PathType Container) {
      Join-Path $candidate $relativeCli
    } elseif ([IO.Path]::GetFileName($candidate) -eq 'DeepSeek Harness.exe') {
      Join-Path (Split-Path -Parent $candidate) $relativeCli
    } else { $candidate }
    $resolved = Get-Command $cli -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($resolved) { return $resolved.Source }
  }

  if ($Command) { throw "Cannot find the specified DSH launcher: $Command" }
  if ($Interactive) {
    Add-Type -AssemblyName System.Windows.Forms
    $picker = New-Object System.Windows.Forms.OpenFileDialog
    try {
      $picker.Title = 'Select DeepSeek Harness.exe or dsh.cmd'
      $picker.Filter = 'DSH launcher (DeepSeek Harness.exe;dsh.cmd)|DeepSeek Harness.exe;dsh.cmd'
      if ($picker.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
        return Resolve-VTSuiteDsh -Command $picker.FileName -ProfileDirectory $ProfileDirectory
      }
    } finally {
      $picker.Dispose()
    }
    throw 'No DSH launcher was selected.'
  }
  throw 'DeepSeek Harness was not found. Use the double-click launcher to select it, or pass -DshCommand.'
}
