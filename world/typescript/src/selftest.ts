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
import { KitError } from './kit/errors.ts'
import { SRC, fixtures } from './paths.ts'

// One runner for every selftest: `selftest kit`, `selftest launcher`, or
// `selftest <service> --fixture-root <dir>`. A selftest asserts as it loads,
// so running one is importing it; one that exports `selftest` instead is
// called with the fixture root. The kit's own carries its fixtures; every
// other one reads the fixture root the command line names (paths.ts).
function selftests(): string[] {
  return readdirSync(join(SRC, 'services'))
    .filter((dir) => existsSync(join(SRC, 'services', dir, 'selftest.ts')))
    .map((dir) => dir.replaceAll('_', '-'))
    .sort()
}

const name = process.argv[2]
if (name === 'kit') await import('./kit/selftest/run.ts')
else if (name === 'launcher') await import('./launcher/selftest.ts')
else if (name !== undefined && selftests().includes(name)) {
  const loaded = (await import(`./services/${name.replaceAll('-', '_')}/selftest.ts`)) as {
    selftest?: (fixtureRoot: string) => Promise<void>
  }
  await loaded.selftest?.(fixtures())
} else {
  throw new KitError(
    `selftest takes one of: kit, launcher, ${selftests().join(', ')}; got ${String(name)}`,
  )
}
