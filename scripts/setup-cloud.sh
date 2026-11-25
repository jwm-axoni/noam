#!/bin/sh
# Installs the tools the commit and push hooks need in a fresh cloud or CI
# container, without asking. Safe to run any number of times.
#
# Today that is gitleaks, pinned to the same version the publication-readiness
# workflow uses, downloaded from the official GitHub release and checked
# against the SHA-256 pinned below before it is installed. A checksum mismatch
# stops the install: the hooks then refuse to commit, exactly as before.
#
# Usage: sh scripts/setup-cloud.sh   (NOAM_TOOLS_BIN=<dir> picks the install folder;
# the default is /usr/local/bin when writable, else ~/.local/bin)
set -eu

GITLEAKS_VERSION=8.30.1

if command -v gitleaks >/dev/null 2>&1; then
  exit 0
fi

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) asset=linux_x64; sum=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb ;;
  Linux-aarch64 | Linux-arm64) asset=linux_arm64; sum=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080 ;;
  Darwin-arm64) asset=darwin_arm64; sum=b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5 ;;
  Darwin-x86_64) asset=darwin_x64; sum=dfe101a4db2255fc85120ac7f3d25e4342c3c20cf749f2c20a18081af1952709 ;;
  *)
    echo "setup-cloud: no pinned gitleaks build for $(uname -s) $(uname -m). Install it by hand: https://github.com/gitleaks/gitleaks#installing" >&2
    exit 1
    ;;
esac

if [ -n "${NOAM_TOOLS_BIN:-}" ]; then
  bin_dir=$NOAM_TOOLS_BIN
  mkdir -p "$bin_dir"
elif [ -w /usr/local/bin ]; then
  bin_dir=/usr/local/bin
else
  bin_dir="$HOME/.local/bin"
  mkdir -p "$bin_dir"
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

archive="gitleaks_${GITLEAKS_VERSION}_${asset}.tar.gz"
url="https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/${archive}"
echo "setup-cloud: installing gitleaks ${GITLEAKS_VERSION} into ${bin_dir}" >&2
curl -fsSL --retry 3 -o "$tmp/$archive" "$url"

if command -v sha256sum >/dev/null 2>&1; then
  actual=$(sha256sum "$tmp/$archive" | cut -d' ' -f1)
else
  actual=$(shasum -a 256 "$tmp/$archive" | cut -d' ' -f1)
fi
if [ "$actual" != "$sum" ]; then
  echo "setup-cloud: checksum mismatch for $archive (expected $sum, got $actual). Not installing." >&2
  exit 1
fi

tar -xzf "$tmp/$archive" -C "$tmp" gitleaks
install -m 0755 "$tmp/gitleaks" "$bin_dir/gitleaks"

case ":$PATH:" in
  *":$bin_dir:"*) ;;
  *) echo "setup-cloud: add $bin_dir to PATH (the hooks already look there)." >&2 ;;
esac
"$bin_dir/gitleaks" version >&2
