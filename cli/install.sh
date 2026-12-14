#!/bin/sh
#
# install.sh — install or upgrade the OpenAWork CLI (`oaw`) on Linux and macOS.
#
# Usage
#   curl -fsSL <base>/install.sh | sh
#   sh install.sh                      # install the latest release
#   sh install.sh --version v1.0.45    # install a specific tag
#   sh install.sh --help
#
# Environment
#   OAW_INSTALL_DIR       Target directory. Default: ~/.local/bin, then ~/bin.
#   OAW_RELEASE_BASE_URL  Base URL that serves the release artifacts.
#                         Default: https://github.com/Await-d/OpenAWork/releases/download
#   OAW_VERSION           Same as --version. The flag wins when both are set.
#   OAW_SKIP_VERIFY       Set to 1 to install even when no checksum can be found.
#                         A *mismatching* checksum always aborts.
#
# Artifact naming (emitted by .github/workflows/release-cli.yml)
#   <base>/v<version>/oaw-<version>-<os>-<arch>
#   <base>/v<version>/oaw-<version>-<os>-<arch>.sha256   (optional sidecar)
#     <os>   ∈ linux | macos
#     <arch> ∈ x86_64 | aarch64
#   The `.sha256` file is either a bare hex digest or `sha256sum`-style
#   "<hex>  <filename>"; only the first field is read.
#   The built-in updater (`oaw update`) resolves the same layout through the
#   GitHub Releases API, so the two install paths can never drift apart.
#
# Notes
#   - POSIX sh, `set -eu`, never escalates privileges. If the target directory is
#     not writable, this script tells you what to do and exits non-zero.
#   - Re-running is safe: the new binary is staged next to the target and renamed
#     over it, so an interrupted run never leaves a truncated `oaw`.
#   - The CLI also ships a built-in updater (`oaw update`). It writes the new binary
#     over the one it is running from, so it upgrades this script's ~/.local/bin/oaw
#     in place (falling back to ~/.oaw/bin/oaw when that directory is not writable).
#     Both paths download from the same GitHub Releases, so they are interchangeable.

set -eu

DEFAULT_RELEASE_BASE_URL="https://github.com/Await-d/OpenAWork/releases/download"
DEFAULT_LATEST_API_URL="https://api.github.com/repos/Await-d/OpenAWork/releases/latest"
BINARY_NAME="oaw"
PROGRAM="install.sh"

VERSION=""
RELEASE_BASE_URL="${OAW_RELEASE_BASE_URL:-$DEFAULT_RELEASE_BASE_URL}"
LATEST_API_URL="${OAW_LATEST_API_URL:-$DEFAULT_LATEST_API_URL}"
SKIP_VERIFY="${OAW_SKIP_VERIFY:-0}"

# ---------------------------------------------------------------------------
# output helpers
# ---------------------------------------------------------------------------

info() {
    printf '%s: %s\n' "$PROGRAM" "$*"
}

warn() {
    printf '%s: warning: %s\n' "$PROGRAM" "$*" >&2
}

die() {
    printf '%s: error: %s\n' "$PROGRAM" "$*" >&2
    exit 1
}

usage() {
    cat <<'EOF'
Install or upgrade the OpenAWork CLI (`oaw`) on Linux and macOS.

Usage:
  install.sh [--version <tag>] [--help]

Options:
  --version <tag>   Release tag to install, e.g. v1.0.45 or 1.0.45.
                    Defaults to the latest release.
  -h, --help        Show this help.

Environment:
  OAW_INSTALL_DIR       Install directory (default: ~/.local/bin, then ~/bin).
  OAW_RELEASE_BASE_URL  Base URL serving the release artifacts.
  OAW_VERSION           Same as --version; the flag wins.
  OAW_SKIP_VERIFY=1     Install without a checksum when none is published.
EOF
}

# ---------------------------------------------------------------------------
# argument parsing (POSIX: no `local`, no arrays)
# ---------------------------------------------------------------------------

while [ "$#" -gt 0 ]; do
    case "$1" in
        --version)
            [ "$#" -ge 2 ] || die "--version needs a tag, e.g. --version v1.0.45"
            VERSION="$2"
            shift 2
            ;;
        --version=*)
            VERSION="${1#--version=}"
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            die "unknown argument: $1 (try --help)"
            ;;
    esac
done

if [ -z "$VERSION" ] && [ -n "${OAW_VERSION:-}" ]; then
    VERSION="$OAW_VERSION"
fi

# Accept both `1.0.45` and `v1.0.45`; the download path always uses the `v` form.
normalize_version() {
    case "$1" in
        v*) printf '%s' "${1#v}" ;;
        *)  printf '%s' "$1" ;;
    esac
}

