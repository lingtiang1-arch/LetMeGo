# 打正式包的脚本（Windows / PowerShell）。
#
# 为什么不在本目录直接 gradle：
#   aapt2 在某些路径下打不开 intermediates\...\stableIds.txt（报 "数据无效 (13)"），
#   每次改版本号 / 清缓存都会在这里失败。把工程复制到另一个目录里构建就正常。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\build_release.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\build_release.ps1 -Flavor cloud
#   $env:LMG_SERVER='https://你的云版服务器'; powershell -File tools\build_release.ps1 -Flavor cloud
#
# 依赖（按需用环境变量覆盖）：
#   ANDROID_HOME / ANDROID_SDK_ROOT  Android SDK 路径
#   JAVA_HOME                        JDK 17+ 路径（不设就用 PATH 里的 java）
#   GRADLE_USER_HOME                 Gradle 缓存目录（默认用户目录下的 .gradle）
#   LMG_WORK                         临时构建目录（默认系统 temp\lmgo-build）
param(
  [ValidateSet('both', 'cloud', 'local')]
  [string]$Flavor = 'both'
)

$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
$sdk = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } elseif ($env:ANDROID_SDK_ROOT) { $env:ANDROID_SDK_ROOT } else { '' }
if (-not $sdk) { throw '请先设置 ANDROID_HOME（Android SDK 路径）' }
if (-not (Test-Path $sdk)) { throw "ANDROID_HOME 不存在：$sdk" }

$work = if ($env:LMG_WORK) { $env:LMG_WORK } else { Join-Path $env:TEMP 'lmgo-build' }
if (-not $env:GRADLE_USER_HOME) { $env:GRADLE_USER_HOME = Join-Path $env:USERPROFILE '.gradle' }

$env:ANDROID_HOME = $sdk
$env:ANDROID_SDK_ROOT = $sdk

Write-Host 'sync sources to the build dir ...' -ForegroundColor Cyan
if (Test-Path $work) { Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue }
robocopy $repo $work /MIR /XD build .git .gradle /XF *.apk /NFL /NDL /NJH /NJS /NP | Out-Null

# 写本机 SDK 路径（这个文件不进版本库）
$sdkProp = 'sdk.dir=' + ($sdk -replace '\\', '\\')
[System.IO.File]::WriteAllText(
  (Join-Path $work 'android\local.properties'),
  $sdkProp,
  (New-Object System.Text.UTF8Encoding($false))
)

$and = Join-Path $work 'android'
$tasks = @()
if ($Flavor -ne 'local') { $tasks += 'assembleCloudRelease' }
if ($Flavor -ne 'cloud') { $tasks += 'assembleLocalRelease' }

Write-Host ('gradle ' + ($tasks -join ' ')) -ForegroundColor Cyan
Push-Location $and
try {
  & .\gradlew.bat @tasks --no-daemon --console=plain
  if ($LASTEXITCODE -ne 0) { throw 'gradle failed' }
} finally {
  Pop-Location
}

foreach ($f in @('cloud', 'local')) {
  $apkName = 'app-' + $f + '-release.apk'
  $src = Join-Path $work ('android\app\build\outputs\apk\' + $f + '\release\' + $apkName)
  if (Test-Path $src) {
    $dstDir = Join-Path $repo ('android\app\build\outputs\apk\' + $f + '\release')
    New-Item -ItemType Directory -Force -Path $dstDir | Out-Null
    Copy-Item $src (Join-Path $dstDir $apkName) -Force
    $kb = [math]::Round((Get-Item $src).Length / 1KB, 1)
    Write-Host ('  ' + $apkName + '  ' + $kb + ' KB') -ForegroundColor Green
  }
}

Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
Write-Host 'done' -ForegroundColor Green
