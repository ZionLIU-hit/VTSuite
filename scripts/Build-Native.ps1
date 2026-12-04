param(
  [Parameter(Mandatory)][string]$QtRoot,
  [Parameter(Mandatory)][string]$CompilerBin,
  [string]$CMakeCommand = 'cmake',
  [string]$NinjaCommand = 'ninja',
  [string]$BuildDirectory = '.local/native',
  [string]$OutputDirectory = 'packages/vtsuite-all/runtime',
  [string]$DocumentPythonRoot = $env:VTSUITE_DOCUMENT_PYTHON_ROOT
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$env:PATH = "$CompilerBin;$(Join-Path $QtRoot 'bin');$env:PATH"
& $CMakeCommand -S (Join-Path $root 'native/vtsuite-runtime') -B $BuildDirectory -G Ninja -DCMAKE_BUILD_TYPE=Release "-DCMAKE_PREFIX_PATH=$QtRoot" "-DCMAKE_C_COMPILER=$(Join-Path $CompilerBin 'gcc.exe')" "-DCMAKE_CXX_COMPILER=$(Join-Path $CompilerBin 'g++.exe')" "-DCMAKE_MAKE_PROGRAM=$NinjaCommand"
if ($LASTEXITCODE -ne 0) { throw 'Native configure failed' }
& $CMakeCommand --build $BuildDirectory --parallel 6
if ($LASTEXITCODE -ne 0) { throw 'Native Release build failed' }
New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $BuildDirectory 'vtsuite-runtime.exe') -Destination $OutputDirectory
$runtimeImage = Join-Path $BuildDirectory 'vtsuite-runtime.exe'
$imports = & (Join-Path $CompilerBin 'objdump.exe') -p $runtimeImage
if ($LASTEXITCODE -ne 0) { throw 'Could not read Native Runtime dependencies' }
$qtPlotLibraries = @($imports | ForEach-Object {
  if ($_ -match '^\s*DLL Name:\s*(Qt6Gui\.dll)\s*$') { $Matches[1] }
})
foreach ($name in (@('Qt6Core.dll','Qt6Network.dll','Qt6Sql.dll') + $qtPlotLibraries)) {
  Copy-Item -LiteralPath (Join-Path $QtRoot "bin/$name") -Destination $OutputDirectory
}
foreach ($name in @('libgcc_s_seh-1.dll','libstdc++-6.dll','libwinpthread-1.dll')) {
  Copy-Item -LiteralPath (Join-Path $CompilerBin $name) -Destination $OutputDirectory
}
$sqliteDir = Join-Path $OutputDirectory 'plugins/sqldrivers'
New-Item -ItemType Directory -Path $sqliteDir -Force | Out-Null
$sqlitePlugin = Join-Path $BuildDirectory 'plugins/sqldrivers/qsqlite.dll'
Copy-Item -LiteralPath $sqlitePlugin -Destination $sqliteDir
# Incremental Release builds can still contain a driver from an older bundle.
Get-ChildItem -LiteralPath $sqliteDir -File -Filter '*.dll' |
  Where-Object Name -ne 'qsqlite.dll' | Remove-Item -Force
@('[Paths]', 'Plugins=plugins') | Set-Content -LiteralPath (Join-Path $OutputDirectory 'qt.conf') -Encoding ascii
if (-not $DocumentPythonRoot) { throw 'Set VTSUITE_DOCUMENT_PYTHON_ROOT to the Python 3.13 document runtime with python-docx, lxml, xlrd and xlwt.' }
& node (Join-Path $root 'scripts/package-document-runtime.mjs') $DocumentPythonRoot $OutputDirectory
if ($LASTEXITCODE -ne 0) { throw 'Document runtime packaging failed' }
Write-Output "Native Release runtime: $OutputDirectory"
$nativeLicenses = Join-Path $OutputDirectory 'licenses'
New-Item -ItemType Directory -Path $nativeLicenses -Force | Out-Null
Copy-Item -Path (Join-Path $root 'native/vtsuite-runtime/third_party/licenses/*') -Destination $nativeLicenses -Recurse -Force
$sqliteLicenses = Join-Path $nativeLicenses 'QSQLite'
New-Item -ItemType Directory -Path $sqliteLicenses -Force | Out-Null
foreach ($name in @('LICENSE-LGPL-3.0.txt', 'LICENSE-GPL-3.0.txt', 'LICENSE-BSD-3-Clause.txt', 'qt_attribution.json')) {
  Copy-Item -LiteralPath (Join-Path $root "native/vtsuite-runtime/third_party/qt_sqlite_6_11_1/$name") -Destination $sqliteLicenses
}
$libdwarfLicenses = Join-Path $nativeLicenses 'libdwarf'
New-Item -ItemType Directory -Path $libdwarfLicenses -Force | Out-Null
foreach ($name in @('COPYING','LGPL.txt','LIBDWARFCOPYRIGHT','UPSTREAM.md')) { Copy-Item -LiteralPath (Join-Path $root "native/vtsuite-runtime/third_party/libdwarf/$name") -Destination $libdwarfLicenses }
$nativeVersion = (& (Join-Path $OutputDirectory 'vtsuite-runtime.exe') --version | Out-String).Trim()
$compilerVersion = (& (Join-Path $CompilerBin 'g++.exe') -dumpfullversion | Out-String).Trim()
$qtVersion = (& (Join-Path $QtRoot 'bin/qmake.exe') -query QT_VERSION | Out-String).Trim()
$sourceRevision = (& git -C $root rev-parse HEAD | Out-String).Trim()
$sourceDirty = -not [string]::IsNullOrWhiteSpace((& git -C $root status --porcelain | Out-String))
@{ runtimeVersion = $nativeVersion; compiler = "MinGW GCC $compilerVersion"; qt = $qtVersion; libdwarf = '2.3.3'; configuration = 'Release'; sourceRevision = $sourceRevision; sourceDirty = $sourceDirty; uiDependencies = $qtPlotLibraries } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $OutputDirectory 'build-info.json') -Encoding utf8
