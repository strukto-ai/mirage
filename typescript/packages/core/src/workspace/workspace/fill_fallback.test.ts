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

import { expect, it, vi } from 'vitest'
import * as z from 'zod'
import { stdoutStr } from '../../../tests/workspace/fixtures/workspace_fixture.ts'
import { CLI, CLIHandler, type CLIVerbFn } from '../../commands/cli/types.ts'
import { Argument, CommandSpec } from '../../commands/spec/types.ts'
import { currentCaller, setProgramInvocation } from '../../context/session_context.ts'
import { IOResult } from '../../io/types.ts'
import { YieldBudget } from '../../io/yield_budget.ts'
import { registerSecrets } from '../../secrets/registry.ts'
import { MountMode } from '../../types.ts'
import type * as asyncContextModule from '../../utils/async_context.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { SessionState } from '../session/session.ts'
import { Workspace } from './workspace.ts'

// The browser-runtime branch under node's test runner: no task isolation, so
// the newest frame can belong to another line.
vi.mock('../../utils/async_context.ts', async (importOriginal) => {
  const real = await importOriginal<typeof asyncContextModule>()
  return {
    ...real,
    asyncContextIsolatesTasks: false,
    createAsyncContext<T>() {
      return new real.FallbackStorage<T>()
    },
  }
})

const printToken: CLIVerbFn = (_config, _paths, _texts, ctx) => {
  const token = ctx.flags.token as string | undefined
  return [new TextEncoder().encode(`${String(token)}\n`), new IOResult()]
}

// Another session starts a program at one turn of the plan and runs it until
// the fetch, so its frame is the newest from there. Read then, the plan would
// take `probe` for the function and fetch nothing.
it("a program line fetches for its CLI while another session's program runs", async () => {
  const other = new SessionState({ sessionId: 'other' })
  let release = (): void => undefined
  let inner = 0
  let planned = 0
  let startAt = 0
  registerSecrets('fake-overlapped', z.strictObject({}), () => {
    planned = inner
    release()
    return Promise.resolve({ fields: { CLI_ROOT: 'r0' } })
  })
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const run = YieldBudget.prototype.run
  const spy = vi.spyOn(YieldBudget.prototype, 'run').mockImplementation(function (
    this: YieldBudget,
  ) {
    if (currentCaller().program !== null) inner += 1
    if (inner > 0 && inner === startAt) {
      startAt = 0
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      void setProgramInvocation(other, () => held)
    }
    return run.call(this)
  })
  try {
    for (let at = 0; at <= planned; at++) {
      const ws = new Workspace(
        { '/': new RAMVFS() },
        { mode: MountMode.WRITE, env: { CLI_ROOT: { from: 'fake-overlapped', ref: 'root' } } },
      )
      try {
        ws.registerCli(
          'probe',
          new CLI({
            spec: new CommandSpec({
              name: 'probe',
              arguments: [new Argument('--token', { env: 'CLI_ROOT' })],
            }),
            handlers: { '': new CLIHandler({ fn: printToken }) },
          }),
        )
        await ws.shell('probe() { echo function; }')
        inner = 0
        startAt = at
        expect(stdoutStr(await ws.shell('nice probe'))).toBe('r0\n')
      } finally {
        release()
        await ws.close()
      }
    }
    expect(planned).toBeGreaterThan(1)
  } finally {
    spy.mockRestore()
  }
})