# ---------------------------------------------------------------------------
# platform detection
# ---------------------------------------------------------------------------

detect_os() {
    uname_s=$(uname -s 2>/dev/null || printf 'unknown')
    case "$uname_s" in
        Linux)  printf 'linux' ;;
        Darwin) printf 'macos' ;;
        MINGW*|MSYS*|CYGWIN*|Windows_NT)
            die "this is the POSIX installer; on Windows run install.ps1 in PowerShell"
            ;;
        *) die "unsupported operating system: $uname_s (Linux and macOS only)" ;;
    esac
}

detect_arch() {
    uname_m=$(uname -m 2>/dev/null || printf 'unknown')
    case "$uname_m" in
        x86_64|amd64)   printf 'x86_64' ;;
        arm64|aarch64)  printf 'aarch64' ;;
        *) die "unsupported CPU architecture: $uname_m (x86_64 and aarch64 only)" ;;
    esac
}

# ---------------------------------------------------------------------------
# HTTP: curl first, wget as a fallback
# ---------------------------------------------------------------------------

have() {
    command -v "$1" >/dev/null 2>&1
}

# http_get <url> <dest-file>
http_get() {
    if have curl; then
        curl -fsSL --retry 3 --retry-delay 1 -o "$2" "$1"
    elif have wget; then
        wget -q -O "$2" "$1"
    else
        die "neither curl nor wget is available; install one of them first"
    fi
}

# http_get_stdout <url> — used for the tiny GitHub API response.
http_get_stdout() {
    if have curl; then
        curl -fsSL --retry 3 --retry-delay 1 "$1"
    elif have wget; then
        wget -q -O - "$1"
    else
        die "neither curl nor wget is available; install one of them first"
    fi
}

# ---------------------------------------------------------------------------
# latest-release resolution
# ---------------------------------------------------------------------------

# Reads `"tag_name": "v1.0.45"` out of the GitHub releases API without needing jq.
resolve_latest_tag() {
    response=$(http_get_stdout "$LATEST_API_URL") || \
        die "could not query $LATEST_API_URL; pass --version <tag> to skip this lookup"

    tag=$(printf '%s' "$response" \
        | tr ',' '\n' \
        | grep '"tag_name"' \
        | head -n 1 \
        | sed -e 's/.*"tag_name"[[:space:]]*:[[:space:]]*"//' -e 's/".*//')

    [ -n "$tag" ] || die "the release API response had no tag_name; pass --version <tag>"
    printf '%s' "$tag"
}

# ---------------------------------------------------------------------------
# checksum verification
# ---------------------------------------------------------------------------

# sha256_of <file> — prints the lowercase hex digest.
sha256_of() {
    if have sha256sum; then
        sha256sum "$1" | cut -d' ' -f1
    elif have shasum; then
        shasum -a 256 "$1" | cut -d' ' -f1
    elif have openssl; then
        openssl dgst -sha256 "$1" | sed 's/^.*= //'
    else
        printf ''
    fi
}

# ---------------------------------------------------------------------------
# main
# ---------------------------------------------------------------------------

OS=$(detect_os)
ARCH=$(detect_arch)

if [ -n "$VERSION" ]; then
    VERSION_PLAIN=$(normalize_version "$VERSION")
    TAG="v$VERSION_PLAIN"
else
    TAG=$(resolve_latest_tag)
    VERSION_PLAIN=$(normalize_version "$TAG")
    TAG="v$VERSION_PLAIN"
fi

[ -n "$VERSION_PLAIN" ] || die "could not determine which version to install"

ARTIFACT="${BINARY_NAME}-${VERSION_PLAIN}-${OS}-${ARCH}"
BASE="${RELEASE_BASE_URL%/}/$TAG"
ARTIFACT_URL="$BASE/$ARTIFACT"
CHECKSUM_URL="$ARTIFACT_URL.sha256"

info "installing $BINARY_NAME $VERSION_PLAIN ($OS-$ARCH)"

# --- pick the install directory -------------------------------------------------
# Preference order: $OAW_INSTALL_DIR, then ~/.local/bin, then ~/bin. The first
# candidate that can actually be created and written to wins; a candidate that
# exists but is not writable is skipped rather than fatal, so a root-owned
# ~/.local/bin does not block an install into ~/bin.

is_usable_dir() {
    [ -n "$1" ] || return 1
    mkdir -p "$1" 2>/dev/null || return 1
    [ -d "$1" ] && [ -w "$1" ]
}

if [ -n "${OAW_INSTALL_DIR:-}" ]; then
    INSTALL_DIR="$OAW_INSTALL_DIR"
    is_usable_dir "$INSTALL_DIR" || die "OAW_INSTALL_DIR=$INSTALL_DIR could not be created or is not writable. This script does not use sudo."
