param(
  [switch]$Rollback,
  [switch]$CheckPackage
)
$ErrorActionPreference = 'Stop'
if ($Rollback -and $CheckPackage) { throw 'Specify only one action.' }
$manifest = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'vtsuite-bundle.json')) | ConvertFrom-Json
if ($manifest.name -ne '@vtsuite/all' -or $manifest.version -notmatch '^\d+\.\d+\.\d+([+-][a-zA-Z0-9.-]+)?$') {
  throw 'Unexpected Desktop bundle.'
}
$archive = Join-Path $PSScriptRoot ('vtsuite-all-' + $manifest.version + '.tgz')
$sha = [Security.Cryptography.SHA256]::Create()
$stream = [IO.File]::OpenRead($archive)
try { $digest = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') }
finally { $stream.Dispose(); $sha.Dispose() }
if ($digest -ne $manifest.sha256) {
  throw 'Bundle digest mismatch. Use the complete unpacked delivery.'
}
# Bootstrap outside the live package, so rollback never locks its Python DLLs.
$staging = Join-Path ([IO.Path]::GetTempPath()) ('vt-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $staging | Out-Null
try {
  & "$env:SystemRoot\System32\tar.exe" -xf $archive -C $staging package/runtime/python
  if ($LASTEXITCODE -ne 0) { throw 'Could not extract the offline Python runtime.' }
  $options = @()
  if ($Rollback) { $options += '--rollback' }
  if ($CheckPackage) { $options += '--check-package' }
  & (Join-Path $staging 'package\runtime\python\python.exe') -I -B (Join-Path $PSScriptRoot 'install-scoped.py') @options
  if ($LASTEXITCODE -ne 0) { throw 'Desktop operation failed. Close DSH before retrying.' }
} finally {
  [IO.Directory]::Delete($staging, $true)
}
