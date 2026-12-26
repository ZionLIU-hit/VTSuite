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
$releasePath = Join-Path $PSScriptRoot 'vtsuite-bundle.json'
if (-not (Test-Path -LiteralPath $releasePath)) { $releasePath = Join-Path $PSScriptRoot '..\artifacts\vtsuite-bundle.json' }
if (-not (Test-Path -LiteralPath $releasePath -PathType Leaf)) { throw 'Missing vtsuite-bundle.json. Use the complete unpacked delivery.' }
$release = [IO.File]::ReadAllText($releasePath) | ConvertFrom-Json
if ($release.name -ne '@vtsuite/all' -or $release.version -notmatch '^\d+\.\d+\.\d+([+-][a-zA-Z0-9.-]+)?$' -or
    $release.sha256 -notmatch '^[a-f0-9]{64}$' -or -not $release.files) { throw 'Invalid VTSuite delivery manifest.' }
$archive = 'vtsuite-all-' + $release.version + '.tgz'
$bundle = Join-Path (Split-Path -Parent $releasePath) $archive
if ((Get-FileHash -LiteralPath $bundle -Algorithm SHA256).Hash -ne $release.sha256) { throw 'Bundle is damaged. Profile unchanged.' }
# Different bytes at the same version must have a different pnpm file URL.
$cache = Join-Path $dshDataRoot ('vtsuite-bundles\' + $release.sha256)
New-Item -ItemType Directory -Force -Path $cache | Out-Null
$immutable = Join-Path $cache $archive
if (-not (Test-Path -LiteralPath $immutable)) { [IO.File]::Copy($bundle, $immutable) }
if ((Get-FileHash -LiteralPath $immutable -Algorithm SHA256).Hash -ne $release.sha256) { throw 'Bundle cache verification failed. Profile unchanged.' }

[string[]]$storeArgs = @()
if ($StoreDirectory) { $storeArgs = @("--store-dir=$StoreDirectory") }
function Add-VTSuiteOffline {
  param([string]$Target)
  & $DshCommand plugin --profile $Target add --offline --ignore-scripts --package-import-method=copy @storeArgs $immutable
  if ($LASTEXITCODE -ne 0) { throw "Offline install failed in $Target." }
}
function Show-VTSuiteProfileOverrides {
  param([string]$Patch)
  if (-not (Test-Path -LiteralPath $Patch -PathType Leaf)) { return }
  # Display only known switches. Never execute tags or print other profile values.
  $text = [IO.File]::ReadAllText($Patch)
  $switches = [ordered]@{}
  foreach ($row in [regex]::Matches($text, '(?ms)^- id:\s*[''"]?(vtsuite-[\w-]+)[''"]?[ \t]*\r?\n(.*?)(?=^- |\z)')) {
    $id = $row.Groups[1].Value
    foreach ($entry in [regex]::Matches($row.Groups[2].Value, '(?m)^ +(disabled|tcEnabled|tmEnabled):[ \t]*([^\r\n]*)')) {
      $key = $id + '.' + $entry.Groups[1].Value
      $value = ($entry.Groups[2].Value -replace '\s+#.*$', '').Trim()
      $switches[$key] = if ($value -in @('true','false')) { $value } elseif ($entry.Groups[1].Value -eq 'disabled') { 'see workbench feature list' } else { 'false (non-boolean)' }
    }
  }
  foreach ($key in $switches.Keys) { Write-Host "Profile override $Patch -> $key = $($switches[$key])" }
  $existing = Resolve-VTSuiteCatalogPathFromPatch -Patch $Patch
  if ($existing) { Write-Host "Profile catalog: $existing" }
}
$token = [guid]::NewGuid().ToString('N')
$probe = "vtsuite-check-$token"
$probeDir = Join-Path $dshDataRoot "profiles\$probe"
$backup = Join-Path $dshDataRoot "vtsuite-recovery\$Profile\$token"
$helper = Join-Path $PSScriptRoot 'offline-update.py'
$python = Join-Path $probeDir 'node_modules\@vtsuite\all\runtime\python\python.exe'
function Invoke-VTSuiteUpdate {
  param([string]$Action, [string]$Root, [string]$Argument)
  & $python -I -B $helper $Action $Root $Argument
  if ($LASTEXITCODE -ne 0) { throw "VTSuite update $Action failed for $Root." }
}
$lock = [IO.File]::Open((Join-Path $dshDataRoot "vtsuite-update-$Profile.lock"), 'OpenOrCreate', 'ReadWrite', 'None')
try {
  & $DshCommand --profile $probe --from-default-profile web --dump-config | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Could not initialize the isolated preflight Profile.' }
  Add-VTSuiteOffline $probe
  Invoke-VTSuiteUpdate 'verify' $probeDir $releasePath
  & $DshCommand --profile $probe --dump-config | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Bundle preflight failed. Profile unchanged.' }
  if (-not (Test-Path -LiteralPath (Join-Path $profileDir 'package.json'))) {
    & $DshCommand --profile $Profile --from-default-profile web --dump-config | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not initialize the development Profile.' }
  }
  Show-VTSuiteProfileOverrides (Join-Path $profileDir 'cordis.patch.yml')
  if ($CatalogPath) { Write-Host "Requested catalog override: $CatalogPath" }
  Invoke-VTSuiteUpdate 'prepare' $profileDir $backup
  try {
    Add-VTSuiteOffline $Profile
    Invoke-VTSuiteUpdate 'verify' $profileDir $releasePath
    if ($CatalogPath) {
      $plan = Get-VTSuiteCatalogPatch -Patch (Join-Path $profileDir 'cordis.patch.yml') -CatalogPath $CatalogPath
      if ($plan.Original -cne $plan.Updated) {
        $statePath = Join-Path $profileDir 'vtsuite-managed-catalog.json'
        $state = Get-VTSuiteManagedCatalogState -Plan $plan -StatePath $statePath
        Set-VTSuiteCatalogPatch -Plan $plan
        [IO.File]::WriteAllText($statePath, ($state | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
      }
    } else {
      $sharedCatalog = Find-VTSuiteSharedCatalogPath -DshDataRoot $dshDataRoot
      $patchPath = Join-Path $profileDir 'cordis.patch.yml'
      $currentCatalog = Resolve-VTSuiteCatalogPathFromPatch -Patch $patchPath
      if ($currentCatalog -and $currentCatalog -ne $sharedCatalog) {
        Write-Warning "Keeping explicit catalog $currentCatalog. Default candidate is $sharedCatalog."
      }
      # Leave defaults implicit. Persisting today's fallback as an override
      # makes a reinstalled profile diverge when a higher-priority disk returns.
      if (-not $currentCatalog) {
        Write-Host "Default catalog candidate: $sharedCatalog. Existing profile settings remain unchanged."
      }
    }
    [IO.File]::WriteAllText((Join-Path $profileDir 'vtsuite-dsh-command.txt'), $DshCommand, [Text.UTF8Encoding]::new($false))
    & $DshCommand --profile $Profile --dump-config | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'The upgraded Profile could not load its configuration.' }
  } catch {
    $reason = $_
    try { Invoke-VTSuiteUpdate 'restore' $profileDir $backup }
    catch { throw "Update failed ($reason), recovery incomplete. Preserve $backup. $_" }
    throw "Update failed. Previous installation restored. $reason"
  }
  Write-Host "Previous software and configuration recovery point: $backup"
} finally {
  $lock.Dispose()
  if ([IO.Directory]::Exists($probeDir)) {
    try { [IO.Directory]::Delete($probeDir, $true) }
    catch { Write-Warning "Unable to clean preflight Profile $probeDir" }
  }
}
Write-Host "Installed VTSuite in Profile '$Profile'."
Write-Host 'Close and restart this Profile after updates.'
Write-Host "Start: & '$DshCommand' --profile '$Profile'"
if ($Launch) {
  & (Join-Path $PSScriptRoot 'Start-VTSuite.ps1') -DshCommand $DshCommand -Profile $Profile
  exit $LASTEXITCODE
}
