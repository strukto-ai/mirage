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

import { describe, expect, it } from 'vitest'
import { JobTable } from '../../../../execution/job/index.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { handleJobs } from './jobs.ts'
import { shellLines, simulate } from '../../../../../tests/sim/driver.ts'
import { pendingRun, quiet } from '../../../../../tests/workspace/fixtures/job_runners.ts'

function decode(b: Uint8Array): string {
  return new TextDecoder().decode(b)
}

describe('handleJobs', () => {
  it('returns empty output when no jobs', async () => {
    const jt = new JobTable()
    const [out, io] = await handleJobs(jt, ['jobs'])
    expect((out as Uint8Array).byteLength).toBe(0)
    expect(io.exitCode).toBe(0)
  })

  it('lists jobs with id, status, command', async () => {
    const jt = new JobTable()
    const j = await jt.submit({
      command: 'foo',
      run: quiet,
      abort: new AbortController(),
      cwd: '/',
    })
    const abort = new AbortController()
    const task = pendingRun(abort)
    await jt.submit({ command: 'bar', run: task, abort, cwd: '/' })
    await jt.wait(j.id)
    const [out] = await handleJobs(jt, ['jobs'])
    const text = decode(out as Uint8Array)
    expect(text).toContain('[1]-  Done                    foo\n')
    expect(text).toContain('[2]+  Running                 bar &\n')
  })

  it('removes completed jobs from the table', async () => {
    const jt = new JobTable()
    const j = await jt.submit({
      command: 'foo',
      run: quiet,
      abort: new AbortController(),
      cwd: '/',
    })
    await jt.wait(j.id)
    await handleJobs(jt, ['jobs'])
    expect(jt.listJobs()).toHaveLength(0)
  })
})

const RUNNING = '[1]+  Running                 sleep 100 &\n'
const DONE = '[1]+  Done                    sleep 1\n'

// bash's child shell starts with a copy of its shell's list. Once it has listed
// a running job, its own `jobs -n` leaves that job out, and one it reported as
// ended is gone from its copy; its shell still shows both. Mirrors Python's
// test_a_child_shell_marks_what_it_lists_for_itself.
it.each([
  [
    'sleep 100 &',
    'echo "$(jobs -n; echo in; jobs -n)"; jobs -n; echo out; jobs -n',
    `${RUNNING}in\n${RUNNING}out\n`,
  ],
  [
    'sleep 100 &',
    'jobs; echo "$(jobs -n; echo in)"; sleep 90 & echo "$(jobs -n)"',
    `${RUNNING}in\n[2]+  Running                 sleep 90 &\n`,
  ],
  [
    'sleep 100 &',
    'echo "$(jobs; echo "$(jobs -n; echo in)"; jobs)"; jobs -n',
    `${RUNNING}in\n${RUNNING}${RUNNING}`,
  ],
  [
    'sleep 100 &',
    'echo "$(echo "$(jobs -n)"; jobs -n; echo in; jobs -n)"',
    `${RUNNING}${RUNNING}in\n`,
  ],
  ['sleep 100 &', 'exec 3< <(sleep 1; jobs -n); jobs; cat <&3', RUNNING.repeat(2)],
  [
    'sleep 1 & sleep 2',
    'echo "$(jobs; echo in; jobs)"; jobs; echo out; jobs',
    `${DONE}in\n${DONE}out\n`,
  ],
  [
    'sleep 1 & sleep 2',
    'echo "$(jobs; echo "$(jobs; echo in)"; jobs %1 2>&1)"; jobs',
    `${DONE}in\nbash: line 1: jobs: %1: no such job\n${DONE}`,
  ],
  [
    'sleep 100 & sleep 1 & sleep 2',
    'echo "$(jobs %2; echo in; jobs)"; jobs',
    `[2]+  Done                    sleep 1\nin\n${RUNNING}` +
      '[1]-  Running                 sleep 100 &\n[2]+  Done                    sleep 1\n',
  ],
  [
    'sleep 100 & sleep 1 & sleep 2',
    'f() { cat "$1"; }; echo "$(jobs %2; f <(sleep 1; jobs) | cat)"',
    `[2]+  Done                    sleep 1\n${RUNNING}`,
  ],
])('a child shell marks what it lists for itself: %s, %s', async (started, line, said) => {
  const { outcome } = await simulate(
    1,
    shellLines(() => new RAMVFS(), started, line),
  )
  expect(outcome[1]?.[0]).toBe(said)
})

it('names a command as the shell prints it', async () => {
  const line =
    'sleep 1 >/dev/null & (sleep 1)& sleep 1 2>/dev/null|&cat & ' +
    "jobs; jobs '%( sleep'; jobs -l %%; wait"
  const { outcome } = await simulate(
    1,
    shellLines(() => new RAMVFS(), line),
  )
  expect(outcome[0]?.[0].replaceAll(/ +\d{3,} /g, ' N ')).toBe(
    '[1]   Running                 sleep 1 > /dev/null &\n' +
      '[2]-  Running                 ( sleep 1 ) &\n' +
      '[3]+  Running                 sleep 1 2> /dev/null 2>&1 | cat &\n' +
      '[2]-  Running                 ( sleep 1 ) &\n' +
      '[3]+ N Running                 sleep 1 2> /dev/null 2>&1\n' +
      ' N                       | cat &\n',
  )
})
