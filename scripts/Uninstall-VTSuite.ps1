param(
  [string]$DshCommand,
  [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9_-]*$')][string]$Profile = 'vtsuite-runtime-telecommand-dev',
  [string]$StoreDirectory
)
$ErrorActionPreference = 'Stop'
if ($Profile -in @('desktop', 'web', 'tui', 'headless')) { throw 'Use the explicitly installed dedicated Profile.' }
$dshDataRoot = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$profileDir = Join-Path $dshDataRoot "profiles\$Profile"
. (Join-Path $PSScriptRoot 'Find-VTSuiteDsh.ps1')
. (Join-Path $PSScriptRoot 'VTSuiteCatalogPatch.ps1')
$DshCommand = Resolve-VTSuiteDsh -Command $DshCommand -ProfileDirectory $profileDir
[string[]]$storeArgs = @()
if ($StoreDirectory) { $storeArgs = @("--store-dir=$StoreDirectory") }
& $DshCommand plugin --profile $Profile remove @storeArgs '@vtsuite/all'
if ($LASTEXITCODE -ne 0) { throw 'Could not remove the VTSuite Bundle.' }
$statePath = Join-Path $profileDir 'vtsuite-managed-catalog.json'
Restore-VTSuiteManagedCatalogPatch -Patch (Join-Path $profileDir 'cordis.patch.yml') -StatePath $statePath
if (Test-Path -LiteralPath $statePath -PathType Leaf) { Remove-Item -LiteralPath $statePath }
Write-Host 'Bundle removed. Restart this Profile to return to the native sidebar.'
