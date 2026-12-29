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
import '../runtime/engines.ts'
import { CommandSpec } from '../commands/spec/types.ts'
import { CLIHandler } from '../commands/cli/types.ts'
import type { Context } from '../commands/config.ts'

import { describe, expect, it, vi } from 'vitest'
import { LanguageRuntime } from '../runtime/language.ts'
import type { Runtime } from '../runtime/base.ts'
import { buildRuntime } from '../runtime/table.ts'
import { ScriptSource, type Program, type RunResult } from '../runtime/types.ts'
import { RAMVFS } from '../vfs/ram/ram.ts'
import { type FileStat, Limit, MountMode, type PathSpec } from '../types.ts'
import { Workspace } from './workspace/workspace.ts'
import { programs } from './lookup/lookup.ts'
import { CLI } from '../commands/cli/types.ts'
import { IOResult } from '../io/types.ts'
import { CHUNK_SIZE } from '../io/cooperative.ts'
import { PipeRecorder } from './executor/redirect.ts'
import { Channel, JobConsole } from '../shell/console/index.ts'
import { onLog } from '../test-utils.ts'

class SignalProbeRuntime extends LanguageRuntime {
  readonly language = 'python'
  readonly name = 'probe'
  aborted = false

  constructor() {
    super({ captures: ['python3', 'python'] })
  }

  interpret(_engine: unknown, _program: Program, ctx: Context): Promise<RunResult> {
    return new Promise((resolve) => {
      ctx.signal?.addEventListener('abort', () => {
        this.aborted = true
        resolve({ exitCode: 1 })
      })
    })
  }
}

const DEC = new TextDecoder()

function buildWs(): Workspace {
  const ram = new RAMVFS()
  return new Workspace({ '/': ram }, { mode: MountMode.WRITE })
}

