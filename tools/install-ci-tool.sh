#!/usr/bin/env bash
# Install a pinned, prebuilt CI tool and add it to GITHUB_PATH.
#
# `cargo install` compiled these from source on every run (about 90s for
# wasm-pack). The checksums below were computed from the upstream release
# assets, which publish none of their own. When bumping a version, update the
# checksums with it, and keep wasm-pack in step with tools/check-build-deps.sh.
#
# GitHub's release CDN intermittently answers with HTTP 618 ("jwt:expired"), so
# downloads retry on any error. If they still fail, fall back to `cargo install`
# so a CDN outage costs time rather than failing the job. A checksum mismatch
# never falls back: it fails the job.
#
# Usage: tools/install-ci-tool.sh <wasm-pack|grcov>
set -euo pipefail

tool=${1:?usage: $0 <wasm-pack|grcov>}
platform="${RUNNER_OS:?not running in GitHub Actions}-${RUNNER_ARCH:?}"

wasm_pack_version=0.15.0
grcov_version=0.8.1

case "$tool:$platform" in
    wasm-pack:Linux-X64)
        triple=x86_64-unknown-linux-musl
        sha256=c09f971ecaed9a2efc80fdcea7a00ef6b53c7fadc8c57d1f61b53a6aa66b668a ;;
    wasm-pack:macOS-ARM64)
        triple=aarch64-apple-darwin
        sha256=0abff4a03d670b6c00ea31d0e1608a72407e355f3d3765e9c30eb45cd5b7e318 ;;
    wasm-pack:macOS-X64)
        triple=x86_64-apple-darwin
        sha256=d3f1a4a33e95f8f0d7801b024e08624c479999ac96aa150908b2394015cd0363 ;;
    wasm-pack:Windows-X64)
        triple=x86_64-pc-windows-msvc
        sha256=518dc51180c7bc864699c9279b3bc99025bc109123e0249a34ba34d130a509bf ;;
    grcov:Linux-X64)
        url="https://github.com/mozilla/grcov/releases/download/v${grcov_version}/grcov-linux-x86_64.tar.bz2"
        sha256=642c75eefffef48ee16cc7a50763565cad7bc4a00f13ba6c2311dfecf67e6129
        strip=0 ;;
    *)
        echo "No prebuilt $tool pinned for $platform" >&2
        exit 1 ;;
esac

version=$grcov_version
if [ "$tool" = wasm-pack ]; then
    version=$wasm_pack_version
    url="https://github.com/rustwasm/wasm-pack/releases/download/v${wasm_pack_version}/wasm-pack-v${wasm_pack_version}-${triple}.tar.gz"
    strip=1
fi

# Git Bash on Windows: use POSIX paths for curl/tar, Windows paths for GITHUB_PATH.
temp_dir=$RUNNER_TEMP
if command -v cygpath >/dev/null; then
    temp_dir=$(cygpath -u "$RUNNER_TEMP")
fi
install_dir="$temp_dir/ci-tools/$tool"
archive="$temp_dir/ci-tools/$(basename "$url")"
mkdir -p "$install_dir"

if ! curl --fail --location --silent --show-error \
    --retry 5 --retry-all-errors --retry-delay 5 \
    --output "$archive" "$url"; then
    echo "::warning::Downloading prebuilt $tool failed; compiling it with cargo install instead"
    cargo install "$tool" --version "=$version" --locked
    "$tool" --version
    exit 0
fi
# -c is understood by GNU (Linux, Git Bash) and BSD (macOS) sha256sum alike.
if command -v sha256sum >/dev/null; then
    echo "$sha256  $archive" | sha256sum -c - >/dev/null
else
    echo "$sha256  $archive" | shasum -a 256 -c - >/dev/null
fi
tar -xf "$archive" --strip-components="$strip" -C "$install_dir"

path_entry=$install_dir
if command -v cygpath >/dev/null; then
    path_entry=$(cygpath -w "$install_dir")
fi
echo "$path_entry" >> "${GITHUB_PATH:?}"
"$install_dir/$tool" --version
