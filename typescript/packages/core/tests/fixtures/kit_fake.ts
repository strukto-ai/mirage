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

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { inject } from 'vitest'
import {
  RUN_TOKENS,
  RUN_TOKEN_ENV,
  command,
} from '../../../../../mock/typescript/src/client/process.ts'
import { PACKAGE } from '../../../../../mock/typescript/src/paths.ts'

export { Run, runToken } from '../../../../../mock/typescript/src/client/run.ts'
export type { JsonValue } from '../../../../../mock/typescript/src/kit/types.ts'

declare module 'vitest' {
  export interface ProvidedContext {
    kitFakeDir: string
  }
}

// The worlds every test's mock starts on: the integ battery's.
const FIXTURES = fileURLToPath(new URL('../../../../../integ/fixtures', import.meta.url))
const START_MS = 20_000

/**
 * The origin of one of Mirage's mocks on the integ fixtures, started once a
 * run.
 *
 * The mock is the one the integ battery runs against, on a port of its own.
 * The first test file to ask starts it and every file reads the line it
 * announces; the run's teardown (kit_fake_setup.ts) stops it. It needs
 * `pnpm run prisma:clients` in `mock/typescript/`. A bearer token of
 * `runToken`'s shape names its run and tenant; any other routes as before.
 * A fake that exits before it announces fails every asker at once, with its
 * status; one still starting after `START_MS` fails as slow, not as missing.
 */
export async function serve(service: string): Promise<string> {
  const dir = inject('kitFakeDir')
  const announced = join(dir, `${service}.out`)
  const ended = join(dir, `${service}.exit`)
  try {
    mkdirSync(join(dir, service))
    const child = spawn(...command(service, FIXTURES), {
      cwd: PACKAGE,
      env: { ...process.env, [RUN_TOKEN_ENV]: RUN_TOKENS },
      stdio: ['ignore', openSync(announced, 'w'), 'inherit'],
    })
    writeFileSync(join(dir, `${service}.pid`), String(child.pid))
    child.on('exit', (code, signal) => {
      try {
        writeFileSync(ended, code === null ? `signal ${String(signal)}` : `status ${String(code)}`)
      } catch (err) {
        // The run's teardown stops the fake and removes the directory with it.
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
    })
    child.unref()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
  }
  const name = `${service.toUpperCase().replaceAll('-', '_')}_URL=`
  const until = Date.now() + START_MS
  while (Date.now() < until) {
    const line = existsSync(announced) ? readFileSync(announced, 'utf8') : ''
    if (line.startsWith(name) && line.includes('\n')) {
      return line.slice(name.length, line.indexOf('\n')).replace(/\/+$/, '')
    }
    if (existsSync(ended)) {
      throw new Error(
        `${service} fake exited (${readFileSync(ended, 'utf8')}) before it announced its origin; ` +
          'run pnpm install and pnpm run prisma:clients in mock/typescript/',
      )
    }
    await delay(10)
  }
  throw new Error(`${service} fake did not announce its origin within ${String(START_MS / 1000)} s`)
}
