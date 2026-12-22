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

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import type { ViteUserConfig } from 'vitest/config'

import { BalancedSequencer } from './balanced_sequencer.ts'
import { onUnhandledError } from './unhandled_error.ts'
import { V8_FLAGS } from './v8_flags.ts'

const PACKAGES = fileURLToPath(new URL('../../../', import.meta.url))

interface Manifest {
  name: string
  exports?: Record<string, string | { import: string }>
}

interface Alias {
  find: RegExp
  replacement: string
}

function pattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
}

function sourceAliases(): Alias[] {
  // The Node adapters and launchers must use the same generated module, even in source tests.
  const exact: Alias[] = [
    {
      find: /^@struktoai\/mirage-core\/generated\/worker_wasm$/,
      replacement: `${PACKAGES}core/dist/generated/worker_wasm.js`,
    },
  ]
  const wildcard: Alias[] = []
  for (const dir of readdirSync(PACKAGES)) {
    const path = `${PACKAGES}${dir}/package.json`
    if (!existsSync(path)) continue
    const manifest = JSON.parse(readFileSync(path, 'utf8')) as Manifest
    for (const [key, target] of Object.entries(manifest.exports ?? {})) {
      const name = `${manifest.name}${key.slice(1)}`
      const file =
        typeof target === 'string'
          ? `${PACKAGES}${dir}/${target.slice(2)}`
          : `${PACKAGES}${dir}/src/${target.import.slice('./dist/'.length).replace(/\.js$/, '.ts')}`
      const [head, tail] = name.split('*')
      if (tail === undefined) {
        exact.push({ find: new RegExp(`^${pattern(name)}$`), replacement: file })
      } else {
        wildcard.push({
          find: new RegExp(`^${pattern(head ?? '')}(.+)${pattern(tail)}$`),
          replacement: file.replaceAll('*', '$1'),
        })
      }
    }
  }
  return [...exact, ...wildcard]
}

// Every workspace package a test imports resolves to the source its dist file
// is built from, so a test runs the code as that package's own tests do: the
// lines it reaches count toward that package's coverage, and a change to a
// package needs no rebuild before another package's tests. A file a package
// ships as is (a wasm module) keeps its dist path. A coverage include matches
// anywhere in a loaded file's path, so allowExternal reports the other
// packages' files a test runs; their untested files are not, since only this
// package's root is searched for those. The simworld client a fixture imports
// (world/typescript) is none of these packages, so its files are left out. A
// console line lost as a worker ends
// fails no run (unhandled_error.ts), and a pyodide worker thread's wasm
// wrappers abort no fork (v8_flags.ts).
export const WORKSPACE_SOURCE: ViteUserConfig = {
  resolve: { alias: sourceAliases() },
  test: {
    sequence: { sequencer: BalancedSequencer },
    coverage: {
      include: ['src/**/*.ts'],
      allowExternal: true,
      exclude: ['**/world/typescript/**'],
    },
    execArgv: V8_FLAGS,
    onUnhandledError,
  },
}