else
    [ -n "${HOME:-}" ] || die "HOME is not set; set OAW_INSTALL_DIR to choose an install directory"

    INSTALL_DIR=""
    for candidate in "$HOME/.local/bin" "$HOME/bin"; do
        if is_usable_dir "$candidate"; then
            INSTALL_DIR="$candidate"
            break
        fi
        warn "$candidate is not writable; trying the next location"
    done

    [ -n "$INSTALL_DIR" ] || die "neither $HOME/.local/bin nor $HOME/bin is writable. Set OAW_INSTALL_DIR to a directory you own."
fi

# --- download into a staging file next to the target ----------------------------
# Same directory means the final rename is atomic and never crosses filesystems.

STAGE="$INSTALL_DIR/.$BINARY_NAME.stage.$$"
TARGET="$INSTALL_DIR/$BINARY_NAME"
CHECKSUM_FILE="$INSTALL_DIR/.$BINARY_NAME.sha256.$$"

cleanup() {
    rm -f "$STAGE" "$CHECKSUM_FILE"
}
trap cleanup EXIT INT TERM

info "downloading $ARTIFACT_URL"
http_get "$ARTIFACT_URL" "$STAGE" || die "download failed: $ARTIFACT_URL"

[ -s "$STAGE" ] || die "downloaded file is empty: $ARTIFACT_URL"

# --- checksum -------------------------------------------------------------------

EXPECTED=""
if http_get "$CHECKSUM_URL" "$CHECKSUM_FILE" 2>/dev/null; then
    EXPECTED=$(cut -d' ' -f1 "$CHECKSUM_FILE" 2>/dev/null | head -n 1 | tr -d '\r')
fi

if [ -n "$EXPECTED" ]; then
    ACTUAL=$(sha256_of "$STAGE")
    if [ -z "$ACTUAL" ]; then
        warn "no sha256 tool found (sha256sum / shasum / openssl); skipping verification"
    elif [ "$ACTUAL" != "$EXPECTED" ]; then
        die "checksum mismatch for $ARTIFACT
  expected: $EXPECTED
  actual:   $ACTUAL
Refusing to install. Re-run, or download $ARTIFACT_URL manually and verify it yourself."
    else
        info "checksum verified"
    fi
elif [ "$SKIP_VERIFY" = "1" ]; then
    warn "no checksum published at $CHECKSUM_URL; installing unverified (OAW_SKIP_VERIFY=1)"
else
    warn "no checksum published at $CHECKSUM_URL; installing unverified"
    warn "set OAW_SKIP_VERIFY=1 to silence this warning"
fi

# --- install --------------------------------------------------------------------

chmod 755 "$STAGE" || die "could not mark $STAGE executable"

# Rename over the target: an upgrade replaces the old binary in one step, and a
# concurrent `oaw` process keeps running off the now-unlinked inode.
mv -f "$STAGE" "$TARGET" || die "could not move the binary into $TARGET"

info "installed $TARGET"

# --- PATH advice ----------------------------------------------------------------

case ":${PATH:-}:" in
    *":$INSTALL_DIR:"*)
        on_path=1
        ;;
    *)
        on_path=0
        ;;
esac

if [ "$on_path" -eq 0 ]; then
    printf '\n%s: %s is not on your PATH. Add it:\n\n' "$PROGRAM" "$INSTALL_DIR" >&2
    printf '  # for POSIX sh / bash / zsh\n' >&2
    # $PATH must stay literal here: this is advice to paste, not something to expand.
    # shellcheck disable=SC2016
    printf '  export PATH="%s:$PATH"\n\n' "$INSTALL_DIR" >&2
    printf '  # for fish\n' >&2
    printf '  fish_add_path %s\n\n' "$INSTALL_DIR" >&2
    printf 'Then restart your shell or re-source your profile.\n' >&2
fi

# --- shadowing check ------------------------------------------------------------
# `oaw update` (the built-in updater) owns ~/.oaw/bin/oaw. If that file exists and
# resolves before $INSTALL_DIR on PATH, the user will keep running the old build
# and blame this script.

MANAGED_HOME="${OAW_HOME:-${HOME:-}/.oaw}"
MANAGED_BIN="$MANAGED_HOME/bin/$BINARY_NAME"
if [ -f "$MANAGED_BIN" ] && [ "$MANAGED_BIN" != "$TARGET" ]; then
    warn "a second copy exists at $MANAGED_BIN (the managed fallback used by \`oaw update\`)"
    warn "\`oaw update\` now rewrites the binary it is running from, so this one is stale"
    warn "remove it to avoid confusion about which copy you are running"
fi

printf '\nDone. Verify with:\n  %s --version\n' "$TARGET"
