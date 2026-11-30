param(
  [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9_-]*$')][string[]]$Profile = @('desktop', 'vtsuite-runtime-telecommand-dev'),
  [string]$CatalogPath,
  [switch]$Interactive
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'VTSuiteCatalogPatch.ps1')
$dshDataRoot = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$profiles = @($Profile | Select-Object -Unique)
if ($profiles.Count -lt 2) { throw '请至少指定两个 DSH Profile。' }
$profileDirs = foreach ($name in $profiles) {
  $directory = Join-Path $dshDataRoot "profiles\$name"
  if (-not (Test-Path -LiteralPath (Join-Path $directory 'package.json') -PathType Leaf)) { throw "找不到 DSH Profile：$name" }
  $directory
}
if ($Interactive) {
  Add-Type -AssemblyName System.Windows.Forms
  if (-not $CatalogPath) {
    $picker = [Windows.Forms.OpenFileDialog]::new()
    try {
      $picker.InitialDirectory = Join-Path $env:LOCALAPPDATA 'VTSuite'
      $picker.Title = '选择网页端和桌面端共同使用的型号库'
      $picker.Filter = '型号库（catalog.json）|catalog.json|JSON 文件|*.json'
      if ($picker.ShowDialog() -ne [Windows.Forms.DialogResult]::OK) { return }
      $CatalogPath = $picker.FileName
    } finally { $picker.Dispose() }
  }
}
if (-not $CatalogPath) { throw '请指定要共用的 CatalogPath。' }
$CatalogPath = (Get-Item -LiteralPath $CatalogPath).FullName
$catalog = Get-Content -LiteralPath $CatalogPath -Encoding UTF8 -Raw | ConvertFrom-Json
if ($catalog.schemaVersion -ne 1 -or $catalog.models -isnot [array] -or $catalog.sources -isnot [array]) { throw '请选择有效的 VTSuite 型号库文件。' }
$plans = foreach ($directory in $profileDirs) {
  Get-VTSuiteCatalogPatch -Patch (Join-Path $directory 'cordis.patch.yml') -CatalogPath $CatalogPath
}
if ($Interactive) {
  $prompt = "确认两个 DSH 已更新到本包并关闭后，将以下 Profile 指向同一个型号库？`n`n$($profiles -join '、')`n$CatalogPath`n共 $($catalog.models.Count) 个型号。`n`n原型号库文件将保留，旧记录不会自动合并。"
  if ([Windows.Forms.MessageBox]::Show($prompt, '共用型号库', 'OKCancel') -ne [Windows.Forms.DialogResult]::OK) { return }
}
foreach ($plan in $plans) { Set-VTSuiteCatalogPatch -Plan $plan }
Write-Host "以下 Profile 下次启动时将共用同一个型号库：$($profiles -join '、')"
if ($Interactive) {
  [void][Windows.Forms.MessageBox]::Show("设置完成。重新启动 DSH 后即可使用此型号库。`n`n$CatalogPath", '共用型号库')
}
