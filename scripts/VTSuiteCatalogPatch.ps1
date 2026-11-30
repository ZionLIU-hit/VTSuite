function Get-VTSuiteCatalogPatch {
  param([string]$Patch, [string]$CatalogPath)

  $exists = Test-Path -LiteralPath $Patch -PathType Leaf
  $original = if ($exists) { [IO.File]::ReadAllText($Patch) } else { '' }
  $line = '    catalogPath: ' + (ConvertTo-Json -InputObject $CatalogPath -Compress)
  $id = '(?:vtsuite-library|"vtsuite-library"|''vtsuite-library'')'
  $library = [regex]::Match($original, "(?ms)^- id:[ \t]*$id[ \t]*(?:\r?\n|\z)(?<body>.*?)(?=^- |\z)")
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
