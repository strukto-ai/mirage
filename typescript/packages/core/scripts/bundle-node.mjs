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
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { bundleEager, readRuntimeImports } from './bundle-eager.mjs'

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const srcDir = join(pkgRoot, 'src')
const nodeSrcDir = resolve(pkgRoot, '..', 'node', 'src')

// Narrow leaf entries and shared main/worker RS modules stay as plain tsc files
// so CLI spawns, `shell/parse`, `rs/diff_worker`, and lazy `worker_entry`
// imports never pull the eager core chunk.
export const CORE_NARROW_ENTRIES = [
  'concurrency/computations.ts',
  'concurrency/limiter.ts',
  'resources/constants.ts',
  'rs/diff_worker.ts',
  'rs/shell.ts',
  'rs/stream.ts',
  'runtime/js/quickjs/runtime.ts',
  'runtime/python/pyodide/runtime.ts',
  'shell/console/types.ts',
  'shell/constants.ts',
  'shell/parse/index.ts',
  'shell/voice.ts',
  'utils/ids.ts',
  'utils/log.ts',
  'utils/records.ts',
  'utils/slash.ts',
  'utils/sort.ts',
  'utils/text.ts',
  'utils/yaml.ts',
  'workspace/agent/io_text.ts',
  'workspace/record/types.ts',
  'zod.ts',
]

// Explicit core deferred entries (shared with node/scripts/bundle.mjs).
export const CORE_DEFERRED_ENTRIES = ['workspace/mount/backends.ts']

// Effect strata keep pure utilities, async-context / snapshot-fs top-level awaits,
// zod-only schemas, RS-Wasm modules, Shell-Wasm modules, and session_context
// (`useVoice`) in separate acyclic chunks.
export const CORE_STRATA = [
  { tag: 'v', match: (_f, _specs, rel) => rel === 'context/session_context.ts' },
  { tag: 'a', match: (_f, _specs, rel) => rel === 'utils/async_context.ts' },
  { tag: 'f', match: (_f, _specs, rel) => rel === 'workspace/snapshot/fs.ts' },
  {
    tag: 'r',
    match: (_f, specs, rel) => rel === 'rs/module.ts' || specs.includes('#mirage-rs-wasm'),
  },
  {
    tag: 's',
    match: (_f, specs, rel) => rel === 'rs/shell.ts' || specs.includes('#mirage-shell-wasm'),
  },
  { tag: 'z', match: (_f, specs, rel) => rel === 'zod.ts' || specs.includes('zod') },
]

// Pure worker-thread entry files (no main-thread importer) built standalone.
const WORKER_ENTRIES = [
  'concurrency/worker_entry.ts',
  'runtime/wasm/worker.ts',
  'runtime/python/pyodide/worker.ts',
]

// Walk ../node/src so core's Node eager chunk covers the pure core modules
// @struktoai/mirage-node imports on startup (opt-in side-effect entries are
// deferred automatically by bundleEager).
function nodeCoreEntries() {
  const entry = join(nodeSrcDir, 'index.ts')
  if (!existsSync(entry)) {
    throw new Error(`@struktoai/mirage-core (node): missing node entry ${entry}`)
  }
  const seen = new Set()
  const out = new Set()
  const stack = [entry]
  while (stack.length > 0) {
    const f = stack.pop()
    if (seen.has(f)) continue
    seen.add(f)
    for (const spec of readRuntimeImports(ts, f, readFileSync(f, 'utf8'))) {
      if (spec.startsWith('@struktoai/mirage-core/')) {
        const sub = spec.slice('@struktoai/mirage-core/'.length)
        const match = [`${sub}.ts`, `${sub}/index.ts`].find((rel) => existsSync(join(srcDir, rel)))
        if (match === undefined) {
          throw new Error(`@struktoai/mirage-core (node): unresolved ${spec} imported by ${f}`)
        }
        out.add(match)
      } else if (spec.startsWith('.') && !spec.endsWith('.json')) {
        const p = resolve(dirname(f), spec)
        const next = [p, p.replace(/\.js$/, '.ts'), p + '.ts', join(p, 'index.ts')].find(
          (c) => existsSync(c) && c.endsWith('.ts'),
        )
        if (next === undefined) {
          throw new Error(`@struktoai/mirage-core (node): unresolved ${spec} imported by ${f}`)
        }
        stack.push(next)
      }
    }
  }
  return [...out].sort()
}

function isMainModule(metaUrl, argv1) {
  if (!argv1) return false
  try {
    return realpathSync(resolve(argv1)) === realpathSync(fileURLToPath(metaUrl))
  } catch {
    return false
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const outDir = process.env.MIRAGE_CORE_NODE_OUT_DIR
    ? resolve(process.env.MIRAGE_CORE_NODE_OUT_DIR)
    : resolve(pkgRoot, 'dist-node')
  await bundleEager({
    esbuild,
    ts,
    pkgRoot,
    outDir,
    eagerEntries: ['index.ts'],
    extraEagerEntries: nodeCoreEntries(),
    // Keep DevVFS backend command registration at the workspace/entry points that
    // previously loaded it so direct vfs/dev/dev imports do not mutate DevVFS.
    deferredEntries: CORE_DEFERRED_ENTRIES,
    narrowEntries: CORE_NARROW_ENTRIES,
    workerEntries: WORKER_ENTRIES,
    strata: CORE_STRATA,
    excludeDirs: ['generated'],
    label: '@struktoai/mirage-core (node)',
  })
}
