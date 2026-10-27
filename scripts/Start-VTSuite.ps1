param(
  [string]$DshCommand = 'dsh',
  [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9_-]*$')][string]$Profile = 'vtsuite-shared-sidebar-dev'
)
$ErrorActionPreference = 'Stop'
if (-not (Get-Command $DshCommand -ErrorAction SilentlyContinue)) { throw 'Pass -DshCommand with the installed Desktop resources\runtime\cli\bin\dsh.cmd path.' }
& $DshCommand --profile $Profile
exit $LASTEXITCODE
