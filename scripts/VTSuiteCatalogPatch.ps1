function Get-VTSuiteLibraryEntries {
  param([string]$Content)
  $id = '(?:vtsuite-library|"vtsuite-library"|''vtsuite-library'')'
  [regex]::Matches($Content, "(?ms)^- id:[ \t]*$id[ \t]*(?:\r?\n|\z)(?<body>.*?)(?=^- |\z)")
}

function Resolve-VTSuiteCatalogPathFromPatch {
  param([string]$Patch, [string]$LocalAppData = $env:LOCALAPPDATA)
  if (-not $Patch -or -not (Test-Path -LiteralPath $Patch -PathType Leaf)) { return $null }
  $content = [IO.File]::ReadAllText($Patch)
  $key = $null
  foreach ($entry in @(Get-VTSuiteLibraryEntries $content)) {
    $candidate = [regex]::Match($entry.Groups['body'].Value, '(?m)^    catalogPath:[ \t]*([^\r\n]*(?:\r?\n {6,}[^\r\n]*)*)(?=\r?$)')
    if ($candidate.Success) { $key = $candidate }
  }
  if (-not $key) { return $null }
  $raw = [regex]::Replace($key.Groups[1].Value, '\r?\n[ \t]+', ' ').Trim()
  if (-not $raw) { return $null }
  $resolved = $null
  if ($raw.StartsWith('!!js')) {
    $expr = $raw.Substring(4).Trim()
    if (($expr.Length -ge 2) -and $expr.StartsWith('"') -and $expr.EndsWith('"')) {
      try { $expr = ConvertFrom-Json -InputObject $expr } catch { return $null }
    } elseif (($expr.Length -ge 2) -and $expr.StartsWith("'") -and $expr.EndsWith("'")) {
      $expr = $expr.Substring(1, $expr.Length - 2).Replace("''", "'")
    }
    $concat = [regex]::Match($expr.Trim(), "^process\.env\.LOCALAPPDATA\s*\+\s*(['""])(.+)\1$")
    if ($concat.Success -and $LocalAppData) {
      $resolved = $LocalAppData + $concat.Groups[2].Value
    } elseif ($expr -match '^path\.join\(\s*process\.env\.LOCALAPPDATA\s*,\s*(.+)\)$') {
      # Parse only quoted literal path components. Never evaluate patch code.
      $rest = $Matches[1].Trim()
      $resolved = $LocalAppData
      while ($rest) {
        $part = [regex]::Match($rest, '^([''"])([^''"]+)\1\s*(?:,\s*|$)')
        if (-not $part.Success) { return $null }
        $resolved = $resolved.TrimEnd([char[]]'\/') + '\' + $part.Groups[2].Value.TrimStart([char[]]'\/')
        $rest = $rest.Substring($part.Length).TrimStart()
      }
    } elseif ($expr.Length -ge 2 -and $expr.StartsWith('"') -and $expr.EndsWith('"')) {
      try { $resolved = ConvertFrom-Json -InputObject $expr } catch { return $null }
    } elseif ($expr.Length -ge 2 -and $expr.StartsWith("'") -and $expr.EndsWith("'")) {
      $resolved = $expr.Substring(1, $expr.Length - 2).Replace("''", "'")
    }
  } elseif (($raw.Length -ge 2) -and $raw.StartsWith('"') -and $raw.EndsWith('"')) {
    try { $resolved = ConvertFrom-Json -InputObject $raw } catch { return $null }
  } elseif (($raw.Length -ge 2) -and $raw.StartsWith("'") -and $raw.EndsWith("'")) {
    $resolved = $raw.Substring(1, $raw.Length - 2).Replace("''", "'")
  } else {
    $resolved = $raw
  }
  if (-not $resolved -or $resolved.Contains("`0") -or -not [IO.Path]::IsPathRooted($resolved)) { return $null }
  try { return [IO.Path]::GetFullPath($resolved) } catch { return $null }
}

function Find-VTSuiteSharedCatalogPath {
  param(
    [Parameter(Mandatory)][string]$DshDataRoot,
    [string]$CurrentProfileDir, # retained for older installer callers
    [string]$LocalAppData = $env:LOCALAPPDATA
  )
  if (-not $LocalAppData) { $LocalAppData = Join-Path $env:USERPROFILE 'AppData\Local' }
  # Match resolveSharedCatalogSelection. The active profile's explicit
  # override is handled separately by the installer, even if it is offline.
  $canonical = Join-Path $LocalAppData 'VTSuite\library\catalog.json'
  if (Test-Path -LiteralPath $canonical -PathType Leaf) { return $canonical }
  foreach ($name in @('desktop', 'web')) {
    $patchPath = Join-Path $DshDataRoot "profiles\$name\cordis.patch.yml"
    try { $candidate = Resolve-VTSuiteCatalogPathFromPatch -Patch $patchPath -LocalAppData $LocalAppData }
    catch { continue }
    if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf -ErrorAction SilentlyContinue)) { return $candidate }
  }

  $profilesRoot = Join-Path $LocalAppData 'VTSuite\profiles'
  if (Test-Path -LiteralPath $profilesRoot -PathType Container) {
    $found = Get-ChildItem -LiteralPath $profilesRoot -Directory | ForEach-Object {
      $candidate = Join-Path $_.FullName 'catalog.json'
      if (Test-Path -LiteralPath $candidate -PathType Leaf) { Get-Item -LiteralPath $candidate }
    } | Sort-Object -Property @{ Expression = 'LastWriteTimeUtc'; Descending = $true }, @{ Expression = 'FullName'; Ascending = $true }
    if ($found -and @($found).Count -gt 0) { return @($found)[0].FullName }
  }
  return $canonical
}

