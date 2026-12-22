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
import { bundleEager, hasTopLevelSideEffect } from '../../core/scripts/bundle-eager.mjs'

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const coreSrcDir = resolve(pkgRoot, '..', 'core', 'src')
const coreSideEffectCache = new Map()

function isCoreSideEffect(spec) {
  if (!spec.startsWith('@struktoai/mirage-core/')) return false
  if (coreSideEffectCache.has(spec)) return coreSideEffectCache.get(spec)
  const sub = spec.slice('@struktoai/mirage-core/'.length)
  const target = [`${sub}.ts`, `${sub}/index.ts`]
    .map((rel) => join(coreSrcDir, rel))
    .find((p) => existsSync(p))
  const result =
    target !== undefined && hasTopLevelSideEffect(ts, target, readFileSync(target, 'utf8'))
  coreSideEffectCache.set(spec, result)
  return result
}

await bundleEager({
  esbuild,
  ts,
  pkgRoot,
  outDir: resolve(pkgRoot, 'dist'),
  eagerEntries: [],
  extraEagerEntries: ['index.ts'],
  narrowEntries: ['utils/yaml.ts', 'version.ts'],
  isExternalSideEffect: isCoreSideEffect,
  label: '@struktoai/mirage-node',
})
