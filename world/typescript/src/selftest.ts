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

import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { SimworldError } from './engine/errors.ts'
import { SRC, fixtures } from './paths.ts'

// One runner for every selftest: `selftest engine`, `selftest launcher`,
// `selftest client`, or `selftest <service> --fixture-root <dir>`. A selftest
// asserts as it loads, so running one is importing it; one that exports
// `selftest` instead is called with the fixture root. The engine's own carries
// its fixtures and the client's starts on empty worlds; every other one reads
// the fixture root the command line names (paths.ts).
function selftests(): string[] {
  return readdirSync(join(SRC, 'sims'))
    .filter((dir) => existsSync(join(SRC, 'sims', dir, 'selftest.ts')))
    .map((dir) => dir.replaceAll('_', '-'))
    .sort()
}

const name = process.argv[2]
if (name === 'engine') await import('./engine/selftest/run.ts')
else if (name === 'launcher') await import('./launcher/selftest.ts')
else if (name === 'client') await import('./client/selftest.ts')
else if (name !== undefined && selftests().includes(name)) {
  const loaded = (await import(`./sims/${name.replaceAll('-', '_')}/selftest.ts`)) as {
    selftest?: (fixtureRoot: string) => Promise<void>
  }
  await loaded.selftest?.(fixtures())
} else {
  throw new SimworldError(
    `selftest takes one of: engine, launcher, client, ${selftests().join(', ')}; got ${String(name)}`,
  )
}
