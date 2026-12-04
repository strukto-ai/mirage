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

import { expect, it } from 'vitest'
import { DEFAULT_PROCESS_PERMISSIONS } from '../../execution/process/config.ts'
import { ProcessTable } from '../../execution/process/table.ts'
import { EvaluationContext } from '../evaluation.ts'
import { SessionState } from '../session/session.ts'
import { forkCommand } from './fork.ts'

it.each([true, false])(
  'runs a command as its own process on a fork (in place: %s)',
  async (inPlace) => {
    const context = new EvaluationContext(new SessionState({ sessionId: 's' }))
    const processes = new ProcessTable()
    const seen: unknown[] = []
    const answer = await forkCommand(
      context,
      processes,
      'echo a',
      (evaluation) => {
        const [record] = processes.records()
        seen.push([
          evaluation.session === context.session,
          evaluation.session.processId === record?.id.pid,
          evaluation.frame.shell === null,
          record?.command,
        ])
        return Promise.resolve(3)
      },
      inPlace,
    )
    expect([answer, seen]).toEqual([[3, null], [[false, true, inPlace, 'echo a']]])
  },
)

it('is ended alone by a signal', async () => {
  const context = new EvaluationContext(new SessionState({ sessionId: 's' }))
  const processes = new ProcessTable()
  const answer = await forkCommand(
    context,
    processes,
    'sleep',
    (_evaluation, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(signal.reason as Error)
        })
        queueMicrotask(() => processes.live()[0]?.terminate(15))
      }),
    false,
  )
  expect(answer).toEqual([143, 15])
})

it('cannot fork in a session at its process limit', async () => {
  const session = new SessionState({
    sessionId: 's',
    processes: { ...DEFAULT_PROCESS_PERMISSIONS, max: 1 },
  })
  const context = new EvaluationContext(session)
  const processes = new ProcessTable()
  const second = (): Promise<[number, number | null]> =>
    forkCommand(context, processes, 'second', () => Promise.resolve(0), false)
  const answer = await forkCommand(
    context,
    processes,
    'first',
    async () => {
      await expect(second()).rejects.toMatchObject({ code: 'EAGAIN' })
      return 0
    },
    false,
  )
  expect(answer).toEqual([0, null])
})