// An interpreter runs under the line's one deadline like any other command:
// past it the run's signal aborts, a busy guest is interrupted, and the line
// answers 124.
describe('interpreters at the line deadline', () => {
  function lineWs(machines: Runtime[], seconds: number): Workspace {
    return new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        machines,
        commandLimits: { '@line': new Limit({ timeoutSeconds: seconds }) },
      },
    )
  }

  it('aborts the run signal so a runtime can reclaim what it spawned', async () => {
    // The budget starts before the line's passes, so the run has to be given
    // one they cannot spend on a loaded runner to start at all.
    const probe = new SignalProbeRuntime()
    const ws = lineWs([probe], 1)
    try {
      const r = await ws.shell('cd /data && python3 -c "hang"')
      expect(r.exitCode).toBe(124)
      expect(DEC.decode(r.stderr)).toContain('line: timed out after 1s')
      expect(probe.aborted).toBe(true)
    } finally {
      await ws.close()
    }
  }, 60_000)

  it('a busy pyodide loop trips the deadline instead of wedging the event loop', async () => {
    const ws = lineWs([buildRuntime('pyodide')], 0.5)
    try {
      const started = Date.now()
      const r = await ws.shell('cd /data && python3 -c "while True: pass"')
      expect(r.exitCode).toBe(124)
      expect(DEC.decode(r.stderr)).toContain('line: timed out after 0.5s')
      expect(Date.now() - started).toBeLessThan(60_000)
    } finally {
      await ws.close()
    }
  }, 120_000)

  // A guest can catch the interrupt and go on, which only ending its worker stops.
  it('a pyodide program that catches its interrupt is ended, and the next one runs', async () => {
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [buildRuntime('pyodide')] },
    )
    const program = 'while True:\n  try:\n    while True: pass\n  except BaseException: pass\n'
    const stopped = await ws.shell(`cd /data && timeout 1 python3 - <<'PY'\n${program}PY`)
    expect(stopped.exitCode).toBe(124)
    expect(DEC.decode(stopped.stderr)).toBe('')
    const next = await ws.shell('python3 -c "print(1)"')
    expect(next.stdoutText).toBe('1\n')
    await ws.close()
  }, 60_000)

  it('a pyodide program that catches an abort does not hold the workspace open', async () => {
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [buildRuntime('pyodide')] },
    )
    ws.createSession('watch')
    const program =
      "open('/data/started', 'w').close()\n" +
      'while True:\n  try:\n    while True: pass\n  except BaseException: pass\n'
    const stop = new AbortController()
    const running = ws.shell(`python3 - <<'PY'\n${program}PY`, { signal: stop.signal })
    const stopped = expect(running).rejects.toThrow()
    await vi.waitFor(
      async () => {
        const seen = await ws.shell('test -e /data/started', { sessionId: 'watch' })
        expect(seen.exitCode).toBe(0)
      },
      { timeout: 30_000 },
    )
    stop.abort()
    await stopped
    await ws.close()
  }, 60_000)

  it('what a killed pyodide program left open lands on a mount slower than its grace', async () => {
    let slow = false
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        machines: [buildRuntime('pyodide')],
        policies: [
          {
            preVfs: async (ctx) => {
              if (slow && ctx.write) await new Promise((resolve) => setTimeout(resolve, 1_500))
              return null
            },
          },
        ],
      },
    )
    const program =
      'import time\n' +
      "a = open('/data/a', 'w'); a.write('A'); a.flush()\n" +
      "b = open('/data/b', 'w'); b.write('B'); b.flush()\n" +
      "open('/data/started', 'w').close()\n" +
      'while True: time.sleep(0.1)\n'
    await ws.shell(`python3 - <<'PY' &\n${program}PY`)
    await vi.waitFor(
      async () => {
        expect((await ws.shell('test -e /data/started')).exitCode).toBe(0)
      },
      { timeout: 30_000 },
    )
    slow = true
    expect((await ws.shell('kill $!; wait $!')).exitCode).toBe(143)
    slow = false
    expect((await ws.shell('cat /data/a /data/b')).stdoutText).toBe('AB')
    await ws.close()
  }, 60_000)

  it('a busy monty loop trips the deadline and the worker is reclaimed', async () => {
    const ws = lineWs([buildRuntime('monty')], 0.25)
    try {
      const r = await ws.shell('cd /data && python3 -c "while True: pass"')
      expect(r.exitCode).toBe(124)
      expect(DEC.decode(r.stderr)).toContain('line: timed out after 0.25s')
    } finally {
      // close() must not hang on the killed worker's session.
      await ws.close()
    }
  }, 60_000)

  // QuickJS runs on a worker, which the line's abort ends at the deadline.
  it('a busy JS loop trips the deadline instead of wedging the event loop', async () => {
    const ws = lineWs([buildRuntime('quickjs')], 0.3)
    try {
      const started = Date.now()
      const r = await ws.shell('cd /data && node -e "while (true) {}"')
      expect(r.exitCode).toBe(124)
      expect(DEC.decode(r.stderr)).toContain('line: timed out after 0.3s')
      expect(Date.now() - started).toBeLessThan(30_000)
    } finally {
      await ws.close()
    }
  }, 60_000)

  it('a busy JS script CLI trips the deadline through the leaf signal', async () => {
    const ws = lineWs([buildRuntime('quickjs')], 0.3)
    ws.registerCli(
      'spin',
      new CLI({
        spec: new CommandSpec({ name: 'spin' }),
        script: new ScriptSource('while (true) {}', 'js'),
        runtime: 'quickjs',
      }),
    )
    try {
      const r = await ws.shell('spin')
      expect(r.exitCode).toBe(124)
      expect(DEC.decode(r.stderr)).toContain('line: timed out after 0.3s')
      expect((await ws.shell('echo next')).exitCode).toBe(0)
    } finally {
      await ws.close()
    }
  }, 60_000)
})

