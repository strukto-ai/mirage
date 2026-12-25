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
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import {
  bundleEager,
  hasTopLevelSideEffect,
  readRuntimeImports,
} from '../../core/scripts/bundle-eager.mjs'
import {
  CORE_DEFERRED_ENTRIES,
  CORE_NARROW_ENTRIES,
  CORE_STRATA,
} from '../../core/scripts/bundle-node.mjs'

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const coreSrcDir = resolve(pkgRoot, '..', 'core', 'src')
const coreDistDir = resolve(pkgRoot, '..', 'core', 'dist')
const toPosix = (p) => p.replaceAll('\\', '/')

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

function resolveCoreExport(spec) {
  const sub = spec.slice('@struktoai/mirage-core/'.length)
  const target = [`${sub}.ts`, `${sub}/index.ts`]
    .map((rel) => join(coreSrcDir, rel))
    .find((p) => existsSync(p))
  if (target === undefined) {
    throw new Error(`@struktoai/mirage-node: unresolved core import ${spec}`)
  }
  return target
}

// Cycle-safe fixpoint over core/src mirroring core/scripts/bundle-node.mjs:
// computes both core's deferred side-effect set and each core file's effect stratum mask.
function analyzeCoreGraph() {
  const files = walkCoreTs(coreSrcDir)
  const edges = new Map()
  const tscEdges = new Map()
  const sideEffects = new Set()
  const stratumMask = new Map()
  for (const f of files) {
    const text = readFileSync(f, 'utf8')
    const rel = toPosix(relative(coreSrcDir, f))
    const specs = readRuntimeImports(ts, f, text)
    if (hasTopLevelSideEffect(ts, f, text)) sideEffects.add(f)
    const tsTargets = new Set(
      specs
        .filter((s) => s.startsWith('.'))
        .map((s) => resolveCoreLocal(f, s))
        .filter(Boolean),
    )
    edges.set(f, tsTargets)
    const tscTargets = new Set(tsTargets)
    const coreJs = join(coreDistDir, rel.replace(/\.ts$/, '.js'))
    if (existsSync(coreJs)) {
      for (const s of readRuntimeImports(ts, coreJs, readFileSync(coreJs, 'utf8'))) {
        if (!s.startsWith('.')) continue
        const t = resolveCoreLocal(f, s)
        if (t) tscTargets.add(t)
      }
    }
    tscEdges.set(f, tscTargets)
    let mask = 0
    for (let i = 0; i < CORE_STRATA.length; i += 1) {
      if (CORE_STRATA[i].match(f, specs, rel)) mask |= 1 << i
    }
    stratumMask.set(f, mask)
  }
  const coreNarrowSet = new Set()
  const narrowStack = CORE_NARROW_ENTRIES.map((r) => resolve(coreSrcDir, r))
  while (narrowStack.length > 0) {
    const f = narrowStack.pop()
    if (coreNarrowSet.has(f)) continue
    coreNarrowSet.add(f)
    for (const dep of tscEdges.get(f) ?? []) narrowStack.push(dep)
  }
  const coreBaseSet = new Set()
  const stack = [join(coreSrcDir, 'index.ts')]
  while (stack.length > 0) {
    const f = stack.pop()
    if (coreBaseSet.has(f) || coreNarrowSet.has(f)) continue
    coreBaseSet.add(f)
    for (const dep of edges.get(f) ?? []) stack.push(dep)
  }
  const deferred = new Set([
    ...[...sideEffects].filter((f) => !coreBaseSet.has(f) && !coreNarrowSet.has(f)),
    ...CORE_DEFERRED_ENTRIES.map((r) => resolve(coreSrcDir, r)),
  ])
  let changed = true
  while (changed) {
    changed = false
    for (const f of files) {
      let mask = stratumMask.get(f)
      for (const dep of edges.get(f) ?? []) {
        mask |= stratumMask.get(dep)
        if (!deferred.has(f) && deferred.has(dep)) {
          deferred.add(f)
          changed = true
        }
      }
      if (mask !== stratumMask.get(f)) {
        stratumMask.set(f, mask)
        changed = true
      }
    }
  }
  return { deferred, stratumMask }
}

const { deferred: coreDeferredSet, stratumMask: coreStratumMask } = analyzeCoreGraph()

function isExternalSideEffect(spec) {
  // Importing undici initializes a process-wide global dispatcher.
  if (spec === 'undici/index.js') return true
  if (!spec.startsWith('@struktoai/mirage-core/')) return false
  return coreDeferredSet.has(resolveCoreExport(spec))
}

const NODE_STRATA = CORE_STRATA.map((s, idx) => ({
  tag: s.tag,
  match: (_f, specs) => {
    if (s.tag === 'z' && specs.includes('zod')) return true
    for (const spec of specs) {
      if (spec === '@struktoai/mirage-core') return true
      if (spec.startsWith('@struktoai/mirage-core/')) {
        if ((coreStratumMask.get(resolveCoreExport(spec)) & (1 << idx)) !== 0) return true
      }
    }
    return false
  },
}))

await bundleEager({
  esbuild,
  ts,
  pkgRoot,
  outDir: resolve(pkgRoot, 'dist'),
  eagerEntries: [],
  extraEagerEntries: ['index.ts'],
  deferredEntries: DEFERRED_ENTRIES,
  narrowEntries: ['utils/yaml.ts', 'version.ts', 'workspace/record/disk.ts'],
  strata: NODE_STRATA,
  isExternalSideEffect,
  label: '@struktoai/mirage-node',
})
