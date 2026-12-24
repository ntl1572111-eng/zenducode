# ZenduCode installer for Windows x64. No administrator rights, no system install.
#
#   irm https://raw.githubusercontent.com/ntl1572111-eng/zenducode/main/install.ps1 | iex
#
# One self-contained executable: the engine, the rootless usque route router, the OpenAI/Anthropic
# API server and the host helpers all live inside zenducode.exe. Everything lands under
# %LOCALAPPDATA%\zenducode and %APPDATA%\zenducode. The rootless router downloads a userspace WARP
# client (usque.exe) into the user state directory, so no service, no driver, no elevation, no
# Node.js.
#
# Flags (when running the file directly):
#   -Tag <tag>       release tag with the engine asset      (default: v1.2)
#   -Token <pat>     GitHub token for a private repo
#   -Dir <path>      engine install directory
#   -StateDir <path> state directory (router state, usque, logs)
#   -EnvDir <path>   config directory
#   -Wrapper <path>  command wrapper path
#   -NoWarm          skip warming the rootless router
#   -Help
[CmdletBinding()]
param(
  [string]$Tag = "v1.2",
  [string]$Token = $env:GH_TOKEN,
  [string]$Dir = "",
  [string]$StateDir = "",
  [string]$EnvDir = "",
  [string]$Wrapper = "",
  [switch]$NoWarm,
  [switch]$Help
)

$ErrorActionPreference = "Stop"
# Large asset downloads are far faster without the per-chunk progress bar.
$ProgressPreference = "SilentlyContinue"
$Repo = if ($env:ZENDUCODE_REPO) { $env:ZENDUCODE_REPO } else { "ntl1572111-eng/zenducode" }
$Base = Join-Path $env:LOCALAPPDATA "zenducode"
if (-not $Dir) { $Dir = Join-Path $Base "bin" }
if (-not $StateDir) { $StateDir = Join-Path $Base "state" }
if (-not $EnvDir) { $EnvDir = Join-Path $env:APPDATA "zenducode" }
if (-not $Wrapper) { $Wrapper = Join-Path $Base "zenducode.cmd" }
$EnvFile = Join-Path $EnvDir "zenducode.env"

if ($Help) {
  Get-Content $PSCommandPath | ForEach-Object {
    if ($_ -match '^#') { $_ -replace '^# ?', '' } else { break }
  }
  exit 0
}

function Say($msg) { Write-Host ">> $msg" -ForegroundColor Cyan }
function Warn($msg) { Write-Host "!! $msg" -ForegroundColor Yellow }
function Die($msg) { Write-Host "xx $msg" -ForegroundColor Red; exit 1 }
function Headers([string]$accept) {
  $h = @{ "User-Agent" = "zenducode"; "Accept" = $accept }
  if ($Token) { $h["Authorization"] = "Bearer $Token" }
  return $h
}

if ([Environment]::Is64BitOperatingSystem -eq $false) { Die "64-bit Windows is required" }
if ($env:PROCESSOR_ARCHITECTURE -ne "AMD64" -and $env:PROCESSOR_ARCHITEW6432 -ne "AMD64") {
  Die "x64 Windows is required (ARM64 support is a separate build)"
}
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

Say "installing under $Base (no admin needed)"
New-Item -ItemType Directory -Force -Path $Dir, $StateDir, $EnvDir | Out-Null

# --------------------------------------------------------------- download
Say "downloading zenducode-windows-x64.exe (release $Tag)"
$assetName = "zenducode-windows-x64.exe"
$assetPath = Join-Path $env:TEMP $assetName
$release = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/tags/$Tag" -Headers (Headers "application/vnd.github+json")
$asset = $release.assets | Where-Object { $_.name -eq $assetName } | Select-Object -First 1
if ($asset) {
  Invoke-WebRequest -Uri $asset.url -Headers (Headers "application/octet-stream") -OutFile $assetPath
} else {
  $url = "https://github.com/$Repo/releases/download/$Tag/$assetName"
  Invoke-WebRequest -Uri $url -Headers (Headers "application/octet-stream") -OutFile $assetPath
}
if (-not (Test-Path $assetPath) -or (Get-Item $assetPath).Length -lt 1000000) { Die "engine download is empty" }
$fs = [System.IO.File]::OpenRead($assetPath)
try {
  $magic = New-Object byte[] 2
  [void]$fs.Read($magic, 0, 2)
} finally { $fs.Dispose() }
if ($magic[0] -ne 0x4D -or $magic[1] -ne 0x5A) { Die "engine is not a Windows executable" }