// Expanding a word list is a pass over every word: a long one yields as it
// goes, so the line's deadline lands inside it rather than after it.
describe('the line deadline inside a long expansion', () => {
  const x = Array.from({ length: 2_000_000 }, (_, i) => String(i + 1)).join('\n')

  it.each(['set -- $x', 'a=($x); : "${a[@]}"'])('%s stops at the deadline', async (line) => {
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.WRITE,
        commandLimits: { '@line': new Limit({ timeoutSeconds: 0.3 }) },
        env: { x },
        maxEnv: null,
      },
    )
    try {
      const started = performance.now()
      const r = await ws.shell(line)
      expect(r.exitCode).toBe(124)
      expect(performance.now() - started).toBeLessThan(1500)
    } finally {
      await ws.close()
    }
  })

  // The expansion yields as it makes words, so the deadline lands inside a
  // long brace range.
  it('lands the line deadline in a long brace range', async () => {
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      { mode: MountMode.WRITE, commandLimits: { '@line': new Limit({ timeoutSeconds: 0.3 }) } },
    )
    try {
      const started = performance.now()
      const r = await ws.shell('echo {1..1000000} > /dev/null')
      expect(r.exitCode).toBe(124)
      expect(performance.now() - started).toBeLessThan(3000)
    } finally {
      await ws.close()
    }
  })
})

// find and xargs run on once their reader left, since a write kills their
// commands and not them. A reader the deadline stopped did not leave, whether it
// was reading, had stopped or never began.
describe('the line deadline stops what find and xargs run', () => {
  const lines = [
    "find /data/a -exec sh -c 'BODY' \\;",
    "printf '/data/a\\0' | find -files0-from - -exec sh -c 'BODY' \\;",
    "echo a | xargs sh -c 'BODY'",
  ]
  const readers = ['', ' | tail -n 1', ' | head -n 1', ' | sleep 5']
  it.each(readers.flatMap((reader) => lines.map((l) => l + reader)))('%s', async (line) => {
    const ram = new RAMVFS()
    ram.store.files.set('/a', new Uint8Array([97]))
    const ws = new Workspace(
      { '/data': ram },
      { mode: MountMode.WRITE, commandLimits: { '@line': new Limit({ timeoutSeconds: 0.2 }) } },
    )
    try {
      const r = await ws.shell(line.replace('BODY', 'yes; sleep 1; echo > /data/late'))
      expect(r.exitCode).toBe(124)
      for (const left of ws.jobTable.processes.live()) await left.join()
      expect([...ram.store.files.keys()]).toEqual(['/a'])
    } finally {
      await ws.close()
    }
  })
})

// A substitution writes to its shell's stderr, so what it said is not lost
// with it.
it.each([
  ['x=$(echo a >&2; sleep 5)', 124, '', 'a\nline: timed out after 0.5s\n'],
  [
    'echo $(echo a >&2) $(cat /nope; sleep 5)',
    124,
    '',
    'a\ncat: /nope: No such file or directory\nline: timed out after 0.5s\n',
  ],
  ['{ x=$(echo a >&2; sleep 5); } 2>&1 | cat', 124, 'a\n', 'line: timed out after 0.5s\n'],
  ['x=$(echo a >&2; kill $$)', 143, '', 'a\n'],
])('a stopped line keeps what its substitution said: %s', async (line, code, out, err) => {
  const ws = new Workspace(
    { '/': new RAMVFS() },
    { mode: MountMode.WRITE, commandLimits: { '@line': new Limit({ timeoutSeconds: 0.5 }) } },
  )
  try {
    const r = await ws.shell(line)
    expect([r.exitCode, r.stdoutText, r.stderrText]).toEqual([code, out, err])
  } finally {
    await ws.close()
  }
})

