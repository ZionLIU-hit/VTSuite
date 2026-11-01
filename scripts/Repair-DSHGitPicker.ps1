param(
  [Parameter(Mandatory)][string]$DshCommand,
  [Parameter(Mandatory)][string]$Profile,
  [Parameter(Mandatory)][string]$StoreDirectory
)
$ErrorActionPreference = 'Stop'
$dataRoot = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$profileDirectory = Join-Path $dataRoot "profiles\$Profile"
$patchRoot = Join-Path $PSScriptRoot 'patches'
if (-not (Test-Path $patchRoot)) { $patchRoot = Join-Path $PSScriptRoot '..\patches' }
$packages = @('@linxin666/dsh-client-ui-git-graph', '@linxin666/dsh-web-all')
foreach ($name in $packages) {
  $manifest = Join-Path $profileDirectory "node_modules/$name/package.json"
  if (-not (Test-Path $manifest) -or (Get-Content $manifest -Raw | ConvertFrom-Json).version -ne '0.4.6') {
    throw "This repair requires the installed $name version 0.4.6. No plugin was changed."
  }
}
$settings = & $DshCommand plugin --profile $Profile config get patchedDependencies --json
if ($LASTEXITCODE -ne 0) { throw 'Could not read existing package patches.' }
$mapping = @{}
if (($settings | Out-String).Trim() -notin @('', 'undefined', 'null')) {
  $current = ($settings | Out-String) | ConvertFrom-Json
  foreach ($property in $current.PSObject.Properties) { $mapping[$property.Name] = $property.Value }
}
$backup = Join-Path $profileDirectory ('git-picker-backup-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
New-Item -ItemType Directory -Path $backup | Out-Null
foreach ($file in @('package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml')) {
  if (Test-Path (Join-Path $profileDirectory $file)) { Copy-Item (Join-Path $profileDirectory $file) $backup }
}
New-Item -ItemType Directory -Path (Join-Path $profileDirectory 'patches') -Force | Out-Null
foreach ($name in $packages) {
  $filename = $name.Replace('/', '__') + '@0.4.6.patch'
  $target = Join-Path $profileDirectory "patches/$filename"
  if (Test-Path $target) { Copy-Item $target $backup }
  Copy-Item (Join-Path $patchRoot $filename) $target -Force
  $mapping[$name + '@0.4.6'] = 'patches/' + $filename
}
$json = $mapping | ConvertTo-Json -Compress
# cmd's argument parser consumes inner quotes; preserve the JSON argument.
if ([IO.Path]::GetExtension($DshCommand) -in @('.cmd', '.bat')) { $json = $json.Replace('"', '\"') }
& $DshCommand plugin --profile $Profile config set --location project --json patchedDependencies $json
if ($LASTEXITCODE -ne 0) { throw "Could not register package patches. Backup: $backup" }
& $DshCommand plugin --profile $Profile install --offline --ignore-scripts "--store-dir=$StoreDirectory"
if ($LASTEXITCODE -ne 0) { throw "Patch installation failed. Preserve the backup at $backup for rollback." }
Write-Host "Git picker repaired through pnpm package patches. Backup: $backup"
Write-Host 'Restart this DSH Profile to load the repair. Existing plugin settings and user data were retained.'
