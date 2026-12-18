# 在 Windows PowerShell 下构建本地版 release APK。
#
# 环境要求：JDK 17+（已设置 JAVA_HOME 或用 PATH 里的 java）、Android SDK（ANDROID_HOME）。
# 可选：LMG_WORK（构建工作目录，默认 %TEMP%\lmgo-build）、GRADLE_USER_HOME。
# 正式签名（可选，keystore 放在 android/keystore/release.keystore）：
#   KEY_ALIAS=<alias>  KEYSTORE_PASSWORD=<store password>  KEY_PASSWORD=<key password>
# 不提供 keystore 时 build.gradle 会拒绝打 release；debug 构建不需要这些。
$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
$sdk = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } elseif ($env:ANDROID_SDK_ROOT) { $env:ANDROID_SDK_ROOT } else { '' }
if (-not $sdk) { throw '请先设置 ANDROID_HOME（Android SDK 路径）' }
if (-not (Test-Path -LiteralPath $sdk)) { throw ('ANDROID_HOME 不存在：' + $sdk) }
$work = if ($env:LMG_WORK) { $env:LMG_WORK } else { Join-Path $env:TEMP 'lmgo-build' }
if (-not $env:GRADLE_USER_HOME) { $env:GRADLE_USER_HOME = Join-Path $env:USERPROFILE '.gradle' }
$env:LMG_WORK = $work
$env:ANDROID_HOME = $sdk
$env:ANDROID_SDK_ROOT = $sdk

Write-Host 'sync sources to the build dir ...' -ForegroundColor Cyan
$global:LASTEXITCODE = 0
& (Join-Path $PSScriptRoot 'sync_work.ps1')
if ($LASTEXITCODE -ne 0) { throw 'sync failed' }

$sdkProp = 'sdk.dir=' + ($sdk -replace '\\', '\\')
[System.IO.File]::WriteAllText(
    (Join-Path $work 'android\local.properties'),
    $sdkProp,
    (New-Object System.Text.UTF8Encoding($false))
)

$and = Join-Path $work 'android'
$tasks = @('assembleLocalRelease')
if ($env:KEY_ALIAS) { $tasks += ('-PkeyAlias=' + $env:KEY_ALIAS) }
if ($env:KEYSTORE_PASSWORD) { $tasks += ('-PstorePassword=' + $env:KEYSTORE_PASSWORD) }
if ($env:KEY_PASSWORD) { $tasks += ('-PkeyPassword=' + $env:KEY_PASSWORD) }

# 口令不能进日志。
$shownTasks = $tasks | ForEach-Object {
    if ($_ -like '-PstorePassword=*') { '-PstorePassword=***' }
    elseif ($_ -like '-PkeyPassword=*') { '-PkeyPassword=***' }
    else { $_ }
}
Write-Host ('gradle ' + ($shownTasks -join ' ')) -ForegroundColor Cyan
Push-Location $and
$oldEAP = $ErrorActionPreference
try {
    # Windows PowerShell 5.1 会把原生 exe 的 stderr（Gradle 的进度/警告）当成错误，
    # EAP=Stop 时可能提前终止。这里临时改为 Continue，并以退出码为准。
    $ErrorActionPreference = 'Continue'
    & .\gradlew.bat @tasks --no-daemon --console=plain
    $gradleExit = $LASTEXITCODE
} finally {
    $ErrorActionPreference = $oldEAP
    Pop-Location
}
if ($gradleExit -ne 0) { throw ('gradle failed: exit ' + $gradleExit) }

$apkName = 'app-local-release.apk'
$src = Join-Path $work ('android\app\build\outputs\apk\local\release\' + $apkName)
if (-not (Test-Path -LiteralPath $src)) { throw ('没找到产物：' + $src) }
$dstDir = Join-Path $repo 'android\app\build\outputs\apk\local\release'
New-Item -ItemType Directory -Force -Path $dstDir | Out-Null
$dst = Join-Path $dstDir $apkName
Copy-Item -LiteralPath $src -Destination $dst -Force
Write-Host ('  ' + $apkName + '  ' + [math]::Round((Get-Item -LiteralPath $src).Length / 1KB, 1) + ' KB') -ForegroundColor Green
Write-Host 'done' -ForegroundColor Green
