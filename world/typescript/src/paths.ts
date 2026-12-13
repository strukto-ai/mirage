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

import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SimworldError } from './engine/errors.ts'
import { parseFixtureRoot } from './engine/port.ts'

// Where the package lives and how its command line is run, for the selftests,
// which start a sim as a process the way any caller does.
export const SRC = dirname(fileURLToPath(import.meta.url))
export const PACKAGE = dirname(SRC)
export const TSX = join(PACKAGE, 'node_modules', '.bin', 'tsx')
export const CLI = join(SRC, 'cli.ts')
// The package as it is installed: built to JavaScript by scripts/build.mjs,
// its modules under dist/ where a checkout has them under src/.
export const BUILT = !import.meta.url.endsWith('.ts')

// The fixture root a selftest was run with (`--fixture-root`): the worlds it
// asserts against are the caller's, as every sim's are.
export function fixtures(): string {
  const root = parseFixtureRoot(process.argv.slice(2))
  if (root === undefined) {
    throw new SimworldError('this selftest reads fixtures: name their folder with --fixture-root')
  }
  return root
}

// The arguments that serve one service from the command line, under the
// selftest's own fixture root unless `argv` names another.
export function serveArgv(service: string, ...argv: string[]): string[] {
  const root = argv.includes('--fixture-root') ? [] : ['--fixture-root', fixtures()]
  return [CLI, 'serve', service, ...root, ...argv]
}
