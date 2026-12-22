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
import { existsSync, readFileSync } from 'node:fs'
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
const coreFileSideEffectCache = new Map()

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

function resolveCoreLocal(fromFile, spec) {
  const base = resolve(dirname(fromFile), spec)
  return (
    [base, base.replace(/\.js$/, '.ts'), `${base}.ts`, join(base, 'index.ts')].find(
      (c) => existsSync(c) && c.endsWith('.ts'),
    ) ?? null
  )
}

// Mirror core's base closure (core/src/index.ts): modules already in core's
// base eager chunk are never deferred, whereas opt-in modules outside it are.
function buildCoreBaseSet() {
  const seen = new Set()
  const stack = [join(coreSrcDir, 'index.ts')]
  while (stack.length > 0) {
    const f = stack.pop()
    if (seen.has(f)) continue
    seen.add(f)
    for (const spec of readRuntimeImports(ts, f, readFileSync(f, 'utf8'))) {
      if (!spec.startsWith('.')) continue
      const next = resolveCoreLocal(f, spec)
      if (next !== null) stack.push(next)
    }
  }
  return seen
}

const coreBaseSet = buildCoreBaseSet()

function coreFileHasSideEffect(filePath, visiting = new Set()) {
  if (coreBaseSet.has(filePath)) return false
  if (coreFileSideEffectCache.has(filePath)) return coreFileSideEffectCache.get(filePath)
  if (visiting.has(filePath)) return false
  visiting.add(filePath)
  const text = readFileSync(filePath, 'utf8')
  let result = hasTopLevelSideEffect(ts, filePath, text)
  if (!result) {
    for (const spec of readRuntimeImports(ts, filePath, text)) {
      if (!spec.startsWith('.')) continue
      const next = resolveCoreLocal(filePath, spec)
      if (next !== null && coreFileHasSideEffect(next, visiting)) {
        result = true
        break
      }
    }
  }
  visiting.delete(filePath)
  coreFileSideEffectCache.set(filePath, result)
  return result
}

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
  return coreFileHasSideEffect(target)
}

await bundleEager({
  esbuild,
  ts,
  pkgRoot,
  outDir: resolve(pkgRoot, 'dist'),
  eagerEntries: [],
  extraEagerEntries: ['index.ts'],
  deferredEntries: DEFERRED_ENTRIES,
  narrowEntries: ['utils/yaml.ts', 'version.ts'],
  isExternalSideEffect,
  label: '@struktoai/mirage-node',
})
