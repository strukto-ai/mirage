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

import * as esbuild from 'esbuild'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import {
  bundleEager,
  hasTopLevelSideEffect,
  readRuntimeImports,
} from '../../core/scripts/bundle-eager.mjs'

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const coreSrcDir = resolve(pkgRoot, '..', 'core', 'src')

// Node modules with top-level FS reads (.lua assets) or OS-state capture
// (process.getuid/getgid) stay outside the shared eager chunk so unrelated
// leaf imports like @struktoai/mirage-node/vfs/disk/disk never trigger them.
const DEFERRED_ENTRIES = [
  'cache/file/redis.ts',
  'execution/redis.ts',
  'mount/constants.ts',
  'shell/console/redis/constants.ts',
  'workspace/mount/namespace/redis.ts',
]

// Explicit core deferred entries (must match core/scripts/bundle-node.mjs).
const CORE_EXPLICIT_DEFERRED = ['workspace/mount/backends.ts']

function walkCoreTs(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (name === 'generated') continue
    if (statSync(full).isDirectory()) walkCoreTs(full, out)
    else if (full.endsWith('.ts') && !full.endsWith('.test.ts') && !full.endsWith('.d.ts'))
      out.push(full)
  }
  return out
}

function resolveCoreLocal(fromFile, spec) {
  const base = resolve(dirname(fromFile), spec)
  return (
    [base, base.replace(/\.js$/, '.ts'), `${base}.ts`, join(base, 'index.ts')].find(
      (c) => existsSync(c) && c.endsWith('.ts'),
    ) ?? null
  )
}

// Cycle-safe fixpoint over core/src mirroring core/scripts/bundle-node.mjs:
// modules outside core/src/index.ts with top-level side effects plus explicit
// core deferred entries (and all transitive importers) are deferred externals.
function buildCoreDeferredSet() {
  const files = walkCoreTs(coreSrcDir)
  const edges = new Map()
  const sideEffects = new Set()
  for (const f of files) {
    const text = readFileSync(f, 'utf8')
    if (hasTopLevelSideEffect(ts, f, text)) sideEffects.add(f)
    edges.set(
      f,
      new Set(
        readRuntimeImports(ts, f, text)
          .filter((s) => s.startsWith('.'))
          .map((s) => resolveCoreLocal(f, s))
          .filter(Boolean),
      ),
    )
  }
  const coreBaseSet = new Set()
  const stack = [join(coreSrcDir, 'index.ts')]
  while (stack.length > 0) {
    const f = stack.pop()
    if (coreBaseSet.has(f)) continue
    coreBaseSet.add(f)
    for (const dep of edges.get(f) ?? []) stack.push(dep)
  }
  const deferred = new Set([
    ...[...sideEffects].filter((f) => !coreBaseSet.has(f)),
    ...CORE_EXPLICIT_DEFERRED.map((r) => resolve(coreSrcDir, r)),
  ])
  let changed = true
  while (changed) {
    changed = false
    for (const f of files) {
      if (deferred.has(f)) continue
      for (const dep of edges.get(f) ?? []) {
        if (deferred.has(dep)) {
          deferred.add(f)
          changed = true
          break
        }
      }
    }
  }
  return deferred
}

const coreDeferredSet = buildCoreDeferredSet()

function isExternalSideEffect(spec) {
  // Importing undici initializes a process-wide global dispatcher.
  if (spec === 'undici') return true
  if (!spec.startsWith('@struktoai/mirage-core/')) return false
  const sub = spec.slice('@struktoai/mirage-core/'.length)
  const target = [`${sub}.ts`, `${sub}/index.ts`]
    .map((rel) => join(coreSrcDir, rel))
    .find((p) => existsSync(p))
  if (target === undefined) {
    throw new Error(`@struktoai/mirage-node: unresolved core import ${spec}`)
  }
  return coreDeferredSet.has(target)
}

await bundleEager({
  esbuild,
  ts,
  pkgRoot,
  outDir: resolve(pkgRoot, 'dist'),
  eagerEntries: [],
  extraEagerEntries: ['index.ts'],
  deferredEntries: DEFERRED_ENTRIES,
  narrowEntries: ['utils/yaml.ts', 'version.ts', 'workspace/record/disk.ts'],
  isExternalSideEffect,
  label: '@struktoai/mirage-node',
})