// A job runs under the `@line` limit of the line that started it, from its
// own start: past it the job answers 124 and the line's message, while the
// line's own deadline leaves it alone.
describe('background job at the line limit', () => {
  function jobWs(seconds: number): Workspace {
    return new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.WRITE,
        commandLimits: { '@line': new Limit({ timeoutSeconds: seconds }) },
        maxMemory: null,
      },
    )
  }

  it('the line timing out leaves a job started late in it alone', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const ram = new GatedRAM()
    ram.store.files.set('/gate', new TextEncoder().encode('bg-done\n'))
    const ws = new Workspace(
      { '/': ram },
      { commandLimits: { '@line': new Limit({ timeoutSeconds: 6 }) } },
    )
    try {
      const line = ws.shell('sleep 4; cat /gate & sleep 30')
      await vi.advanceTimersByTimeAsync(4000)
      await ram.reached
      await vi.advanceTimersByTimeAsync(4000)
      expect((await line).exitCode).toBe(124)
      ram.open()
      const job = await ws.jobTable.wait(1, ws.defaultSessionId)
      expect(job.exitCode).toBe(0)
      expect(DEC.decode(await job.console.snapshot(Channel.STDOUT))).toBe('bg-done\n')
    } finally {
      vi.useRealTimers()
      ram.open()
      await ws.close()
    }
  })

  it.each(['sleep 5', 'seq 1 1000000000 > /dev/null', '{ sleep 5; echo x; }'])(
    '%s & runs under the limit from its own start',
    async (job) => {
      const ws = jobWs(0.2)
      try {
        expect((await ws.shell(`${job} &`)).exitCode).toBe(0)
        const done = await ws.jobTable.wait(1, ws.defaultSessionId)
        expect(done.exitCode).toBe(124)
        expect(DEC.decode(await done.console.snapshot(Channel.STDOUT))).toBe('')
        expect(DEC.decode(await done.console.snapshot(Channel.STDERR))).toBe(
          'line: timed out after 0.2s\n',
        )
        expect(ws.processTable.live()).toHaveLength(0)
      } finally {
        await ws.close()
      }
    },
  )

  it('output cleanup failure preserves the job timeout', async () => {
    const failure = Object.assign(new Error('spool lost a write'), { code: 'EIO' })
    const take = vi.spyOn(PipeRecorder.prototype, 'take').mockRejectedValueOnce(failure)
    const debug = vi.fn()
    const stopLog = onLog('mirage.workspace.executor.redirect', 'debug', debug)
    const ws = jobWs(0.05)
    try {
      expect((await ws.shell('sleep 5 > /data/g &')).exitCode).toBe(0)
      const done = await ws.jobTable.wait(1, ws.defaultSessionId)
      expect(done.exitCode).toBe(124)
      expect(DEC.decode(await done.console.snapshot(Channel.STDERR))).toBe(
        'line: timed out after 0.05s\n',
      )
      expect(take).toHaveBeenCalledTimes(1)
      expect(debug).toHaveBeenCalledWith('kept output not written: Error: spool lost a write')
      expect(ws.processTable.live()).toHaveLength(0)
    } finally {
      take.mockRestore()
      stopLog()
      await ws.close()
    }
  })

  it('a job runs to its own limit past the job that started it', async () => {
    const ws = jobWs(0.6)
    try {
      await ws.shell('{ sleep 0.4; { sleep 0.4; echo inner > /data/a; } & sleep 2; } &')
      expect((await ws.jobTable.wait(1, ws.defaultSessionId)).exitCode).toBe(124)
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect((await ws.shell('cat /data/a')).stdoutText).toBe('inner\n')
    } finally {
      await ws.close()
    }
  })

  it("a lifted line limit lifts a job's too", async () => {
    const ws = jobWs(0)
    try {
      const r = await ws.shell('{ sleep 0.3; echo done; } & wait $!; echo $?')
      expect(r.stdoutText).toBe('done\n0\n')
    } finally {
      await ws.close()
    }
  })

  it('a job keeps its own status inside the limit', async () => {
    const ws = jobWs(1)
    try {
      expect((await ws.shell('(exit 3) & wait $!; echo $?')).stdoutText).toBe('3\n')
    } finally {
      await ws.close()
    }
  })
})

