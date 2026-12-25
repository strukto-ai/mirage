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
import { IOResult } from '../../io/types.ts'
import { ExecutionNode } from '../../workspace/types.ts'
import { Channel, JobConsole, JobOutput } from '../../shell/console/index.ts'
import { JobTable } from './table.ts'
import type { JobResult } from './handle.ts'
import { type Held, Hold, JobWaits } from './waits.ts'

const OWN: Held = [null, Channel.STDOUT]
const ERR: Held = [null, Channel.STDERR]

describe('JobWaits', () => {
  it('join outlasts every job, including ones added meanwhile', async () => {
    const table = new JobTable()
    const waits = new JobWaits(new JobOutput(new JobConsole()), new JobConsole())
    let open: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      open = resolve
    })
    const finished: string[] = []
    const first = await table.submit({
      command: 'first',
      abort: new AbortController(),
      cwd: '/',
      run: async () => {
        const late = await table.submit({
          command: 'late',
          abort: new AbortController(),
          cwd: '/',
          run: async () => {
            await gate
            finished.push('late')
            return [new IOResult(), new ExecutionNode({ command: 'late' })] as JobResult
          },
        })
        waits.add(() => late.console.waitFinished(), [OWN])
        finished.push('first')
        return [new IOResult(), new ExecutionNode({ command: 'first' })] as JobResult
      },
    })
    waits.add(() => first.console.waitFinished(), [OWN])
    let joined = false
    const join = waits.join().then(() => {
      joined = true
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(joined).toBe(false)
    open()
    await join
    expect(finished).toEqual(['first', 'late'])
  })

  it('counts a job only through a stream the capture reads', () => {
    const capture = new JobOutput(new JobConsole())
    const waits = new JobWaits(capture, new JobConsole())
    expect(waits.reached(capture, Channel.STDOUT)).toBe(waits)
    expect(waits.reached(capture, Channel.STDERR)).toBeNull()
    expect(waits.reached(new JobOutput(capture), Channel.STDOUT)).toBe(waits)
    const piped = new JobWaits(capture, new JobConsole(), null, new Set([Channel.STDERR]))
    expect(piped.reached(capture, Channel.STDERR)).toBe(piped)
  })

  it('counts a job in the capture around it through what this one does not read', () => {
    // `$( { ...& } | cat )` with `3>&1` around the pipeline: the job's copy
    // of the substitution's stdout holds the `$( )`, not the stage's pipe.
    const around = new JobOutput(new JobConsole())
    const outer = new JobWaits(around, new JobConsole())
    const shell = Symbol('shell')
    const pipe = new JobConsole()
    pipe.outside = { console: around, owners: new Set([shell]) }
    const stage = new JobOutput(pipe)
    const waits = new JobWaits(stage, new JobOutput(around), outer)
    expect(waits.reached(stage, { owner: shell, channel: Channel.STDOUT })).toBe(outer)
    expect(waits.reached(stage, { owner: Symbol('stage'), channel: Channel.STDOUT })).toBe(waits)
    expect(waits.reached(stage, Channel.STDOUT)).toBe(waits)
    expect(waits.reached(stage, Channel.STDERR)).toBeNull()
    const typed = new JobWaits(stage, new JobOutput(around))
    expect(typed.reached(stage, { owner: shell, channel: Channel.STDOUT })).toBeNull()
  })

  it('lets go of a child that closed what led into it', async () => {
    const waits = new JobWaits(new JobOutput(new JobConsole()), new JobConsole())
    const hold = waits.add(() => new Promise<void>(() => undefined), [OWN])
    let joined = false
    const join = waits.join().then(() => {
      joined = true
    })
    hold.settle([OWN, ERR])
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(joined).toBe(false)
    hold.settle([ERR])
    await join
  })

  it('keeps a hold while a copy still writes the stream', async () => {
    const copied: Held = [Symbol('shell'), Channel.STDOUT]
    const hold = new Hold([OWN, copied])
    const released = (): Promise<boolean> =>
      Promise.race([
        hold.released.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(resolve, 0, false)),
      ])
    hold.settle([ERR, copied])
    expect(await released()).toBe(false)
    hold.settle([ERR, [Symbol('shell'), Channel.STDOUT]])
    expect(await released()).toBe(true)
  })

  it('fails the join when waiting for a child fails', async () => {
    const waits = new JobWaits(new JobOutput(new JobConsole()), new JobConsole())
    waits.add(() => Promise.reject(new Error('store lost')), [OWN])
    await expect(waits.join()).rejects.toThrow('store lost')
  })

  it('hands what the other jobs write on to the caller once it ends', async () => {
    const capture = new JobOutput(new JobConsole())
    const rest = new JobConsole()
    await new JobWaits(capture, rest).join()
    await capture.emit(Channel.STDERR, new TextEncoder().encode('late'))
    expect(new TextDecoder().decode(await rest.snapshot(Channel.STDERR))).toBe('late')
  })

  // A stage's job that waits on what runs after the pipeline (`( (until [ -e
  // go ]; do sleep .1; done) & ) | true; touch go`) would hold it forever:
  // bash's pipeline does not wait for it once the reader has gone. The job
  // keeps writing into the pipe, where its next write fails.
  it('stops once the reader has gone and hands nothing on', async () => {
    const capture = new JobOutput(new JobConsole())
    const target = capture.target
    let leave: () => void = () => undefined
    const gone = new Promise<void>((resolve) => {
      leave = resolve
    })
    const waits = new JobWaits(
      capture,
      new JobConsole(),
      null,
      new Set([Channel.STDOUT]),
      () => gone,
    )
    waits.add(() => new Promise<void>(() => undefined), [OWN])
    let joined = false
    const join = waits.join().then(() => {
      joined = true
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(joined).toBe(false)
    leave()
    await join
    expect(capture.target).toBe(target)
  })
})
