#!/bin/sh
# 独立 CLI 安装器：仅依赖 Linux 基础工具与 curl，不需要 Node.js/npm。
set -eu
DEFAULT_RELEASE_BASE=https://github.com/endless-sky-tech/endlesst-releases/releases
usage() {
  cat <<'HELP'
endlesst-cli installer (Linux glibc x64)
Usage: install.sh [options]
  --version <version|latest>  Select release (default: this installer's version)
  --package <executable>      Install an offline executable with adjacent .sha256
  --prefix <directory>        Install into <directory>/bin (default: ~/.local)
  --skill                     Install bundled Skill after CLI installation
  --uninstall                 Remove the executable; preserve config and Skill
  --dry-run                   Print actions without network or installation
  -h, --help                  Show help
Environment: ENDLESST_RELEASE_BASE, ENDLESST_CLI_VERSION,
             ENDLESST_CLI_PACKAGE, ENDLESST_CLI_PREFIX, ENDLESST_CLI_SKILL=1
HELP
}
die() { printf 'endlesst-cli install failed: %s\n' "$*" >&2; exit 1; }
default_version=__ENDLESST_INSTALL_VERSION__
case "$default_version" in __*) default_version=latest ;; esac
version=${ENDLESST_CLI_VERSION:-$default_version}
package=${ENDLESST_CLI_PACKAGE:-}
prefix=${ENDLESST_CLI_PREFIX:-$HOME/.local}
release_base=${ENDLESST_RELEASE_BASE:-$DEFAULT_RELEASE_BASE}
skill=${ENDLESST_CLI_SKILL:-0}
dry_run=0
uninstall=0
while [ $# -gt 0 ]; do
  case "$1" in
    --version|--package|--prefix)
      [ $# -ge 2 ] || die "$1 needs a value"
      case "$1" in --version) version=$2 ;; --package) package=$2 ;; --prefix) prefix=$2 ;; esac
      shift 2 ;;
    --version=*) version=${1#*=}; shift ;;
    --package=*) package=${1#*=}; shift ;;
    --prefix=*) prefix=${1#*=}; shift ;;
    --skill) skill=1; shift ;;
    --uninstall) uninstall=1; shift ;;
    --dry-run) dry_run=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "Unknown option: $1" ;;
  esac
done
[ -n "$prefix" ] || die 'Empty install prefix'
if [ "$version" != latest ]; then
  printf '%s\n' "$version" | LC_ALL=C grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$' || die 'Invalid release version'
fi
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) ;;
  *) die 'This installer supports Linux glibc x64. Use install.ps1 on Windows x64.' ;;
esac
bin_dir=$prefix/bin
target=$bin_dir/endlesst-cli
if [ "$uninstall" = 1 ]; then
  if [ "$dry_run" = 0 ]; then rm -f "$target"; fi
  printf 'Removed CLI executable: %s (config and Skill preserved)\n' "$target"
  exit 0
fi
while [ "${release_base%/}" != "$release_base" ]; do release_base=${release_base%/}; done
case "$release_base" in
  https://*) ;;
  http://*)
    authority=${release_base#http://}
    authority=${authority%%/*}
    case "$authority" in
      localhost|127.0.0.1|'[::1]') ;;
      localhost:*|127.0.0.1:*|'[::1]':*)
        port=${authority##*:}
        case "$port" in ''|*[!0-9]*) die 'Invalid loopback port' ;; esac
        [ "${#port}" -le 5 ] && [ "$port" -gt 0 ] && [ "$port" -le 65535 ] || die 'Invalid loopback port' ;;
      *) die 'Release channel must use https (http allowed only on loopback)' ;;
    esac ;;
  *) die 'Release channel must use https (http allowed only on loopback)' ;;
esac
if [ "$version" = latest ]; then
  file=endlesst-cli-linux-x64
  url=$release_base/latest/download/$file
else
  file=endlesst-cli-$version-linux-x64
  url=$release_base/download/v$version/$file
fi
if [ "$dry_run" = 1 ]; then
  printf 'Verify SHA-256 and install %s into %s\n' "${package:-$url}" "$target"
  exit 0
fi
command -v sha256sum >/dev/null 2>&1 || die 'sha256sum is required'
if [ -z "$package" ]; then command -v curl >/dev/null 2>&1 || die 'curl is required; use --package for offline installation'; fi
mkdir -p "$bin_dir"
stage=$(mktemp -d "$bin_dir/.endlesst-cli-install.XXXXXX")
trap 'rm -rf "$stage"' EXIT
trap 'exit 1' HUP INT TERM
if [ -n "$package" ]; then
  [ -f "$package" ] && [ -f "$package.sha256" ] || die 'Offline executable and adjacent .sha256 are required'
  cp "$package" "$stage/endlesst-cli"
  cp "$package.sha256" "$stage/checksum"
else
  curl -fSL --proto '=https,http' --proto-redir '=https' --connect-timeout 15 --max-time 300 --max-filesize 268435456 "$url" -o "$stage/endlesst-cli"
  curl -fsSL --proto '=https,http' --proto-redir '=https' --connect-timeout 15 --max-time 30 --max-filesize 1024 "$url.sha256" -o "$stage/checksum"
fi
read -r expected remainder < "$stage/checksum"
[ "${#expected}" = 64 ] || die 'Invalid SHA-256 file'
case "$expected" in *[!0-9a-f]*) die 'Invalid SHA-256 file' ;; esac
actual=$(sha256sum "$stage/endlesst-cli")
actual=${actual%% *}
[ "$actual" = "$expected" ] || die 'SHA-256 mismatch; current CLI preserved'
chmod 755 "$stage/endlesst-cli"
installed=$("$stage/endlesst-cli" --version) || die 'Cannot run candidate executable; current CLI preserved'
printf '%s\n' "$installed" | LC_ALL=C grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$' || die 'Invalid candidate version'
[ "$version" = latest ] || [ "$installed" = "$version" ] || die 'Candidate version mismatch; current CLI preserved'
mv -f "$stage/endlesst-cli" "$target"
printf 'Installed endlesst-cli %s: %s\n' "$installed" "$target"
case ":${PATH:-}:" in *":$bin_dir:"*) ;; *) printf 'Add %s to PATH or use the absolute executable path.\n' "$bin_dir" ;; esac
resolved=$(command -v endlesst-cli || true)
if [ -n "$resolved" ] && [ "$resolved" != "$target" ]; then printf 'PATH resolves %s first. Prepend %s to PATH.\n' "$resolved" "$bin_dir"; fi
if [ "$skill" = 1 ]; then "$target" skill install || printf 'Skill installation failed; retry endlesst-cli skill install.\n' >&2; fi
printf 'Next: endlesst-cli --help\nUpdate: endlesst-cli update\n'
