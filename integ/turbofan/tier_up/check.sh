#!/usr/bin/env bash
# Import has already paid for the stream module. Count actual tier-ups inside
# the repeated pipeline instead of inferring them from a minimum RSS increase.
set -euo pipefail

# Keep V8's stdout line-buffered alongside the runner's synchronous markers.
stdbuf -oL node_modules/.bin/tsx --expose-gc --wasm-sync-tier-up --trace-wasm-compilation-times \
  runners/typescript/main.ts --facet turbofan --strict |
  awk '
    /^rss begin turbofan_wc_repeated$/ { if (started++) invalid = 1; next }
    /^rss end turbofan_wc_repeated$/ { if (!started || ended++) invalid = 1; next }
    /^Compiled function / {
      if (started && !ended && / using TurboFan,/) count++
      next
    }
    { print }
    END {
      if (invalid || !started || !ended || !count) {
        print "Expected a Wasm tier-up during turbofan_wc_repeated" > "/dev/stderr"
        exit 1
      }
      print "turbofan_wc_repeated: " count " Wasm tier-ups"
    }
  '