function Get-VTSuiteCatalogPatch {
  param([string]$Patch, [string]$CatalogPath)

  $exists = Test-Path -LiteralPath $Patch -PathType Leaf
  $original = if ($exists) { [IO.File]::ReadAllText($Patch) } else { '' }
  $line = '    catalogPath: ' + (ConvertTo-Json -InputObject $CatalogPath -Compress)
  $id = '(?:vtsuite-library|"vtsuite-library"|''vtsuite-library'')'
  $library = @(Get-VTSuiteLibraryEntries $original)[-1]
  if ($library.Success) {
    $body = $library.Groups['body']
    $key = [regex]::Match($body.Value, '(?m)^    catalogPath:[^\r\n]*(?:\r?\n {6,}[^\r\n]*)*(?=\r?$)')
    if ($key.Success) {
      $configured = $body.Value.Substring(0, $key.Index) + $line + $body.Value.Substring($key.Index + $key.Length)
    } elseif ($body.Value -match '(?m)^  config:[ \t]*(?:\{\})?[ \t]*\r?$') {
      $configured = [regex]::Replace($body.Value, '(?m)^  config:[ \t]*(?:\{\})?[ \t]*\r?$', "  config:`n$line")
    } elseif ($body.Value -match '(?m)^  config:') {
      throw "Unsupported vtsuite-library configuration in $Patch"
    } else {
      $configured = $body.Value.TrimEnd() + "`n  config:`n$line`n"
    }
    $header = $original.Substring(0, $body.Index)
    if (-not $header.EndsWith("`n")) { $header += "`n" }
    $updated = $header + $configured + $original.Substring($body.Index + $body.Length)
  } elseif ($original -match "(?m)^\s*-?\s*id:\s*$id\s*$") {
    throw "Unsupported vtsuite-library configuration in $Patch"
  } else {
    $content = $original.TrimEnd()
    if (($content -replace '(?m)^\s*#.*$', '').Trim() -eq '[]') { $content = '' }
    $updated = $content + "`n- id: vtsuite-library`n  config:`n$line`n"
  }
  [pscustomobject]@{ Patch = $Patch; Exists = $exists; Original = $original; Updated = $updated }
}

function Set-VTSuiteCatalogPatch {
  param($Plan)
  if ($Plan.Original -ceq $Plan.Updated) { return }
  if ($Plan.Exists) {
    Copy-Item -LiteralPath $Plan.Patch -Destination ($Plan.Patch + '.before-vtsuite-' + (Get-Date -Format 'yyyyMMddHHmmssfff'))
  }
  [IO.File]::WriteAllText($Plan.Patch, $Plan.Updated, [Text.UTF8Encoding]::new($false))
}

function Get-VTSuiteManagedCatalogState {
  param($Plan, [string]$StatePath)
  $keyPattern = '(?m)^    catalogPath:[^\r\n]*(?:\r?\n {6,}[^\r\n]*)*(?=\r?$)'
  $beforeBlock = [string](@(Get-VTSuiteLibraryEntries $Plan.Original)[-1].Value)
  $appliedBlock = [string](@(Get-VTSuiteLibraryEntries $Plan.Updated)[-1].Value)
  $beforeKey = [regex]::Match($beforeBlock, $keyPattern).Value
  if (Test-Path -LiteralPath $StatePath -PathType Leaf) {
    $previous = Get-Content -Raw -LiteralPath $StatePath | ConvertFrom-Json
    if ([regex]::Match($beforeBlock, $keyPattern).Value -ceq $previous.AppliedKey) {
      if ($beforeBlock -ceq $previous.AppliedBlock) { $beforeBlock = [string]$previous.BeforeBlock }
      $beforeKey = [string]$previous.BeforeKey
    }
  }
  [pscustomobject]@{
    BeforeBlock = $beforeBlock
    AppliedBlock = $appliedBlock
    BeforeKey = $beforeKey
    AppliedKey = [regex]::Match($appliedBlock, $keyPattern).Value
  }
}

function Restore-VTSuiteManagedCatalogPatch {
  param([string]$Patch, [string]$StatePath)
  if (-not (Test-Path -LiteralPath $Patch -PathType Leaf) -or -not (Test-Path -LiteralPath $StatePath -PathType Leaf)) { return }
  $state = Get-Content -Raw -LiteralPath $StatePath | ConvertFrom-Json
  $original = [IO.File]::ReadAllText($Patch)
  $entry = @(Get-VTSuiteLibraryEntries $original)[-1]
  if (-not $entry.Success) { return }
  if ($entry.Value -ceq $state.AppliedBlock) { $restored = [string]$state.BeforeBlock }
  else {
    $keyPattern = '(?m)^    catalogPath:[^\r\n]*(?:\r?\n {6,}[^\r\n]*)*(?=\r?$)'
    $key = [regex]::Match($entry.Value, $keyPattern)
    if (-not $key.Success -or $key.Value -cne $state.AppliedKey) { return }
    $restored = $entry.Value.Substring(0, $key.Index) + [string]$state.BeforeKey + $entry.Value.Substring($key.Index + $key.Length)
    if (-not $state.BeforeKey) {
      $restored = [regex]::Replace($restored, '(?m)^  config:[ \t]*(?:\r?\n[ \t]*)*(?=\z)', "  config: {}`n")
    }
  }
  $content = $original.Substring(0, $entry.Index) + $restored + $original.Substring($entry.Index + $entry.Length)
  if (($content -replace '(?m)^\s*#.*$', '').Trim() -eq '') { $content = $content.TrimEnd() + "`n[]`n" }
  Set-VTSuiteCatalogPatch -Plan ([pscustomobject]@{ Patch = $Patch; Exists = $true; Original = $original; Updated = $content })
}
