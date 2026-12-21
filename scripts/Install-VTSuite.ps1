param(
  [string]$DshCommand,
  [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9_-]*$')][string]$Profile = 'vtsuite-runtime-telecommand-dev',
  [string]$StoreDirectory,
  [string]$CatalogPath,
  [switch]$Interactive,
  [switch]$Launch
)
$ErrorActionPreference = 'Stop'
if ($Profile -in @('desktop', 'web', 'tui', 'headless')) { throw 'Choose a dedicated development Profile; built-in daily profiles are not installer targets.' }
$dshDataRoot = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$profileDir = Join-Path $dshDataRoot "profiles\$Profile"
. (Join-Path $PSScriptRoot 'Find-VTSuiteDsh.ps1')
. (Join-Path $PSScriptRoot 'VTSuiteCatalogPatch.ps1')
if ($CatalogPath) {
  if ($CatalogPath -notmatch '^(?:[A-Za-z]:[/\\]|\\\\)') { throw 'CatalogPath must be an absolute path.' }
  $CatalogPath = [IO.Path]::GetFullPath($CatalogPath)
}
$DshCommand = Resolve-VTSuiteDsh -Command $DshCommand -ProfileDirectory $profileDir -Interactive:$Interactive
$version = (& $DshCommand --version | Out-String).Trim()
$supported = @('0.2.1-rc.3', '0.2.2-rc.5')
if ($LASTEXITCODE -ne 0 -or $version -notin $supported) {
  throw "Detected DSH $version. This package supports $($supported -join ' and ')."
}
$bundle = Join-Path $PSScriptRoot 'vtsuite-all-0.6.2.tgz'
if (-not (Test-Path -LiteralPath $bundle)) { $bundle = Join-Path $PSScriptRoot '..\artifacts\vtsuite-all-0.6.2.tgz' }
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
# Keep the Windows runtime private to this profile when another installation
# is using files from the same pnpm store.
& $DshCommand plugin --profile $Profile add --offline --ignore-scripts --package-import-method=copy @storeArgs ([IO.Path]::GetFullPath($bundle))
if ($LASTEXITCODE -ne 0) { throw 'DSH Bundle installation failed.' }
if ($CatalogPath) {
  $plan = Get-VTSuiteCatalogPatch -Patch (Join-Path $profileDir 'cordis.patch.yml') -CatalogPath $CatalogPath
  if ($plan.Original -cne $plan.Updated) {
    $statePath = Join-Path $profileDir 'vtsuite-managed-catalog.json'
    $state = Get-VTSuiteManagedCatalogState -Plan $plan -StatePath $statePath
    Set-VTSuiteCatalogPatch -Plan $plan
    [IO.File]::WriteAllText($statePath, ($state | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
  }
} else {
  $sharedCatalog = Find-VTSuiteSharedCatalogPath -DshDataRoot $dshDataRoot -CurrentProfileDir $profileDir
  $patchPath = Join-Path $profileDir 'cordis.patch.yml'
  $currentCatalog = Resolve-VTSuiteCatalogPathFromPatch -Patch $patchPath
  $currentExists = $currentCatalog -and (Test-Path -LiteralPath $currentCatalog -PathType Leaf)
  $sharedExists = $sharedCatalog -and (Test-Path -LiteralPath $sharedCatalog -PathType Leaf)
  if ((-not $currentCatalog) -or ((-not $currentExists) -and ($sharedExists -or ($currentCatalog -ne $sharedCatalog)))) {
    $plan = Get-VTSuiteCatalogPatch -Patch $patchPath -CatalogPath $sharedCatalog
    if ($plan.Original -cne $plan.Updated) {
      $statePath = Join-Path $profileDir 'vtsuite-managed-catalog.json'
      $state = Get-VTSuiteManagedCatalogState -Plan $plan -StatePath $statePath
      Set-VTSuiteCatalogPatch -Plan $plan
      [IO.File]::WriteAllText($statePath, ($state | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
      Write-Host "Shared catalog aligned: $sharedCatalog"
    }
  }
}
Write-Host "Installed VTSuite in Profile '$Profile'."
Write-Host 'Close and restart this Profile after updates.'
Write-Host "Start: & '$DshCommand' --profile '$Profile'"
[IO.File]::WriteAllText((Join-Path $profileDir 'vtsuite-dsh-command.txt'), $DshCommand, [Text.UTF8Encoding]::new($false))
if ($Launch) {
  & (Join-Path $PSScriptRoot 'Start-VTSuite.ps1') -DshCommand $DshCommand -Profile $Profile
  exit $LASTEXITCODE
}