# ----------------------------------------------------------------- install
Say "installing engine to $Dir"
$Engine = Join-Path $Dir "zenducode.exe"
if (Test-Path $Engine) {
  $backup = "$Engine.bak." + [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  Copy-Item -Force $Engine $backup
  Say "previous engine saved to $backup"
}
Copy-Item -Force $assetPath $Engine
Remove-Item -Force $assetPath

Say "writing config $EnvFile"
if (-not (Test-Path $EnvFile)) {
  $lines = @(
    "# ZenduCode configuration (Windows, rootless).",
    "ZENDU_MODEL=opencode/deepseek-v4.1-flash-free",
    "ZENDU_PROXY=http://127.0.0.1:40000",
    "ZENDU_WARP_PORT=40000",
    "ZENDU_CONTROL_PORT=40001",
    "ZENDU_ROUTE_BACKEND=rootless",
    "ZENDU_QUEUE_SIZE=4",
    "ZENDU_QUEUE_CONCURRENCY=3",
    "ZENDU_QUEUE_PROBE=1",
    "ZENDU_QUEUE_WAIT_MS=600000",
    "ZENDU_MAX_PER_HOUR=30",
    "ZENDU_STATE_DIR=$StateDir",
    "ZENDU_API_HOST=127.0.0.1",
    "ZENDU_API_PORT=4000",
    "ZENDU_TUNNEL_NO_PROXY=.opentunnel.xyz,opentunnel.xyz"
  )
  [System.IO.File]::WriteAllLines($EnvFile, $lines, (New-Object System.Text.UTF8Encoding($false)))
} else {
  Say "keeping existing config"
}

Say "writing wrapper $Wrapper"
$cmd = @"
@echo off
setlocal
set "ZENDUCODE_ENV=$EnvFile"
"$Engine" %*
exit /b %ERRORLEVEL%
"@
[System.IO.File]::WriteAllText($Wrapper, $cmd, (New-Object System.Text.UTF8Encoding($false)))

# Add the wrapper directory to the per-user PATH (never the machine PATH).
$wrapperDir = Split-Path -Parent $Wrapper
$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if (-not $userPath) { $userPath = "" }
$parts = $userPath.Split(";") | Where-Object { $_ }
if ($parts -notcontains $wrapperDir) {
  $next = (@($parts) + $wrapperDir) -join ";"
  [Environment]::SetEnvironmentVariable("Path", $next, "User")
  $env:PATH = "$env:PATH;$wrapperDir"
  Say "added $wrapperDir to the user PATH"
}

Say "installing prompts and slash commands"
$env:ZENDUCODE_ENV = $EnvFile
& $Engine install --force | Out-Null

# -------------------------------------------------------------------- warm
if (-not $NoWarm) {
  Say "warming rootless exit router (downloads usque.exe on first run)"
  $env:ZENDUCODE_ENV = $EnvFile
  $env:ZENDU_STATE_DIR = $StateDir
  & $Engine route-ensure --no-wait
  if ($LASTEXITCODE -ne 0) { Warn "router warm-up failed (offline?); it starts on first use: zenducode route-ensure" }
}

Say "verifying"
& $Engine --version
if ($LASTEXITCODE -ne 0) { Die "engine failed to start" }

Write-Host ""
Write-Host "ready" -ForegroundColor Green
Write-Host "engine  $Engine"
Write-Host "wrapper $Wrapper"
Write-Host "config  $EnvFile"
Write-Host "state   $StateDir"
Write-Host ""
Write-Host "open a new terminal, then run: zenducode"
Write-Host "api server: zenducode api --port 4000"
