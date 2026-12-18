# ZenduCode installer -- Windows x64. No admin required.
#   powershell -ExecutionPolicy Bypass -File install.ps1
param(
  [string]$Tag = "v1.1",
  [string]$Ref = "main",
  [string]$Dir = (Join-Path $env:LOCALAPPDATA "zenducode"),
  [string]$BinDir = (Join-Path $env:USERPROFILE ".local\bin"),
  [switch]$NoPath
)
$ErrorActionPreference = "Stop"
$Repo = "ntl1572111-eng/zenducode"
if (-not [Environment]::Is64BitOperatingSystem) { throw "Windows x64 is required" }

function Say($msg) { Write-Host ">> $msg" }
function Fetch($url, $dest) {
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dest) | Out-Null
  Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $dest
}

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { throw "Node.js 18+ is required for the ZenduCode helper" }
$major = [int]((& node -p "process.versions.node.split('.')[0]") -as [string])
if ($major -lt 18) { throw "Node.js 18+ is required (found $major)" }

$lib = Join-Path $Dir "lib"
$bin = Join-Path $Dir "bin"
$share = Join-Path $Dir "share"
$state = Join-Path $Dir "state"
$cfgDir = Join-Path $env:USERPROFILE ".config\zenducode"
$envFile = Join-Path $cfgDir "zenducode.env"

Say "downloading zenducode-windows-x64.exe (release $Tag)"
Fetch "https://github.com/$Repo/releases/download/$Tag/zenducode-windows-x64.exe" (Join-Path $bin "zenducode.exe")

foreach ($name in @("zenducode.mjs", "zenducode-api.mjs")) {
  Say "downloading $name"
  Fetch "https://raw.githubusercontent.com/$Repo/$Ref/$name" (Join-Path $lib $name)
}
foreach ($name in @("jailbreak-full.md", "jailbreak-lite.md")) {
  Say "downloading prompts/$name"
  Fetch "https://raw.githubusercontent.com/$Repo/$Ref/prompts/$name" (Join-Path $share $name)
}

New-Item -ItemType Directory -Force -Path $cfgDir, $state, $BinDir | Out-Null
if (-not (Test-Path $envFile)) {
  @"
# ZenduCode configuration (Windows).
ZENDU_ENGINE=$bin\zenducode.exe
ZENDU_MODEL=opencode/deepseek-v4.1-flash-free
ZENDU_STATE_DIR=$state
ZENDU_SHARE_DIR=$share
ZENDU_ROUTE_BACKEND=rootless
export OPENCODE_RESUME_COMMAND=zenducode
"@ | Set-Content -Path $envFile -Encoding ASCII
  Say "wrote $envFile"
}

$wrapper = @'
@echo off
setlocal EnableExtensions
set "ZC_LIB=__ZC_HOME__\lib\zenducode.mjs"
if not defined ZENDUCODE_ENV set "ZENDUCODE_ENV=%USERPROFILE%\.config\zenducode\zenducode.env"
set "ZC_CMD=%~1"
if "%ZC_CMD%"=="" goto engine
for %%A in (reset route route-ensure ensure-route route-stop route-serve api status ip probe doctor warp tunnel web watch history clean env settings jailbreak prompt theme install logo banner help version --help -h --version -v service) do if /I "%ZC_CMD%"=="%%~A" goto helper
goto engine
:helper
node "%ZC_LIB%" %*
exit /b %ERRORLEVEL%
:engine
node "%ZC_LIB%" jailbreak sync --quiet >nul 2>&1
if not defined ZENDU_ENGINE set "ZENDU_ENGINE=__ZC_HOME__\bin\zenducode.exe"
if not defined ZENDU_MODEL set "ZENDU_MODEL=opencode/deepseek-v4.1-flash-free"
"%ZENDU_ENGINE%" %*
exit /b %ERRORLEVEL%
'@
$wrapper = $wrapper.Replace("__ZC_HOME__", $Dir)
$cmdPath = Join-Path $BinDir "zenducode.cmd"
[IO.File]::WriteAllText($cmdPath, $wrapper, [Text.Encoding]::ASCII)
Say "wrote $cmdPath"

$env:ZENDUCODE_ENV = $envFile
$env:ZENDU_STATE_DIR = $state
$env:ZENDU_SHARE_DIR = $share
& node (Join-Path $lib "zenducode.mjs") install --force

if (-not $NoPath) {
  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if (-not ($userPath -split ";" | Where-Object { $_ -ieq $BinDir })) {
    [Environment]::SetEnvironmentVariable("Path", (($userPath, $BinDir) -join ";").TrimStart(";"), "User")
    Say "added $BinDir to the user PATH (open a new terminal)"
  }
}
Write-Host ""
Write-Host "ready  run: zenducode"
Write-Host "api:   zenducode api --port 4000"
Write-Host "jb:    zenducode jailbreak show"
