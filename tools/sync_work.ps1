# 把 app/ 与 android/ 同步到隔离的构建工作目录（不污染版本库里的源码树）。
$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
$work = if ($env:LMG_WORK) { $env:LMG_WORK } else { Join-Path $env:TEMP 'lmgo-build' }
Write-Host ('sync ' + $repo + ' -> ' + $work) -ForegroundColor Cyan

foreach ($dir in @('app', 'android')) {
    $src = Join-Path $repo $dir
    if (-not (Test-Path -LiteralPath $src)) { continue }
    $dst = Join-Path $work $dir
    $srcLen = (Resolve-Path -LiteralPath $src).Path.Length
    Get-ChildItem -LiteralPath $src -Recurse -File -Force | ForEach-Object {
        $rel = $_.FullName.Substring($srcLen)
        if ($rel -like '*\build\*' -or $rel -like '*\.gradle\*' -or $rel -like '*\webassets\*' -or $_.Name -eq 'local.properties') { return }
        $destFile = Join-Path $dst $rel.TrimStart('\')
        $destDir = Split-Path -Parent $destFile
        if (-not (Test-Path -LiteralPath $destDir)) { New-Item -ItemType Directory -Force -Path $destDir | Out-Null }
        Copy-Item -LiteralPath $_.FullName -Destination $destFile -Force
    }
}

$gb = Join-Path $work 'android\app\build.gradle'
if (Test-Path -LiteralPath $gb) {
    Select-String -LiteralPath $gb -Pattern 'versionCode|versionName' | ForEach-Object { '  ' + $_.Line.Trim() }
}
