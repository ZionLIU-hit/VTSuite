param(
  [string]$DshCommand,
  [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9_-]*$')][string]$Profile = 'vtsuite-runtime-telecommand-dev',
  [switch]$Interactive
)
$ErrorActionPreference = 'Stop'
$dshDataRoot = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$profileDir = Join-Path $dshDataRoot "profiles\$Profile"
. (Join-Path $PSScriptRoot 'Find-VTSuiteDsh.ps1')
$DshCommand = Resolve-VTSuiteDsh -Command $DshCommand -ProfileDirectory $profileDir -Interactive:$Interactive
& $DshCommand --profile $Profile
exit $LASTEXITCODE
