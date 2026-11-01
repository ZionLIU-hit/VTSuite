param(
  [string]$DshCommand = 'dsh',
  [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9_-]*$')][string]$Profile = 'vtsuite-runtime-telecommand-dev',
  [string]$StoreDirectory
)
$ErrorActionPreference = 'Stop'
if ($Profile -in @('desktop', 'web', 'tui', 'headless')) { throw 'Choose a dedicated development Profile; built-in daily profiles are not installer targets.' }
if (-not (Get-Command $DshCommand -ErrorAction SilentlyContinue)) { throw 'DSH was not found. Pass -DshCommand with the absolute path to the Desktop installation resources\runtime\cli\bin\dsh.cmd.' }
$version = (& $DshCommand --version | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or $version -ne '0.2.1-rc.3') { throw "Requires DSH 0.2.1-rc.3; detected: $version" }
$bundle = Join-Path $PSScriptRoot 'vtsuite-all-0.5.4.tgz'
if (-not (Test-Path -LiteralPath $bundle)) { $bundle = Join-Path $PSScriptRoot '..\artifacts\vtsuite-all-0.5.4.tgz' }
if (-not (Test-Path -LiteralPath $bundle)) { throw 'Build with pnpm pack:bundle or use the unpacked delivery directory.' }
$dshDataRoot = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$profileDir = Join-Path $dshDataRoot "profiles\$Profile"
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
if ($existing -notmatch '(?m)^\s*-?\s*id:\s*vtsuite-library\s*$') {
  $config = @"

- id: vtsuite-library
  config:
    catalogPath: !!js "process.env.LOCALAPPDATA + '/VTSuite/profiles/$Profile/catalog.json'"
"@
  $withoutComments = ($existing -replace '(?m)^\s*#.*$', '').Trim()
  if ($withoutComments -eq '[]') { $existing = '' }
  [IO.File]::WriteAllText($patch, $existing.TrimEnd() + "`n" + $config, [Text.UTF8Encoding]::new($false))
}
Write-Host "Installed VTSuite in Profile '$Profile'."
Write-Host 'Close and restart this Profile after updates. Existing VTSuite configuration was preserved.'
Write-Host "Start: & '$DshCommand' --profile '$Profile'"
