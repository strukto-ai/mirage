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
import { JobTable } from '../../../../execution/job/index.ts'
import { IOResult } from '../../../../io/types.ts'
import { ExecutionNode } from '../../../types.ts'
import { handleDisown } from './disown.ts'
import { pendingRun } from '../../../../../tests/workspace/fixtures/job_runners.ts'

// What `wait` still knows of a job that was running and of one that had left
// the list with status 3, once the options dropped the first.
it.each<[string[], number[], number[]]>([
  [[], [0], [3]],
  [['%2'], [0], [3]],
  [['-a', '%2'], [0], [3]],
  [['-r'], [], [3]],
  [['-ar'], [], [3]],
  [['-a'], [], []],
])('disown -a and -r forget the pids they drop: %j', async (options, running, ended) => {
  const table = new JobTable()
  const left = await table.submit({
    command: 'left',
    run: () => Promise.resolve([new IOResult({ exitCode: 3 }), new ExecutionNode()]),
    abort: new AbortController(),
    cwd: '/',
  })
  await table.wait(left.id)
  const abort = new AbortController()
  const job = await table.submit({ command: 'job', run: pendingRun(abort), abort, cwd: '/' })
  await table.popCompleted()
  const [, io] = await handleDisown(table, ['disown', ...options])
  expect([io.exitCode, table.listJobs()]).toEqual([0, []])
  const known = [job, left].map((j) => [...table.savedStatuses('', j.pid).values()])
  expect(known).toEqual([running, ended])
  await table.killAll()
})
