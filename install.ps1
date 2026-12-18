# ZenduCode installer for Windows x64. No administrator rights, no system install.
#
#   irm https://raw.githubusercontent.com/ntl1572111-eng/zenducode/main/install.ps1 | iex
#
# Everything lands under %LOCALAPPDATA%\zenducode and %APPDATA%\zenducode. The rootless router
# uses a userspace WARP client (usque.exe) downloaded into the user state directory, so no
# service, no driver, no elevation.
#
# Flags (when running the file directly):
#   -Tag <tag>       release tag with the engine asset      (default: v1.1)
#   -Ref <git-ref>   git ref for the helper scripts         (default: main)
#   -Token <pat>     GitHub token for a private repo
#   -Dir <path>      engine install directory
#   -LibDir <path>   helper install directory
#   -StateDir <path> state directory (router state, usque, logs)
#   -EnvDir <path>   config directory
#   -NoWarm          skip warming the rootless router
#   -Help
[CmdletBinding()]
param(
  [string]$Tag = "v1.1",
  [string]$Ref = "main",
  [string]$Token = $env:GH_TOKEN,
  [string]$Dir = "",
  [string]$LibDir = "",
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
if (-not $LibDir) { $LibDir = Join-Path $Base "lib" }
if (-not $StateDir) { $StateDir = Join-Path $Base "state" }
if (-not $EnvDir) { $EnvDir = Join-Path $env:APPDATA "zenducode" }
if (-not $Wrapper) { $Wrapper = Join-Path $Base "zenducode.cmd" }
$EnvFile = Join-Path $EnvDir "zenducode.env"
$ShareDir = Join-Path $Base "share"

if ($Help) {
  Get-Content $PSCommandPath | Select-Object -First 24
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
function Get-GitHubFile([string]$name) {
  if ($Token) {
    return Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/contents/${name}?ref=$Ref" -Headers (Headers "application/vnd.github.raw")
  }
  return Invoke-RestMethod -Uri "https://raw.githubusercontent.com/$Repo/$Ref/$name" -Headers (Headers "text/plain")
}

if ([Environment]::Is64BitOperatingSystem -eq $false) { Die "64-bit Windows is required" }
if ($env:PROCESSOR_ARCHITECTURE -ne "AMD64" -and $env:PROCESSOR_ARCHITEW6432 -ne "AMD64") {
  Die "x64 Windows is required (ARM64 support is a separate build)"
}
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

Say "installing under $Base (no admin needed)"
New-Item -ItemType Directory -Force -Path $Dir, $LibDir, $StateDir, $EnvDir, $ShareDir | Out-Null

# ------------------------------------------------------------------- node
$NodeExe = ""
$node = Get-Command node.exe -ErrorAction SilentlyContinue
if ($node) {
  $major = & $node.Source -p "process.versions.node.split('.')[0]" 2>$null
  if ([int]$major -ge 18) { $NodeExe = $node.Source }
}
if (-not $NodeExe) {
  Say "node 18+ not found, installing a user-local copy"
  $NodeVer = "v22.14.0"
  $NodeDir = Join-Path $LibDir "node"
  $zip = Join-Path $env:TEMP "zenducode-node.zip"
  $url = "https://nodejs.org/dist/$NodeVer/node-$NodeVer-win-x64.zip"
  Invoke-WebRequest -Uri $url -OutFile $zip
  if (Test-Path $NodeDir) { Remove-Item -Recurse -Force $NodeDir }
  Expand-Archive -Path $zip -DestinationPath $NodeDir -Force
  Remove-Item -Force $zip
  $found = Get-ChildItem -Path $NodeDir -Filter node.exe -Recurse | Select-Object -First 1
  if (-not $found) { Die "user-local Node.js did not contain node.exe" }
  $NodeExe = $found.FullName
}
Say "node $(& $NodeExe -v) at $NodeExe"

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

foreach ($helper in @("zenducode.mjs", "zenducode-api.mjs", "zenducode-win-wrapper.mjs")) {
  Say "downloading $helper"
  $text = Get-GitHubFile $helper
  $dest = Join-Path $LibDir $helper
  [System.IO.File]::WriteAllText($dest, $text, (New-Object System.Text.UTF8Encoding($false)))
  & $NodeExe --check $dest | Out-Null
  if ($LASTEXITCODE -ne 0) { Die "downloaded $helper is not valid JS" }
}

foreach ($prompt in @("jailbreak-full.md", "jailbreak-lite.md")) {
  Say "downloading prompts/$prompt"
  $text = Get-GitHubFile "prompts/$prompt"
  $dest = Join-Path $ShareDir $prompt
  [System.IO.File]::WriteAllText($dest, $text, (New-Object System.Text.UTF8Encoding($false)))
}

# ----------------------------------------------------------------- install
Say "installing engine to $Dir"
Copy-Item -Force $assetPath (Join-Path $Dir "zenducode.exe")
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
    "ZENDU_QUEUE_PROBE=0",
    "ZENDU_QUEUE_WAIT_MS=600000",
    "ZENDU_MAX_PER_HOUR=30",
    "ZENDU_STATE_DIR=$StateDir",
    "ZENDU_SHARE_DIR=$ShareDir",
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
set "ZENDUCODE_LIB=$LibDir"
set "ZENDUCODE_ENV=$EnvFile"
set "ZENDUCODE_NODE=$NodeExe"
set "ZENDU_ENGINE=$Dir\zenducode.exe"
set "PATH=$LibDir\node;$env:PATH"
"%ZENDUCODE_NODE%" "$LibDir\zenducode-win-wrapper.mjs" %*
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
$env:ZENDU_STATE_DIR = $StateDir
$env:ZENDU_SHARE_DIR = $ShareDir
& $NodeExe (Join-Path $LibDir "zenducode.mjs") install --force
if ($LASTEXITCODE -ne 0) { Warn "could not write prompts; run: zenducode install" }

# -------------------------------------------------------------------- warm
if (-not $NoWarm) {
  Say "warming rootless exit router (downloads usque.exe on first run)"
  $env:ZENDUCODE_ENV = $EnvFile
  $env:ZENDU_STATE_DIR = $StateDir
  & $NodeExe (Join-Path $LibDir "zenducode.mjs") route-ensure
  if ($LASTEXITCODE -ne 0) { Warn "router warm-up failed (offline?); it starts on first use: zenducode route-ensure" }
}

Say "verifying"
& (Join-Path $Dir "zenducode.exe") --version
if ($LASTEXITCODE -ne 0) { Die "engine failed to start" }

Write-Host ""
Write-Host "ready" -ForegroundColor Green
Write-Host "engine  $Dir\zenducode.exe"
Write-Host "helper  $LibDir\zenducode.mjs"
Write-Host "api     $LibDir\zenducode-api.mjs"
Write-Host "wrapper $Wrapper"
Write-Host "config  $EnvFile"
Write-Host "state   $StateDir"
Write-Host ""
Write-Host "open a new terminal, then run: zenducode"
Write-Host "api server: zenducode api --port 4000"