describe('background job kill', () => {
  it('kill %1 aborts the runtime run of a background job', async () => {
    const probe = new SignalProbeRuntime()
    const ram = new RAMVFS()
    const ws = new Workspace({ '/data': ram }, { mode: MountMode.EXEC, machines: [probe] })
    try {
      await ws.shell('python3 -c "hang" &')
      await ws.shell('kill %1')
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(probe.aborted).toBe(true)
    } finally {
      await ws.close()
    }
  }, 60_000)

  it('a killed subshell stops its EXIT action', async () => {
    const ws = buildWs()
    const reached: string[] = []
    const kill = () => {
      ws.jobTable.processes
        .live()
        .find((p) => p.record.command.startsWith('(trap') && p.record.parent !== null)
        ?.terminate()
    }
    for (const name of ['started', 'reached'])
      ws.registerCli(
        name,
        new CLI({
          spec: new CommandSpec({ name }),
          handlers: {
            '': new CLIHandler({
              fn: () => {
                reached.push(name)
                // Due before the sleep's end, so it comes first on a slow machine too.
                if (name === 'started') setTimeout(kill, 10)
                return Promise.resolve([null, new IOResult()])
              },
            }),
          },
        }),
      )
    try {
      const line = '(trap "started; sleep 0.3; reached" EXIT; true); echo after'
      expect((await ws.shell(line)).stdoutText).toBe('after\n')
      await new Promise((resolve) => setTimeout(resolve, 600))
      expect(reached).toEqual(['started'])
    } finally {
      await ws.close()
    }
  }, 60_000)

  it('kill %1 interrupts a sleeping job promptly', async () => {
    const ws = buildWs()
    try {
      const started = Date.now()
      await ws.shell('sleep 60 &')
      await ws.shell('kill %1')
      await ws.shell('wait %1')
      expect(Date.now() - started).toBeLessThan(10_000)
    } finally {
      await ws.close()
    }
  }, 60_000)
})

const UNCAPPED = { '@all': new Limit({ walkLimit: -1 }) }

function wideRam(): RAMVFS {
  const ram = new RAMVFS()
  ram.store.files.set('/big', new TextEncoder().encode('line\n'.repeat(20_000)))
  ram.store.dirs.add('/wide')
  for (let d = 0; d < 100; d++) {
    ram.store.dirs.add(`/wide/d${String(d)}`)
    for (let f = 0; f < 200; f++)
      ram.store.files.set(`/wide/d${String(d)}/f${String(f)}`, new Uint8Array([120, 10]))
  }
  return ram
}

