param(
  [string]$DshCommand,
  [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9_-]*$')][string]$Profile = 'vtsuite-runtime-telecommand-dev',
  [string]$StoreDirectory,
  [switch]$Interactive,
  [switch]$Launch
)
$ErrorActionPreference = 'Stop'
if ($Profile -in @('desktop', 'web', 'tui', 'headless')) { throw 'Choose a dedicated development Profile; built-in daily profiles are not installer targets.' }
$dshDataRoot = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$profileDir = Join-Path $dshDataRoot "profiles\$Profile"
. (Join-Path $PSScriptRoot 'Find-VTSuiteDsh.ps1')
$DshCommand = Resolve-VTSuiteDsh -Command $DshCommand -ProfileDirectory $profileDir -Interactive:$Interactive
$version = (& $DshCommand --version | Out-String).Trim()
$supported = @('0.2.1-rc.3', '0.2.2-rc.5')
if ($LASTEXITCODE -ne 0 -or $version -notin $supported) {
  throw "Detected DSH $version. This package supports $($supported -join ' and ')."
}
$bundle = Join-Path $PSScriptRoot 'vtsuite-all-0.6.0.tgz'
if (-not (Test-Path -LiteralPath $bundle)) { $bundle = Join-Path $PSScriptRoot '..\artifacts\vtsuite-all-0.6.0.tgz' }
if (-not (Test-Path -LiteralPath $bundle)) { throw 'Build with pnpm pack:bundle or use the unpacked delivery directory.' }
if (-not (Test-Path -LiteralPath (Join-Path $profileDir 'package.json'))) {
  & $DshCommand --profile $Profile --from-default-profile web --dump-config | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Could not initialize the development Profile.' }
}
$manifest = Get-Content -LiteralPath (Join-Path $profileDir 'package.json') -Raw | ConvertFrom-Json
[string[]]$storeArgs = @()
if ($StoreDirectory) { $storeArgs = @("--store-dir=$StoreDirectory") }
if ($manifest.dependencies -and $manifest.dependencies.PSObject.Properties.Name -contains '@vtsuite/all') {
  # pnpm caches a local tarball at the same version and path. Remove only this
  # bundle before adding the replacement; catalog and other plugins stay in place.
  & $DshCommand plugin --profile $Profile remove @storeArgs '@vtsuite/all'
  if ($LASTEXITCODE -ne 0) { throw 'Could not remove the previous VTSuite Bundle.' }
}
& $DshCommand plugin --profile $Profile add --offline --ignore-scripts @storeArgs ([IO.Path]::GetFullPath($bundle))
if ($LASTEXITCODE -ne 0) { throw 'DSH Bundle installation failed.' }
$patch = Join-Path $profileDir 'cordis.patch.yml'
[string]$existing = if (Test-Path -LiteralPath $patch) { Get-Content -LiteralPath $patch -Raw } else { '' }
$libraryBlock = [regex]::Match($existing, '(?ms)^- id:\s*vtsuite-library[^\S\r\n]*\r?\n(?<body>.*?)(?=^- |\z)')
$catalogPathLine = "    catalogPath: !!js `"process.env.LOCALAPPDATA + '/VTSuite/profiles/$Profile/catalog.json'`""
$updated = $existing
if ($libraryBlock.Success) {
  $body = $libraryBlock.Groups['body'].Value
  if ($body -notmatch '(?m)^    catalogPath:') {
    $configured = if ($body -match '(?m)^  config:[ \t]*(?:\{\})?[ \t]*\r?$') {
      [regex]::Replace($body, '(?m)^  config:[ \t]*(?:\{\})?[ \t]*\r?$', "  config:`n$catalogPathLine")
    } elseif ($body -match '(?m)^  config:') {
      throw 'Cannot insert catalogPath into this vtsuite-library configuration. Existing configuration was retained.'
    } else { $body.TrimEnd() + "`n  config:`n$catalogPathLine`n" }
    $updated = $existing.Substring(0, $libraryBlock.Groups['body'].Index) + $configured + $existing.Substring($libraryBlock.Index + $libraryBlock.Length)
  }
} elseif ($existing -match '(?m)^\s*-?\s*id:\s*vtsuite-library\s*$') {
  throw 'Unrecognized vtsuite-library configuration. Existing configuration was retained.'
} else {
  $withoutComments = ($existing -replace '(?m)^\s*#.*$', '').Trim()
  if ($withoutComments -eq '[]') { $existing = '' }
  $updated = $existing.TrimEnd() + "`n- id: vtsuite-library`n  config:`n$catalogPathLine`n"
}
if ($updated -ne $existing) {
  if (Test-Path -LiteralPath $patch) { Copy-Item -LiteralPath $patch -Destination ($patch + '.before-vtsuite-' + (Get-Date -Format 'yyyyMMddHHmmssfff')) }
  [IO.File]::WriteAllText($patch, $updated, [Text.UTF8Encoding]::new($false))
}
Write-Host "Installed VTSuite in Profile '$Profile'."
Write-Host 'Close and restart this Profile after updates. Existing VTSuite configuration was preserved.'
Write-Host "Start: & '$DshCommand' --profile '$Profile'"
[IO.File]::WriteAllText((Join-Path $profileDir 'vtsuite-dsh-command.txt'), $DshCommand, [Text.UTF8Encoding]::new($false))
if ($Launch) {
  & (Join-Path $PSScriptRoot 'Start-VTSuite.ps1') -DshCommand $DshCommand -Profile $Profile
  exit $LASTEXITCODE
}
