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

import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, expect, it } from 'vitest'

const LIMIT = 64 * 1024 * 1024
const WRANGLER = fileURLToPath(new URL('../node_modules/.bin/wrangler', import.meta.url))
const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url))
let outdir: string
let files: Map<string, number>

/** Each file a dry run of `config` would upload, by size, given extra `args`. */
function dryRun(into: string, config: string, args: readonly string[]): Map<string, number> {
  execFileSync(
    WRANGLER,
    [
      'deploy',
      '--dry-run',
      '--outdir',
      into,
      '--config',
      path(config),
      '--alias',
      `cpu-features:${path('../src/cpu_features.ts')}`,
      ...args,
    ],
    { stdio: 'pipe', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } },
  )
  return new Map(
    readdirSync(into)
      .filter((name) => !name.endsWith('.map'))
      .map((name) => [name, statSync(join(into, name)).size]),
  )
}

const total = (sizes: Map<string, number>) => [...sizes.values()].reduce((sum, n) => sum + n, 0)

beforeAll(() => {
  outdir = mkdtempSync(join(tmpdir(), 'mirage-cloudflare-bundle-'))
  files = dryRun(outdir, './wrangler.toml', [])
}, 120_000)

afterAll(() => {
  rmSync(outdir, { recursive: true, force: true })
})

// Monty beside every CLI's engine passes the limit as written, so the
// quickstart sets `minify` for a Worker that carries them all.
it('fits the upload limit with every CLI and Monty, minified', () => {
  const into = mkdtempSync(join(tmpdir(), 'mirage-cloudflare-bundle-minified-'))
  try {
    expect(total(dryRun(into, './wrangler.toml', ['--minify']))).toBeLessThan(LIMIT)
  } finally {
    rmSync(into, { recursive: true, force: true })
  }
}, 180_000)

// The `1password` source's core, Monty and the engines do not all fit in
// one Worker, so this one carries the engines and no Monty.
it('fits the upload limit with the 1password source and every engine', () => {
  const into = mkdtempSync(join(tmpdir(), 'mirage-cloudflare-bundle-1password-'))
  try {
    const sizes = dryRun(into, './bundle_onepassword.toml', [
      '--alias',
      `@1password/sdk-core:${path('../src/generated/onepassword_core.js')}`,
    ])
    expect([...sizes.keys()].some((name) => name.endsWith('onepassword_core.wasm'))).toBe(true)
    expect(total(sizes)).toBeLessThan(LIMIT)
  } finally {
    rmSync(into, { recursive: true, force: true })
  }
}, 180_000)

it('loads the Rust modules as .wasm files, with no base64 copy in the script', () => {
  for (const module of [
    'mirage_rs.wasm',
    'mirage_shell.wasm',
    'mirage_ast_grep.wasm',
    'mirage_gh.wasm',
    'mirage_pdf.wasm',
    'mirage_office_catalog.wasm',
  ]) {
    expect([...files.keys()].some((name) => name.endsWith(module))).toBe(true)
  }
  // A base64 copy of a module would be one run of millions of base64
  // characters; the script's own longest run is tens of thousands.
  const script = readFileSync(join(outdir, 'corpus.js'), 'latin1')
  let longest = 0
  for (const run of script.matchAll(/[A-Za-z0-9+/=]+/g)) longest = Math.max(longest, run[0].length)
  expect(longest).toBeLessThan(1024 * 1024)
})

it('carries the file server a machine mounts, with ssh2 in it', () => {
  const script = readFileSync(join(outdir, 'corpus.js'), 'latin1')
  expect(script).toContain('__name(this, "PipeServer")')
  expect(script).toContain('ssh2/lib/protocol/SFTP.js')
})

it('ships no engine a Worker did not import through its entry', () => {
  const into = mkdtempSync(join(tmpdir(), 'mirage-cloudflare-bundle-bare-'))
  try {
    const names = [...dryRun(into, './bundle_bare.toml', []).keys()]
    for (const module of [
      'mirage_ast_grep.wasm',
      'mirage_gh.wasm',
      'mirage_pdf.wasm',
      'mirage_office_catalog.wasm',
      'monty.component.core.wasm',
    ]) {
      expect(names.some((name) => name.endsWith(module))).toBe(false)
    }
    expect(names.some((name) => name.endsWith('mirage_rs.wasm'))).toBe(true)
    const script = readFileSync(join(into, 'bundle_bare.js'), 'latin1')
    expect(script).toContain('__name(this, "MontyRuntime")')
    expect(script).not.toContain('serveDispatch')
  } finally {
    rmSync(into, { recursive: true, force: true })
  }
}, 120_000)

// The shared module every Worker loads leaves officecli's help catalog to its own.
it('keeps the officecli help catalog out of mirage_rs.wasm', () => {
  const catalog = readFileSync(
    path('../../../../rust/mirage-rs/src/commands/cli/builtin/office/help/catalog.bin'),
  )
  const shared = [...files.keys()].find((name) => name.endsWith('mirage_rs.wasm')) ?? ''
  expect(shared).not.toBe('')
  const bytes = readFileSync(join(outdir, shared))
  for (const at of [0, catalog.length >> 1, catalog.length - 64]) {
    expect(bytes.includes(catalog.subarray(at, at + 64))).toBe(false)
  }
})

it('ships neither QuickJS nor Pyodide, which a Worker cannot run', () => {
  expect([...files.keys()].some((name) => name.includes('qjs'))).toBe(false)
  expect([...files.keys()].some((name) => name.endsWith('monty.component.core.wasm'))).toBe(true)
  const script = readFileSync(join(outdir, 'corpus.js'), 'latin1')
  expect(script).toContain('__name(this, "MontyRuntime")')
  for (const engine of ['QuickJsRuntime', 'PyodideRuntime']) {
    expect(script).not.toContain(`__name(this, "${engine}")`)
  }
})