// CPU work must offer cancellation points even when every read is immediately ready.
describe('large in-memory commands', () => {
  it.each([
    'wc /big',
    'grep -c line /big',
    'cat /big | wc',
    'cat -s /blank',
    'head -n -2500000 /blank',
    'uniq /big',
  ])('honors a caller abort during %s', async (command) => {
    const ram = new RAMVFS()
    ram.store.files.set('/big', new TextEncoder().encode('line\n'.repeat(500_000)))
    ram.store.files.set('/blank', new TextEncoder().encode('\n'.repeat(2_500_000)))
    const ws = new Workspace({ '/': ram })
    const abort = new AbortController()
    let now = 0
    let timer: ReturnType<typeof setImmediate> | undefined
    let fired = false
    let consumed = 0
    let available = 0
    let progress: [number, number] | undefined
    const originalRead = ram.read.bind(ram)
    function stop(): void {
      fired = true
      progress = [consumed, available]
      abort.abort()
    }
    class ScannedBytes extends Uint8Array {
      override subarray(begin = 0, end?: number) {
        const result = super.subarray(begin, end)
        if (this.byteLength === available && result.byteLength < available) {
          consumed += result.byteLength
          timer ??= setImmediate(stop)
        }
        return result
      }
    }
    async function* read(...args: Parameters<RAMVFS['read']>): AsyncGenerator<Uint8Array> {
      const source = await originalRead(...args)
      if (!(source instanceof Uint8Array)) throw new Error('RAM input must be bytes')
      available += source.byteLength
      if (command.startsWith('head ')) {
        // One producer blob; track the slices passed to the selector.
        yield new ScannedBytes(source)
        return
      }
      yield source.subarray(0, CHUNK_SIZE)
      consumed += CHUNK_SIZE
      timer ??= setImmediate(stop)
      yield source.subarray(CHUNK_SIZE)
      consumed += source.byteLength - CHUNK_SIZE
    }
    const reading = vi.spyOn(ram, 'read').mockImplementation(read)
    // Keep the remaining RAM input ready, and let elapsed budget time
    // offer the abort callback a real loop turn.
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => {
      if (timer !== undefined) now += 20
      return now
    })
    try {
      await expect(ws.shell(command, { signal: abort.signal })).rejects.toMatchObject({
        name: 'AbortError',
      })
      expect(reading).toHaveBeenCalled()
      expect(fired).toBe(true)
      expect(progress?.[0]).toBeGreaterThan(0)
      expect(progress?.[0]).toBeLessThan(progress?.[1] ?? 0)
    } finally {
      clearImmediate(timer)
      clock.mockRestore()
      reading.mockRestore()
      await ws.close()
    }
  })

  // A walk the index answers awaits only microtasks; the op guard and the
  // tree walk hand the abort a turn.
  it.each([
    'find /wide -name nothing',
    'ls -lR /wide',
    'du -a /wide',
    'tree /wide',
    'grep -r nothing /wide',
    'rg nothing /wide',
    'cp -r /wide /copy',
    'chmod -R 700 /wide',
    'tar -cf /wide.tar /wide',
    'zip -qr /wide.zip /wide',
  ])('honors a caller abort during the walk of %s', async (command) => {
    const ws = new Workspace(
      { '/': [wideRam(), MountMode.WRITE, UNCAPPED] },
      { mode: MountMode.WRITE },
    )
    const abort = new AbortController()
    const timer = setTimeout(() => {
      abort.abort()
    }, 5)
    try {
      await expect(ws.shell(command, { signal: abort.signal })).rejects.toMatchObject({
        name: 'AbortError',
      })
    } finally {
      clearTimeout(timer)
      await ws.close()
    }
  })

  it('lets a caller abort tr after output starts', async () => {
    const ram = new RAMVFS()
    ram.store.files.set('/big', new TextEncoder().encode('line\n'.repeat(500_000)))
    const ws = new Workspace({ '/': ram })
    const abort = new AbortController()
    let now = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    let timer: ReturnType<typeof setTimeout> | undefined
    let fired = false
    try {
      const execution = await ws.shell('tr a b < /big', {
        signal: abort.signal,
        stream: true,
      })
      try {
        const first = await execution.events.next()
        if (first.done === true) throw new Error('tr finished before producing output')
        expect(first.value.stream).toBe('stdout')
        expect(first.value.data.byteLength).toBeGreaterThan(0)
        timer = setTimeout(() => {
          fired = true
          abort.abort()
        }, 0)
        // Elapsed work must let the real abort timer run, regardless of CPU speed:
        // from here each read of the clock is a second later, so the budget
        // yields at every turn until the timer is due.
        clock.mockImplementation(() => (now += 1_000))
        async function consume(): Promise<void> {
          for await (const event of execution.events) expect(event.stream).toBe('stdout')
        }
        await expect(consume()).rejects.toMatchObject({ name: 'AbortError' })
        expect(fired).toBe(true)
      } finally {
        await execution.close()
      }
    } finally {
      clearTimeout(timer)
      clock.mockRestore()
      await ws.close()
    }
  })
})

// Every program the shell resolves, given a big file and a wide directory,
// ends on its own or within a second of the caller's abort. Each runs in a
// subshell, so a `cd`, `set` or `exec` leaves the next one's shell as it was.
it('every program settles soon after an abort', async () => {
  const ws = new Workspace({ '/': [wideRam(), MountMode.READ, UNCAPPED] }, {})
  const internals = ws as unknown as {
    callSession(): Parameters<typeof programs>[0]
    registry: Parameters<typeof programs>[1]
  }
  const late: string[] = []
  try {
    for (const name of programs(internals.callSession(), internals.registry)) {
      for (const operand of ['/big', '/wide']) {
        const abort = new AbortController()
        let fired = -1
        const timer = setTimeout(() => {
          fired = performance.now()
          abort.abort()
        }, 5)
        let stuck: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            ws.shell(`( ${name} ${operand} )`, { signal: abort.signal }).catch((err: unknown) => {
              if (err instanceof Error && err.name === 'AbortError') return null
              throw err
            }),
            new Promise((resolve) => {
              stuck = setTimeout(() => {
                late.push(`${name} ${operand}: still running after 5s`)
                resolve(null)
              }, 5000)
            }),
          ])
        } finally {
          clearTimeout(timer)
          clearTimeout(stuck)
        }
        if (fired >= 0 && performance.now() - fired > 1000)
          late.push(`${name} ${operand}: ${((performance.now() - fired) / 1000).toFixed(2)}s late`)
      }
    }
  } finally {
    await ws.close()
  }
  expect(late).toEqual([])
}, 300_000)

