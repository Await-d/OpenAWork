<#
.SYNOPSIS
    Install or upgrade the OpenAWork CLI (`oaw`) on Windows.

.DESCRIPTION
    Downloads a release binary, verifies its checksum when the release publishes one,
    and installs it into $env:OAW_INSTALL_DIR (default: $HOME\.local\bin, then $HOME\bin).

    Re-running is safe: it upgrades in place. If the target `oaw.exe` is currently
    running, the script renames it aside first, then tells you to restart the shell.

.PARAMETER Version
    Release tag to install, e.g. `v1.0.45` or `1.0.45`. Defaults to the latest release.

.PARAMETER Help
    Show this help.

.EXAMPLE
    irm <base>/install.ps1 | iex

.EXAMPLE
    .\install.ps1 -Version v1.0.45

.NOTES
    Artifact naming (emitted by .github/workflows/release-cli.yml):
        <base>/v<version>/oaw-<version>-<os>-<arch>.exe
        <base>/v<version>/oaw-<version>-<os>-<arch>.exe.sha256   (optional sidecar)
          <os>   in  linux | macos | windows
          <arch> in  x86_64 | aarch64
    The `.sha256` file is either a bare hex digest or `sha256sum`-style
    "<hex>  <filename>"; only the first field is read.
    The built-in updater (`oaw update`) resolves the same layout through the
    GitHub Releases API, so the two install paths can never drift apart.

    Environment:
        OAW_INSTALL_DIR       Install directory. Default: $HOME\.local\bin, then $HOME\bin.
        OAW_RELEASE_BASE_URL  Base URL serving the release artifacts.
                              Default: https://github.com/Await-d/OpenAWork/releases/download
        OAW_VERSION           Same as -Version; the parameter wins.
        OAW_SKIP_VERIFY=1     Install without a checksum when none is published.
                              A *mismatching* checksum always aborts.

    The CLI also ships a built-in updater (`oaw update`). It writes the new binary
    over the one it is running from, so it upgrades this script's install in place
    (falling back to $HOME\.oaw\bin\oaw.exe when that directory is not writable).
    Both paths download from the same GitHub Releases, so they are interchangeable.
#>

#Requires -Version 5.1

[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [string]$Version,

    [Alias('h', '?')]
    [switch]$Help
)

$ErrorActionPreference = 'Stop'

$Program              = 'install.ps1'
$BinaryName           = 'oaw'
$DefaultReleaseBaseUrl = 'https://github.com/Await-d/OpenAWork/releases/download'
$DefaultLatestApiUrl  = 'https://api.github.com/repos/Await-d/OpenAWork/releases/latest'

$ReleaseBaseUrl = if ($env:OAW_RELEASE_BASE_URL) { $env:OAW_RELEASE_BASE_URL } else { $DefaultReleaseBaseUrl }
$LatestApiUrl   = if ($env:OAW_LATEST_API_URL)   { $env:OAW_LATEST_API_URL }   else { $DefaultLatestApiUrl }
$SkipVerify     = $env:OAW_SKIP_VERIFY -eq '1'

if (-not $Version -and $env:OAW_VERSION) { $Version = $env:OAW_VERSION }

# ---------------------------------------------------------------------------
# output helpers
# ---------------------------------------------------------------------------

function Write-Info([string]$Message) {
    Write-Host "${Program}: $Message"
}

function Write-Warn([string]$Message) {
    Write-Host "${Program}: warning: $Message" -ForegroundColor Yellow
}

function Fail([string]$Message) {
    Write-Host "${Program}: error: $Message" -ForegroundColor Red
    exit 1
}

# install.sh 的镜像。那边遇到 Windows 会明确拒绝并指向本脚本（`MINGW*|MSYS*|CYGWIN*`
# 分支），这边遇到非 Windows 也要明确拒绝并指回去 —— 否则 `pwsh install.ps1` 在 Linux
# 上会一路走到下载 `oaw-<ver>-windows-x86_64.exe`，然后在 Linux 上装一个 .exe，
# 失败点落在离原因很远的地方。
#
# 不能直接写 `if (-not $IsWindows)`：`$IsWindows` 是 PowerShell Core 才有的变量，
# Windows PowerShell 5.1 里它是 $null，而 `-not $null` 为真 —— 那样会把每一个 5.1
# 用户都挡在门外。先确认 PSEdition 是 Core，再判平台。
if ($PSVersionTable.PSEdition -eq 'Core' -and -not $IsWindows) {
    Fail 'this is the PowerShell installer for Windows; on Linux or macOS run install.sh instead'
}

if ($Help) {
    # Self-contained on purpose: `irm ... | iex` has no $PSCommandPath to feed Get-Help.
    @'
Install or upgrade the OpenAWork CLI (oaw) on Windows.

Usage:
  .\install.ps1 [-Version <tag>] [-Help]

Parameters:
  -Version <tag>   Release tag to install, e.g. v1.0.45 or 1.0.45.
                   Defaults to the latest release.
  -Help            Show this help.

Environment:
  OAW_INSTALL_DIR       Install directory (default: $HOME\.local\bin, then $HOME\bin).
  OAW_RELEASE_BASE_URL  Base URL serving the release artifacts.
  OAW_VERSION           Same as -Version; the parameter wins.
  OAW_SKIP_VERIFY=1     Install without a checksum when none is published.
'@ | Write-Host
    exit 0
}

