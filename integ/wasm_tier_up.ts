// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const GENERATED = fileURLToPath(
  new URL('../typescript/packages/core/dist/generated/', import.meta.url),
)
const MB = 2 ** 20
// Set on CI's Linux x64 Node 24, where TurboFan peaks run higher than on arm64 (#2677).
const BUDGET = 96 * MB
// The Office help catalog is data only.
const NO_CODE = new Set(['mirage_office_catalog.wasm'])
// Compile every function with TurboFan up front, so the check does not depend on which get hot.
const FLAGS = [
  '--no-liftoff',
  '--no-wasm-lazy-compilation',
  '--single-threaded',
  '--trace-wasm-compilation-times',
]
const TRACE = /#(\d+) using TurboFan, took .+? and (\d+) \/ \d+ max\/total bytes; bodysize (\d+)/g
const WORKLOAD = fileURLToPath(new URL('wasm_tier_up_workload.ts', import.meta.url))
const WORKLOADS = ['echo hi | wc -l', 'ast-grep on Markdown']
// The issue's repro: peak RSS over the runs, with each TurboFan compile run synchronously inside them.
const GROWTH_BUDGET = 128 * MB

interface Compile {
  index: number
  peak: number
  body: number
}

/** Run a fresh Node with `args` and return its stdout. */
function node(args: string[], what: string): string {
  const run = spawnSync(process.execPath, args, {
    cwd: dirname(WORKLOAD),
    encoding: 'utf8',
    maxBuffer: 256 * MB,
  })
  if (run.status !== 0) {
    throw new Error(`${what} failed: ${run.error ?? run.signal}\n${run.stderr}`)
  }
  return run.stdout
}

/** Compile `path` with TurboFan in a fresh Node and return each function's peak compile memory. */
function compile(path: string): Compile[] {
  const out = node(
    [...FLAGS, '-e', 'new WebAssembly.Module(require("fs").readFileSync(process.argv[1]))', path],
    `compiling ${path}`,
  )
  return [...out.matchAll(TRACE)].map((m) => ({
    index: Number(m[1]),
    peak: Number(m[2]),
    body: Number(m[3]),
  }))
}

const mb = (bytes: number): string => `${(bytes / MB).toFixed(1)} MB`
let seen = 0
for (const name of readdirSync(GENERATED)
  .filter((file) => file.endsWith('.wasm'))
  .sort()) {
  const compiles = compile(join(GENERATED, name))
  seen += compiles.length
  const worst = compiles.reduce<Compile | undefined>(
    (a, b) => (a && a.peak >= b.peak ? a : b),
    undefined,
  )
  if (worst === undefined) {
    if (NO_CODE.has(name)) {
      console.log(`${name}: no functions`)
    } else {
      console.error(`FAIL ${name}: no TurboFan compile traced`)
      process.exitCode = 1
    }
    continue
  }
  const line = `${name}: worst function #${worst.index} peaks at ${mb(worst.peak)} (body ${(worst.body / 1024).toFixed(0)} KB), budget ${mb(BUDGET)}`
  if (worst.peak > BUDGET) {
    console.error(`FAIL ${line}`)
    process.exitCode = 1
  } else {
    console.log(`ok   ${line}`)
  }
}
if (seen === 0) {
  console.error(`FAIL no TurboFan compile traced under ${GENERATED}`)
  process.exitCode = 1
}

// The workloads read the peak-RSS mark Linux resets at the baseline; CI runs them on Linux.
for (const name of process.platform === 'linux' ? WORKLOADS : []) {
  const out = node(
    ['--expose-gc', '--wasm-sync-tier-up', '--trace-wasm-compilation-times', WORKLOAD, name],
    name,
  )
  const { base, peak } = JSON.parse(/^rss (.*)$/m.exec(out)?.[1] ?? '') as {
    base: number
    peak: number
  }
  const tierUps = out.match(/ using TurboFan, /g)?.length ?? 0
  const line = `${name}: RSS grew ${mb(peak - base)} over the runs (${tierUps} TurboFan compiles), budget ${mb(GROWTH_BUDGET)}`
  if (tierUps === 0) {
    console.error(`FAIL ${name}: no function tiered up to TurboFan`)
    process.exitCode = 1
  } else if (peak - base > GROWTH_BUDGET) {
    console.error(`FAIL ${line}`)
    process.exitCode = 1
  } else {
    console.log(`ok   ${line}`)
  }
}
if (process.platform !== 'linux')
  console.log('workloads skipped: they measure RSS through Linux /proc')
