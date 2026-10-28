param(
  [string]$DshCommand = 'dsh',
  [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9_-]*$')][string]$Profile = 'vtsuite-runtime-telecommand-dev'
)
$ErrorActionPreference = 'Stop'
if ($Profile -in @('desktop', 'web', 'tui', 'headless')) { throw 'Use the explicitly installed dedicated Profile.' }
& $DshCommand plugin --profile $Profile remove '@vtsuite/all'
if ($LASTEXITCODE -ne 0) { throw 'Could not remove the VTSuite Bundle.' }
Write-Host 'Bundle removed. Profile settings, catalog, source files, sessions and Runtime history were retained.'