# ---------------------------------------------------------------------------
# platform detection
# ---------------------------------------------------------------------------

function Get-OsToken {
    # This script only ever runs on Windows; the token must match install.sh's
    # vocabulary so one CI job can name both artifacts.
    return 'windows'
}

function Get-ArchToken {
    $arch = $env:PROCESSOR_ARCHITECTURE
    if (-not $arch) { $arch = $env:PROCESSOR_ARCHITEW6432 }
    switch ($arch.ToUpperInvariant()) {
        'AMD64' { return 'x86_64' }
        'X86' {
            Fail "32-bit Windows is not supported (PROCESSOR_ARCHITECTURE=$arch)"
        }
        'ARM64' { return 'aarch64' }
        default {
            Fail "unsupported CPU architecture: $arch (x86_64 and aarch64 only)"
        }
    }
}

# ---------------------------------------------------------------------------
# HTTP
# ---------------------------------------------------------------------------

function Get-Text([string]$Url) {
    try {
        $response = Invoke-WebRequest -Uri $Url -UseBasicParsing -ErrorAction Stop
        return $response.Content
    } catch {
        throw "GET $Url failed: $($_.Exception.Message)"
    }
}

function Get-File([string]$Url, [string]$Destination) {
    try {
        Invoke-WebRequest -Uri $Url -OutFile $Destination -UseBasicParsing -ErrorAction Stop
    } catch {
        throw "download failed: $Url ($($_.Exception.Message))"
    }
}

# ---------------------------------------------------------------------------
# latest-release resolution
# ---------------------------------------------------------------------------

function Resolve-LatestTag {
    try {
        $raw = Get-Text $LatestApiUrl
    } catch {
        Fail "could not query $LatestApiUrl; pass -Version <tag> to skip this lookup. $($_.Exception.Message)"
    }
    try {
        $tag = ($raw | ConvertFrom-Json).tag_name
    } catch {
        Fail "the release API response was not JSON; pass -Version <tag>"
    }
    if (-not $tag) { Fail "the release API response had no tag_name; pass -Version <tag>" }
    return [string]$tag
}

function Normalize-Version([string]$Value) {
    # Accept both `1.0.45` and `v1.0.45`; the download path always uses the `v` form.
    if ($Value -match '^[vV](.+)$') { return $Matches[1] }
    return $Value
}

# ---------------------------------------------------------------------------
# main
# ---------------------------------------------------------------------------

$OsToken   = Get-OsToken
$ArchToken = Get-ArchToken

if ($Version) {
    $VersionPlain = Normalize-Version $Version
} else {
    $VersionPlain = Normalize-Version (Resolve-LatestTag)
}

if (-not $VersionPlain) { Fail 'could not determine which version to install' }

$Tag         = "v$VersionPlain"
$Artifact    = "$BinaryName-$VersionPlain-$OsToken-$ArchToken.exe"
$Base        = $ReleaseBaseUrl.TrimEnd('/') + "/$Tag"
$ArtifactUrl = "$Base/$Artifact"
$ChecksumUrl = "$ArtifactUrl.sha256"

Write-Info "installing $BinaryName $VersionPlain ($OsToken-$ArchToken)"

# --- pick the install directory -------------------------------------------------

function Test-UsableDir([string]$Path) {
    if (-not $Path) { return $false }
    try {
        if (-not (Test-Path -LiteralPath $Path)) {
            New-Item -ItemType Directory -Path $Path -Force | Out-Null
        }
        return (Test-Path -LiteralPath $Path -PathType Container)
    } catch {
        return $false
    }
}

if ($env:OAW_INSTALL_DIR) {
    $InstallDir = $env:OAW_INSTALL_DIR
    if (-not (Test-UsableDir $InstallDir)) {
        Fail "OAW_INSTALL_DIR=$InstallDir could not be created. Pick a directory you own."
    }
} else {
    if (-not $HOME) { Fail 'HOME is not set; set OAW_INSTALL_DIR to choose an install directory' }
    $InstallDir = $null
    foreach ($candidate in @((Join-Path $HOME '.local\bin'), (Join-Path $HOME 'bin'))) {
        if (Test-UsableDir $candidate) {
            $InstallDir = $candidate
            break
        }
        Write-Warn "$candidate is not usable; trying the next location"
    }
    if (-not $InstallDir) {
        Fail "neither $HOME\.local\bin nor $HOME\bin is usable. Set OAW_INSTALL_DIR to a directory you own."
    }
}

$Target       = Join-Path $InstallDir "$BinaryName.exe"
$Stage        = Join-Path $InstallDir ".$BinaryName.stage.$PID.exe"
$ChecksumFile = Join-Path $InstallDir ".$BinaryName.sha256.$PID"

function Remove-Staging {
    foreach ($path in @($Stage, $ChecksumFile)) {
        if (Test-Path -LiteralPath $path) {
            Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
        }
    }
}

