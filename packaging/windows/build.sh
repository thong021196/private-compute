#!/usr/bin/env bash
# Builds PrivateCompute-Setup.exe on Linux. Needs: nsis, gcc-mingw-w64-x86-64, npm, and for
# signing osslsigncode.   bash packaging/windows/build.sh [output.exe]
#
# Signing (without it Windows SmartScreen warns about an unknown publisher):
#   WINDOWS_SIGN_PFX=/path/cert.pfx WINDOWS_SIGN_PASSWORD_FILE=/path/password  [WINDOWS_SIGN_TIMESTAMP=http://timestamp.digicert.com]
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
OUT="$(realpath -m "${1:-$ROOT/packaging/windows/dist/PrivateCompute-Setup.exe}")"
NODE_PKG="node-win-x64@22.24.0" # official node.exe (signed by the OpenJS Foundation), republished on npm; pinned below
NODE_SHA256="${NODE_SHA256:-$(cat "$HERE/node.sha256")}"
B="$(mktemp -d)"
trap 'rm -rf "$B"' EXIT
mkdir -p "$(dirname "$OUT")"
[ -f "$ROOT/apps/host-agent/dist/cli.js" ] || (cd "$ROOT" && npm run build -w @pc/host-agent)
cp "$ROOT/apps/host-agent/dist/cli.js" "$B/pc-host.mjs"
(cd "$B" && npm pack --silent "$NODE_PKG" >/dev/null && tar xzf node-win-x64-*.tgz && mv package/bin/node.exe node.exe)
echo "$NODE_SHA256  $B/node.exe" | sha256sum -c - >/dev/null || { echo "node.exe checksum mismatch"; exit 1; }
echo "Node.js is distributed under the MIT license: https://github.com/nodejs/node/blob/main/LICENSE" >"$B/LICENSE-node.txt"
x86_64-w64-mingw32-gcc -O2 -Wall -Wextra -Werror -municode -DUNICODE -D_UNICODE -mwindows -static -s -o "$B/pc-host-service.exe" "$HERE/service.c"
sign() {
  [ -n "${WINDOWS_SIGN_PFX:-}" ] || return 0
  osslsigncode sign -pkcs12 "$WINDOWS_SIGN_PFX" -readpass "$WINDOWS_SIGN_PASSWORD_FILE" -h sha256 -n "compute.kong.ltd" \
    ${WINDOWS_SIGN_TIMESTAMP:+-ts "$WINDOWS_SIGN_TIMESTAMP"} -in "$1" -out "$1.signed" >/dev/null
  mv "$1.signed" "$1"
}
sign "$B/pc-host-service.exe"
VERSION="$(node -p "require('$ROOT/apps/host-agent/package.json').version")"
makensis -V2 -INPUTCHARSET UTF8 "-DVERSION=$VERSION" "-DBUILD=$B" "-DOUT=$OUT" "$HERE/installer.nsi"
sign "$OUT"
[ -n "${WINDOWS_SIGN_PFX:-}" ] && echo "signed" || echo "NOT SIGNED: set WINDOWS_SIGN_PFX before giving this to customers"
ls -l "$OUT"
