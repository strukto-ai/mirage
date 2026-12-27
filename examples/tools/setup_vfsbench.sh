#!/usr/bin/env bash
# Copyright 2026 Strukto.AI. Licensed under the Apache License, Version 2.0.
set -euo pipefail

cd "$(dirname "$0")/../.."
revision=8b00837a3b7ced2c7ca7beaad6121f4dcabd917c
repo=.cache/vfs-bench
bench="$repo/vfs-bench-1"
atlas=vfs-bench-1/submodule/mcp-atlas
wasm=.cache/quickjs/qjs-wasi.wasm
digest=bfc10fe54bea5428cc25c90284eefa06e91f48ec57c4c5c2407f838da61d4f22

mkdir -p .cache/quickjs
if [[ ! -e "$repo" ]]; then
    tmp=$(mktemp -d .cache/vfs-bench.XXXXXXXX)
    git clone --filter=blob:none --no-checkout --depth=1 \
        https://github.com/agentvfs/vfs-bench.git "$tmp"
    git -C "$tmp" fetch --depth=1 origin "$revision"
    git -C "$tmp" sparse-checkout set vfs-bench-1/submodule
    git -C "$tmp" checkout --detach "$revision"
    git -C "$tmp" submodule update --init --depth=1 -- "$atlas"
    mv "$tmp" "$repo"
fi
if [[ "$(git -C "$repo" rev-parse HEAD)" != "$revision" ||
      "$(git -C "$repo/$atlas" rev-parse HEAD)" != "$(git -C "$repo" rev-parse "HEAD:$atlas")" ]]; then
    echo "Unexpected checkout in $repo. Move it aside or specify --bench and --data manually." >&2
    exit 1
fi

git -C "$repo" sparse-checkout add \
    vfs-bench-1/task/mcpatlas/{fantasy-sports-average,barber-shop-female-clients,phone-crime-oldest-woman-suspect}/shared \
    vfs-bench-1/task/mcpatlas/{celtics-game-seven-weekly-profit,brazil-tokyo-high-severity-month,animal-business-sarmiento-week,bachman-award-year-crimes,merida-petcare-best-start-day}/shared

old_digest=2c218412cb8b17e46ee91bea7556ec38f5b9b6bd6312fddd3ceeed14aa71eaaa
if [[ ! -f "$wasm" ]] || printf '%s  %s\n' "$old_digest" "$wasm" | shasum -a 256 --check --status; then
    tmp=$(mktemp .cache/quickjs/download.XXXXXXXX)
    curl --fail --location --silent --show-error \
        https://github.com/quickjs-ng/quickjs/releases/download/v0.19.0/qjs-wasi.wasm -o "$tmp"
    printf '%s  %s\n' "$digest" "$tmp" | shasum -a 256 --check
    mv "$tmp" "$wasm"
fi
printf '%s  %s\n' "$digest" "$wasm" | shasum -a 256 --check
if [[ ! -f .cache/atlas-mcp/node_modules/@modelcontextprotocol/server-filesystem/dist/index.js ]]; then
    npm install --prefix .cache/atlas-mcp --no-save --no-audit --no-fund --ignore-scripts \
        @modelcontextprotocol/server-filesystem@2026.7.10
fi
echo "Ready to run the MCP-Atlas examples from $bench."