class AbortedRAM extends RAMVFS {
  abort: (() => Promise<void>) | null = null

  override async unlink(path: PathSpec): Promise<void> {
    const abort = this.abort
    this.abort = null
    if (abort !== null) await abort()
    await super.unlink(path)
  }
}

// A RAM op never waits, so nothing would stop an aborted line's `rm` before
// its last operand. The command's dispatch refuses the op after the abort
// (`guardDispatch`), as Python's dispatcher does; the one in flight settles.
it.each(['signal', 'stop'])('an aborted line starts no further op: by its %s', async (way) => {
  const ram = new AbortedRAM()
  const names = Array.from({ length: 8 }, (_, n) => `/f${String(n)}`)
  for (const name of names) ram.store.files.set(name, new Uint8Array([120]))
  const ws = new Workspace({ '/': ram }, { mode: MountMode.WRITE })
  const controller = new AbortController()
  ram.abort =
    way === 'signal'
      ? () => {
          controller.abort()
          return Promise.resolve()
        }
      : async () => {
          await ws.cancel()
        }
  try {
    await expect(
      ws.shell(`rm ${names.join(' ')}`, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect([...ram.store.files.keys()].sort()).toEqual(names.slice(1))
  } finally {
    await ws.close()
  }
})

// A line run straight to a sink takes no signal from its caller, and the
// ops of its commands answer the workspace's stop all the same.
it('a line with no signal of its caller answers the stop', async () => {
  const ram = new AbortedRAM()
  const names = Array.from({ length: 8 }, (_, n) => `/f${String(n)}`)
  for (const name of names) ram.store.files.set(name, new Uint8Array([120]))
  const ws = new Workspace({ '/': ram }, { mode: MountMode.WRITE })
  ram.abort = async () => {
    await ws.cancel()
  }
  try {
    await expect(
      ws.shell(`rm ${names.join(' ')}`, { sink: new JobConsole() }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect([...ram.store.files.keys()].sort()).toEqual(names.slice(1))
  } finally {
    await ws.close()
  }
})

// The op the dispatch refuses ends its command with the abort, which a
// redirect takes as it takes a cancel: what was written into its file stays
// there, as a killed program's writes do, and nothing after the command
// runs. The file's own write answers no abort, in a line a command runs
// (`eval`) and in a function's body too, nor does the landing of what a
// copied descriptor still held.
describe.each(['signal', 'stop'])(
  'an aborted line keeps what it wrote to a file: by its %s',
  (way) => {
    it.each([
      '{ echo one; rm NAMES; echo two; } > /out',
      "eval '{ echo one; rm NAMES; echo two; } > /out'",
      'f() { echo one; rm NAMES; echo two; }; f > /out',
      "eval 'exec 3> /out; { echo one; rm NAMES; echo two; } >&3'",
    ])('%s', async (line) => {
      const ram = new AbortedRAM()
      const names = Array.from({ length: 8 }, (_, n) => `/f${String(n)}`)
      for (const name of names) ram.store.files.set(name, new Uint8Array([120]))
      const ws = new Workspace({ '/': ram }, { mode: MountMode.WRITE })
      const controller = new AbortController()
      ram.abort =
        way === 'signal'
          ? () => {
              controller.abort()
              return Promise.resolve()
            }
          : async () => {
              await ws.cancel()
            }
      try {
        await expect(
          ws.shell(line.replace('NAMES', names.join(' ')), { signal: controller.signal }),
        ).rejects.toMatchObject({ name: 'AbortError' })
        expect(DEC.decode(ram.store.files.get('/out'))).toBe('one\n')
        ram.store.files.delete('/out')
        expect([...ram.store.files.keys()].sort()).toEqual(names.slice(1))
      } finally {
        await ws.close()
      }
    })
  },
)

// The abort is the line's outcome, not the command's failure: worded as one,
// the command would hand the line on to its `||` branch. A mount's command
// and a CLI's leaf both pass the abort on.
describe.each(['signal', 'stop'])('an aborted command is no failed command: by its %s', (way) => {
  it.each(['rm NAMES', 'sweep'])('%s', async (command) => {
    const ram = new AbortedRAM()
    const names = Array.from({ length: 8 }, (_, n) => `/f${String(n)}`)
    for (const name of names) ram.store.files.set(name, new Uint8Array([120]))
    const ws = new Workspace({ '/': ram }, { mode: MountMode.WRITE })
    ws.registerCli(
      'sweep',
      new CLI({
        spec: new CommandSpec({ name: 'sweep' }),
        handlers: {
          '': new CLIHandler({
            fn: async (_client, _paths, _texts, ctx) => {
              if (ctx.vfs === undefined) throw new Error('no files')
              for (const name of names) await ctx.vfs.unlink(name)
              return [null, new IOResult()]
            },
          }),
        },
      }),
    )
    const controller = new AbortController()
    ram.abort =
      way === 'signal'
        ? () => {
            controller.abort()
            return Promise.resolve()
          }
        : async () => {
            await ws.cancel()
          }
    try {
      await expect(
        ws.shell(`${command.replace('NAMES', names.join(' '))} || echo failed > /flag`, {
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ name: 'AbortError' })
      expect([...ram.store.files.keys()].sort()).toEqual(names.slice(1))
    } finally {
      await ws.close()
    }
  })
})

class GatedRAM extends RAMVFS {
  reach: () => void = () => undefined
  open: () => void = () => undefined
  readonly reached = new Promise<void>((resolve) => {
    this.reach = resolve
  })
  readonly opened = new Promise<void>((resolve) => {
    this.open = resolve
  })

  override async stat(path: PathSpec): Promise<FileStat> {
    if (path.virtual === '/gate') {
      this.reach()
      await this.opened
    }
    return super.stat(path)
  }
}

// A job is not the caller's to abort, as bash leaves a background job alone
// on SIGINT: no signal of the line it outlives refuses its ops, the caller's
// or the workspace's stop, whether the shell forked it or a command the line
// ran did.
describe.each(['signal', 'stop'])('a job goes on after its line was aborted: by its %s', (way) => {
  it.each([
    '{ cat /gate; rm /f1 /f2; } & sleep 30',
    "eval '{ cat /gate; rm /f1 /f2; } &'; sleep 30",
  ])('%s', async (line) => {
    const ram = new GatedRAM()
    for (const name of ['/f1', '/f2', '/f3', '/gate'])
      ram.store.files.set(name, new Uint8Array([120]))
    const ws = new Workspace({ '/': ram }, { mode: MountMode.WRITE })
    const controller = new AbortController()
    void ram.reached.then(async () => {
      if (way === 'signal') controller.abort()
      else await ws.cancel()
    })
    try {
      await expect(ws.shell(line, { signal: controller.signal })).rejects.toMatchObject({
        name: 'AbortError',
      })
      ram.open()
      expect((await ws.shell('wait')).exitCode).toBe(0)
      expect([...ram.store.files.keys()].sort()).toEqual(['/f3', '/gate'])
    } finally {
      await ws.close()
    }
  })
})

it('keeps already produced redirect output after killing its job', async () => {
  let entered = (): void => undefined
  const sleeping = new Promise<void>((resolve) => {
    entered = resolve
  })
  const ws = new Workspace(
    { '/data': new RAMVFS() },
    {
      mode: MountMode.WRITE,
      policies: [
        {
          preCommand(ctx) {
            if (ctx.command === 'sleep') entered()
            return null
          },
        },
      ],
    },
  )
  try {
    expect((await ws.shell('(echo one; sleep 60) > /data/out &')).exitCode).toBe(0)
    await sleeping
    const result = await ws.shell('kill %1; wait %1; cat /data/out')
    expect(result.exitCode).toBe(0)
    expect(result.stdoutText).toBe('one\n')
    expect(result.stderrText).toBe('')
  } finally {
    await ws.close()
  }
})
