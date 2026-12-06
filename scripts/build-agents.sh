#!/bin/sh
# 在 Linux 或 macOS 的 Docker Buildx 中生成可供面板分发的静态程序。
set -eu
root=$(CDPATH='' cd "$(dirname "$0")/.." && pwd)
out=${1:-"$root/deploy/agents"}
mkdir -p "$out"
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
for arch in amd64 arm64; do
    docker buildx build --platform "linux/$arch" --output "type=local,dest=$tmp/$arch" "$root/agent"
    name=mfstatus-agent-$arch
    cp "$tmp/$arch/mfstatus-agent" "$out/$name.new"
    if command -v sha256sum >/dev/null; then sha256sum "$out/$name.new" | awk '{print $1}' > "$out/$name.sha256.new"
    else shasum -a 256 "$out/$name.new" | awk '{print $1}' > "$out/$name.sha256.new"; fi
    chmod 0644 "$out/$name.sha256.new" "$out/$name.new"
    mv "$out/$name.new" "$out/$name"
    mv "$out/$name.sha256.new" "$out/$name.sha256"
done
