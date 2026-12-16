[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [ValidateSet('desktop', 'vtsuite-runtime-telecommand-dev')]
  [string]$Profile = 'desktop',
  [Parameter(Mandatory = $true)][ValidateSet('Enable', 'Disable')]
  [string]$Mode
)
$ErrorActionPreference = 'Stop'
# Desktop uses the same default profile as install-scoped.py. An explicit
# DSH_HOME selects an isolated root, including for offline verification.
$root = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HOME '.dsh' }
if ($root -notmatch '^[A-Za-z]:[\\/]') { throw 'DSH_HOME 必须是本机绝对路径。' }
$root = [IO.Path]::GetFullPath($root)
$profiles = Join-Path $root 'profiles'
$folder = Join-Path $profiles $Profile
$path = Join-Path $folder 'cordis.patch.yml'
$bundle = Join-Path $folder 'node_modules\@vtsuite\all\cordis.patch.yml'
$utf8 = [Text.UTF8Encoding]::new($false, $true)
$target = 'vtsuite-runtime-host'
$value = if ($Mode -eq 'Enable') { 'true' } else { 'false' }
foreach ($dir in $root, $profiles, $folder) {
  $entry = Get-Item -LiteralPath $dir -Force
  if (!$entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw "配置目录无效或为链接 $dir"
  }
}
if (!(Test-Path -LiteralPath $bundle -PathType Leaf) -or
    [IO.File]::ReadAllText($bundle, $utf8) -cnotmatch '(?m)^\s*- id: vtsuite-runtime-host\s*$') {
  throw "请先在 $Profile 安装 VTSuite。"
}
$homePatch = Join-Path $root 'cordis.patch.yml'
if ((Test-Path -LiteralPath $homePatch) -and [IO.File]::ReadAllText($homePatch, $utf8).Contains($target)) {
  throw "全局配置有优先级更高的运行服务设置，请先检查 $homePatch"
}

function Get-ExternalPatchText([string]$Original) {
  $nl = if ($Original.Contains("`r`n")) { "`r`n" } else { "`n" }
  $body = $Original -replace '(?m)^[ \t]*#[^\r\n]*',''
  # Refuse unsupported documents rather than reserializing unrelated settings.
  if ($body.Trim() -eq '[]' -or $body -cmatch '(?m)^[^\s-]|^-(?![ \t]|$)|^[ ]*\t|\x00') {
    if ($body.Trim() -ne '[]') { throw '无法安全识别 DSH 配置格式。' }
    $Original = $Original -replace '(?m)^[ ]*\[\][ ]*(?=\r?$)', ''
  }
  $header = '(?m)^- id:[ \t]*(?:vtsuite-runtime-host|"vtsuite-runtime-host"|''vtsuite-runtime-host'')[ \t]*(?:#[^\r\n]*)?(?:\r?\n|\z)'
  $matchesFound = [regex]::Matches($Original, $header + '(?s:.*?)(?=^- |\z)')
  if ($matchesFound.Count -gt 1 -or [regex]::Matches($body, $target).Count -ne $matchesFound.Count) {
    throw '运行服务配置重复或格式不明确。'
  }
  # DSH replaces the entire config. Match the bundle defaults when adding a
  # new section, but leave all existing keys and comments exactly as written.
  $line = '    allowReal: ' + $value
  $defaults = '    tcEnabled: true' + $nl + '    tmEnabled: true' + $nl + $line + $nl
  if (!$matchesFound.Count) {
    if ($Original -and !$Original.EndsWith($nl)) { $Original += $nl }
    return $Original + '- id: ' + $target + $nl + '  config:' + $nl + $defaults
  }
  $hit = $matchesFound[0]
  $block = $hit.Value
  $config = [regex]::Matches($block, '(?m)^  config:[ ]*(?<empty>\{\})?[ ]*(?:#[^\r\n]*)?(?:\r?\n|\z)')
  $keys = [regex]::Matches($block, '(?m)^    allowReal:[ ]*(?<value>true|false)[ ]*(?:#[^\r\n]*)?\r?$')
  $active = $block -replace '(?m)^[ \t]*#[^\r\n]*',''
  if ($config.Count -gt 1 -or $keys.Count -gt 1 -or
      [regex]::Matches($active, '\bconfig\b').Count -ne $config.Count -or
      [regex]::Matches($active, '\ballowReal\b').Count -ne $keys.Count -or
      $active -match '(?m)^\s*<<|^  (?!(?:[a-zA-Z0-9_-]+:|    |  [a-zA-Z0-9_-]+:|\s*$))') {
    throw '不支持此运行服务配置格式或存在重复字段。'
  }
  if ($keys.Count) {
    if (!$config.Count -or $config[0].Groups['empty'].Success -or $keys[0].Index -lt $config[0].Index -or
        $block.Substring($config[0].Index + $config[0].Length, $keys[0].Index - $config[0].Index - $config[0].Length) -match '(?m)^  \S') {
      throw 'allowReal 不属于运行服务配置。'
    }
    $key = $keys[0].Groups['value']
    $changed = $block.Remove($key.Index, $key.Length).Insert($key.Index, $value)
  } elseif ($config.Count) {
    $configKey = $config[0]
    $empty = $configKey.Groups['empty']
    $extra = if ($empty.Success) { $defaults } else { $line + $nl }
    if (!$configKey.Value.EndsWith("`n")) { $extra = $nl + $extra }
    $changed = $block.Insert($configKey.Index + $configKey.Length, $extra)
    if ($empty.Success) { $changed = $changed.Remove($empty.Index, $empty.Length) }
  } else {
    $changed = $block
    if (!$changed.EndsWith($nl)) { $changed += $nl }
    $changed += '  config:' + $nl + $defaults
  }
  return $Original.Remove($hit.Index, $hit.Length).Insert($hit.Index, $changed)
}

$exists = Test-Path -LiteralPath $path
$original = ''
if ($exists) {
  $item = Get-Item -LiteralPath $path -Force
  if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw '配置文件不能是链接或目录。' }
  $original = $utf8.GetString([IO.File]::ReadAllBytes($path))
}
$bom = if ($original.Length -gt 0 -and $original[0] -eq [char]0xFEFF) { [string][char]0xFEFF } else { '' }
$updated = $bom + (Get-ExternalPatchText $original.Substring($bom.Length))
if ($original.Equals($updated)) { Write-Output "配置未变化 $Profile allowReal=$value"; return }
if (!$PSCmdlet.ShouldProcess($path, "allowReal=$value")) { return }
$suffix = [guid]::NewGuid().ToString('N')
$temporary = $path + '.tmp-' + $suffix
$backup = $path + '.before-external-' + $suffix
try {
  [IO.File]::WriteAllText($temporary, $updated, $utf8)
  if ($exists) {
    if (!$original.Equals($utf8.GetString([IO.File]::ReadAllBytes($path)))) { throw '配置文件已被其他程序修改。' }
    [IO.File]::Replace($temporary, $path, $backup)
    Write-Output "备份 $backup"
  } else {
    [IO.File]::Move($temporary, $path)
  }
  Write-Output "已保存 $Profile allowReal=$value。请重新启动 DSH 后核实权限。"
} finally {
  if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
}