try {
    # --- download into a staging file next to the target ------------------------
    Write-Info "downloading $ArtifactUrl"
    try {
        Get-File $ArtifactUrl $Stage
    } catch {
        Fail $_.Exception.Message
    }

    if (-not (Test-Path -LiteralPath $Stage)) { Fail "downloaded file is missing: $ArtifactUrl" }
    if ((Get-Item -LiteralPath $Stage).Length -eq 0) { Fail "downloaded file is empty: $ArtifactUrl" }

    # --- checksum ---------------------------------------------------------------
    $Expected = $null
    try {
        Get-File $ChecksumUrl $ChecksumFile
        if (Test-Path -LiteralPath $ChecksumFile) {
            $first = (Get-Content -LiteralPath $ChecksumFile -TotalCount 1)
            if ($first) { $Expected = ($first -split '\s+')[0].Trim().ToLowerInvariant() }
        }
    } catch {
        # A missing sidecar is not an error; a present-but-wrong one is.
        $Expected = $null
    }

    if ($Expected) {
        $Actual = (Get-FileHash -LiteralPath $Stage -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($Actual -ne $Expected) {
            Fail @"
checksum mismatch for $Artifact
  expected: $Expected
  actual:   $Actual
Refusing to install. Re-run, or download $ArtifactUrl manually and verify it yourself.
"@
        }
        Write-Info 'checksum verified'
    } elseif ($SkipVerify) {
        Write-Warn "no checksum published at $ChecksumUrl; installing unverified (OAW_SKIP_VERIFY=1)"
    } else {
        Write-Warn "no checksum published at $ChecksumUrl; installing unverified"
        Write-Warn 'set OAW_SKIP_VERIFY=1 to silence this warning'
    }

    # --- install ----------------------------------------------------------------
    # Windows cannot overwrite a running .exe, but it can rename one. Park the old
    # binary aside, move the new one in, then delete the parked copy if possible.
    $Backup = $null
    if (Test-Path -LiteralPath $Target) {
        $Backup = "$Target.old.$PID"
        try {
            Move-Item -LiteralPath $Target -Destination $Backup -Force -ErrorAction Stop
        } catch {
            Fail "could not replace $Target (is oaw.exe running?). Close it and re-run. $($_.Exception.Message)"
        }
    }

    try {
        Move-Item -LiteralPath $Stage -Destination $Target -Force -ErrorAction Stop
    } catch {
        if ($Backup -and (Test-Path -LiteralPath $Backup)) {
            Move-Item -LiteralPath $Backup -Destination $Target -Force -ErrorAction SilentlyContinue
        }
        Fail "could not move the binary into $Target. $($_.Exception.Message)"
    }

    if ($Backup -and (Test-Path -LiteralPath $Backup)) {
        Remove-Item -LiteralPath $Backup -Force -ErrorAction SilentlyContinue
        if (Test-Path -LiteralPath $Backup) {
            Write-Warn "could not delete the previous binary at $Backup (still in use); remove it after restarting"
        }
    }

    Write-Info "installed $Target"
} finally {
    Remove-Staging
}

# --- PATH advice ----------------------------------------------------------------

$onPath = $false
if ($env:PATH) {
    foreach ($entry in $env:PATH.Split(';')) {
        if ($entry -and ($entry.TrimEnd('\') -ieq $InstallDir.TrimEnd('\'))) { $onPath = $true; break }
    }
}

if (-not $onPath) {
    Write-Host ''
    Write-Host "${Program}: $InstallDir is not on your PATH. Add it:" -ForegroundColor Yellow
    Write-Host ''
    Write-Host '  # for this PowerShell session only'
    Write-Host "  `$env:PATH = `"$InstallDir;`$env:PATH`""
    Write-Host ''
    Write-Host '  # permanently, for your user account'
    Write-Host "  [Environment]::SetEnvironmentVariable('PATH', `"$InstallDir;`" + [Environment]::GetEnvironmentVariable('PATH', 'User'), 'User')"
    Write-Host ''
    Write-Host 'Then open a new terminal.'
    Write-Host ''
}

# --- shadowing check ------------------------------------------------------------
# `oaw update` (the built-in updater) rewrites the binary it is running from, and
# only falls back to $HOME\.oaw\bin\oaw.exe when that directory is not writable.
# A leftover copy there is stale.

$ManagedHome = if ($env:OAW_HOME) { $env:OAW_HOME } else { Join-Path $HOME '.oaw' }
$ManagedBin  = Join-Path $ManagedHome "bin\$BinaryName.exe"
if ((Test-Path -LiteralPath $ManagedBin) -and ($ManagedBin -ne $Target)) {
    Write-Warn "a second copy exists at $ManagedBin (the managed fallback used by ``oaw update``)"
    Write-Warn '``oaw update`` now rewrites the binary it is running from, so this one is stale'
    Write-Warn 'remove it to avoid confusion about which copy you are running'
}

Write-Host ''
Write-Host 'Done. Verify with:'
Write-Host "  & '$Target' --version"
