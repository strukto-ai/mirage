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

import { afterAll, describe, expect, it, vi } from 'vitest'
import type { Context } from '../../../commands/types.ts'
import type { BridgeDispatchFn, FunctionCall, Program, RunAnswer } from '../../types.ts'
import { answerOf } from '../../binding.ts'
import { MontyRuntime } from './index.ts'
import { MontyUnavailableError } from './errors.ts'
import { called } from './runtime.ts'
import type { JsonValue } from '../../../types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { ContentType, FileStat, FileType, MountMode, PathSpec } from '../../../types.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { PrefixResolver } from '../../resolver.ts'
import { RuntimeFiles } from '../../files.ts'
import { context } from '../../../../tests/workspace/fixtures/context.ts'
import { materialize } from '../../../io/types.ts'
import { bindOver, runContext } from '../../../../tests/runtime/fixtures/bridge.ts'
import { MemoryBudget, runWithMemory } from '../../../io/memory.ts'
import { captureLogs } from '../../../test-utils.ts'
import { buildEntry, buildRuntime } from '../../table.ts'
import type * as MontyModule from '@pydantic/monty'
import { remoteUrl, type MontyConfig } from './config.ts'
import { REMOTE_REQUEST_TIMEOUT } from './constants.ts'
import { abortable } from '../../../stdlib/asyncio.ts'

// Each remote pool Mirage asks for, and what it asked for; each runs on a
// local pool, so the run is real.
const remote = vi.hoisted(() => ({
  asked: [] as [string, Record<string, unknown>][],
  closed: 0,
}))

vi.mock('@pydantic/monty', async (importOriginal) => {
  const real = await importOriginal<typeof MontyModule>()
  return {
    ...real,
    MontyRemote: {
      create: async (url: string, options: Record<string, unknown>) => {
        remote.asked.push([url, options])
        const pool = await real.Monty.create()
        return {
          checkout: (opts: Record<string, unknown>) => pool.checkout(opts as never),
          close: async () => {
            remote.closed += 1
            await pool.close()
          },
        }
      },
    },
  }
})

function makeBridge(
  seed: Record<string, Uint8Array>,
  opts: { appendOp?: boolean } = {},
): {
  dispatch: BridgeDispatchFn
  files: Map<string, Uint8Array>
  writes: [string, Uint8Array][]
  mutations: string[]
  appends: [string, Uint8Array][]
  pwrites: [string, number, Uint8Array][]
} {
  const files = new Map(Object.entries(seed))
  const dirs = new Set<string>()
  const writes: [string, Uint8Array][] = []
  const mutations: string[] = []
  const appends: [string, Uint8Array][] = []
  const pwrites: [string, number, Uint8Array][] = []
  const dispatch: BridgeDispatchFn = (op, path, bytes, dst, attrs) => {
    if (attrs?.admitOnly) return Promise.resolve(undefined)
    if (op === 'read') {
      const data = files.get(path)
      if (data === undefined) {
        // The real dispatcher rejects with coded fs errors (ENOENT et
        // al); the mock mirrors that contract.
        return Promise.reject(Object.assign(new Error(path), { code: 'ENOENT' }))
      }
      return Promise.resolve(data)
    }
    if (op === 'write') {
      const data = bytes ?? new Uint8Array()
      files.set(path, data)
      writes.push([path, data])
      return Promise.resolve(undefined)
    }
    if (op === 'create') {
      files.set(path, new Uint8Array())
      return Promise.resolve(undefined)
    }
    if (op === 'truncate') {
      files.set(path, new Uint8Array())
      return Promise.resolve(undefined)
    }
    if (op === 'append') {
      if (opts.appendOp === false) {
        // What a backend without the op really rejects with (S3
        // registers write but not append).
        return Promise.reject(
          Object.assign(new Error("no op 'append'"), { code: 'ENOTSUP', op: 'append' }),
        )
      }
      const data = bytes ?? new Uint8Array()
      const cur = files.get(path) ?? new Uint8Array()
      const merged = new Uint8Array(cur.length + data.length)
      merged.set(cur, 0)
      merged.set(data, cur.length)
      files.set(path, merged)
      appends.push([path, data])
      return Promise.resolve(undefined)
    }
    if (op === 'pwrite') {
      const data = bytes ?? new Uint8Array()
      const offset = attrs?.offset ?? 0
      const cur = files.get(path) ?? new Uint8Array()
      const merged = new Uint8Array(Math.max(cur.length, offset + data.length))
      merged.set(cur, 0)
      merged.set(data, offset)
      files.set(path, merged)
      pwrites.push([path, offset, data])
      return Promise.resolve(undefined)
    }
    if (op === 'mkdir' || op === 'rmdir' || op === 'unlink') {
      if (op === 'unlink') files.delete(path)
      if (op === 'mkdir') dirs.add(path)
      if (op === 'rmdir') dirs.delete(path)
      mutations.push(`${op} ${path}`)
      return Promise.resolve(undefined)
    }
    if (op === 'rename') {
      const data = files.get(path)
      if (data !== undefined && dst !== undefined) {
        files.delete(path)
        files.set(dst, data)
      }
      mutations.push(`rename ${path} ${dst ?? ''}`)
      return Promise.resolve(undefined)
    }
    // The file adapter builds each row from a name plus one stat, so the double
    // answers both.
    if (op === 'stat') {
      if (dirs.has(path))
        return Promise.resolve(new FileStat({ name: path, type: FileType.DIRECTORY }))
      const found = files.get(path)
      if (found === undefined) {
        return Promise.reject(Object.assign(new Error(path), { code: 'ENOENT' }))
      }
      return Promise.resolve(
        new FileStat({
          name: path,
          size: found.length,
          type: FileType.FILE,
          content: ContentType.TEXT,
        }),
      )
    }
    const prefix = path
    const entries: string[] = []
    for (const p of files.keys()) {
      if (p.startsWith(prefix) && !p.slice(prefix.length).includes('/')) entries.push(p)
    }
    // A directory the run itself made lists slash-marked, the way
    // slash-marking backends answer their listings.
    for (const d of dirs) {
      if (d.startsWith(prefix) && !d.slice(prefix.length).includes('/')) entries.push(d + '/')
    }
    if (entries.length === 0 && !dirs.has(prefix.replace(/\/$/, ''))) {
      return Promise.reject(Object.assign(new Error(`no such dir: ${prefix}`), { code: 'ENOENT' }))
    }
    return Promise.resolve(entries)
  }
  return { dispatch, files, writes, mutations, appends, pwrites }
}

async function interpret(
  rt: MontyRuntime,
  program: Partial<Program> & { code: string },
  extra: Partial<Context> = {},
): Promise<RunAnswer> {
  const engine = await rt.engine()
  return answerOf((output, errors) =>
    rt.interpret(
      engine,
      { args: [], stdin: null, ...program },
      runContext(rt, extra),
      output,
      errors,
    ),
  )
}

function run(
  rt: MontyRuntime,
  code: string,
  args: string[] = [],
  env: Record<string, string> = {},
): Promise<RunAnswer> {
  return interpret(rt, { code, args }, { env })
}

const text = (b: Uint8Array | null): string => (b === null ? '' : new TextDecoder().decode(b))

describe('MontyRuntime', () => {
  const runtimes: MontyRuntime[] = []
  const make = (
    dispatch?: BridgeDispatchFn,
    listMounts: () => string[] = () => [],
  ): MontyRuntime => {
    const rt = new MontyRuntime()
    if (dispatch !== undefined) bindOver(rt, dispatch, new PrefixResolver(listMounts))
    runtimes.push(rt)
    return rt
  }

  afterAll(async () => {
    for (const rt of runtimes) await rt.close()
  })

  // A program's whole answer: what it prints, its exit code, and a
  // phrase its stderr carries (null: nothing on stderr). The env rows
  // read a copy of the run env, like python's MontyFs keeps
  // dict(environ); the clock rows read the host clock; resolve() and
  // absolute() are lexical, a str like python.
  it.each<
    [
      string,
      { code: string; args?: string[]; env?: Record<string, string>; stdin?: string },
      number,
      string,
      string | null,
    ]
  >([
    ['print', { code: 'print(21 * 2)' }, 0, '42\n', null],
    ['syntax', { code: 'def broken(' }, 1, '', 'SyntaxError'],
    ['error keeps stdout', { code: "print('before')\n1/0" }, 1, 'before\n', 'ZeroDivisionError'],
    ['argv', { code: 'print(argv[1:])', args: ['a', 'b'] }, 0, "['a', 'b']\n", null],
    ['stdin', { code: 'print(stdin.decode())', stdin: 'piped' }, 0, 'piped\n', null],
    ['no stdin', { code: 'print(stdin is None)' }, 0, 'True\n', null],
    [
      'run env',
      { code: "import os\nprint(os.getenv('MY_VAR', 'unset'))", env: { MY_VAR: 'v1' } },
      0,
      'v1\n',
      null,
    ],
    [
      'missing env key',
      {
        code: "import os\ntry:\n    os.environ['nope']\nexcept KeyError as e:\n    print('KeyError', e)",
        env: { K: 'v' },
      },
      0,
      "KeyError 'nope'\n",
      null,
    ],
    [
      'env mutation stays in the guest',
      { code: "import os\nos.environ['K'] = 'guest'\nprint(os.getenv('K'))", env: { K: 'v' } },
      0,
      'v\n',
      null,
    ],
    [
      'host clock',
      {
        code:
          'from datetime import datetime, date, timezone\n' +
          'n = datetime.now()\n' +
          'print(n.year >= 2025, n.tzinfo)\n' +
          'a = datetime.now(timezone.utc)\n' +
          'print(a.tzinfo)\n' +
          't = date.today()\n' +
          'print(t.year >= 2025)',
      },
      0,
      'True None\nUTC\nTrue\n',
      null,
    ],
    [
      'lexical resolve',
      {
        code:
          'from pathlib import Path\n' +
          "r = Path('rel/x.txt').resolve()\n" +
          'print(type(r).__name__, r)\n' +
          "a = Path('/abs/y.txt').absolute()\n" +
          'print(type(a).__name__, a)',
      },
      0,
      'str /rel/x.txt\nstr /abs/y.txt\n',
      null,
    ],
  ])(
    'runs a program: %s',
    async (_name, program, exitCode, stdout, stderr) => {
      const result = await interpret(
        make(),
        {
          code: program.code,
          args: program.args ?? [],
          stdin: program.stdin === undefined ? null : new TextEncoder().encode(program.stdin),
        },
        { env: program.env ?? {} },
      )
      expect([result.exitCode, text(result.stdout)]).toEqual([exitCode, stdout])
      if (stderr === null) expect(text(result.stderr)).toBe('')
      else expect(text(result.stderr)).toContain(stderr)
    },
    30_000,
  )

  it('a deadline SIGKILLs the busy worker and reports exit 124', async () => {
    const rt = make()
    await expect(
      interpret(rt, { code: 'while True: pass' }, { timeoutSeconds: 0.3 }),
    ).rejects.toThrow(/monty: timed out after 0.3s/)
  }, 30_000)

  it('an aborted signal SIGKILLs the busy worker and reports exit 1', async () => {
    const rt = make()
    const ctrl = new AbortController()
    setTimeout(() => {
      ctrl.abort()
    }, 200)
    const result = await interpret(rt, { code: 'while True: pass' }, { signal: ctrl.signal })
    expect(result.exitCode).toBe(1)
  }, 30_000)

  it.each(['cancel', 'timeout', 'exit', 'error'] as const)(
    'stops in-flight functions when the run ends with %s',
    async (end) => {
      const stop = new AbortController()
      let start = (): void => undefined
      const entered = new Promise<void>((resolve) => {
        start = resolve
      })
      let cancelled = false
      const pending: FunctionCall = async (_given, signal) => {
        start()
        if (signal === undefined) throw new Error('missing callback signal')
        try {
          return await abortable(new Promise<never>(() => undefined), signal)
        } finally {
          cancelled = signal.aborted
        }
      }
      const finish: FunctionCall = async () => {
        await entered
        if (end === 'error') throw new Error('failed')
        return null
      }
      const code = {
        cancel: 'await pending()',
        timeout: 'await pending()',
        exit: 'pending()\nawait finish()\nraise SystemExit',
        error: 'import asyncio\nawait asyncio.gather(pending(), finish())',
      }[end]
      if (end === 'timeout') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        const running = interpret(
          make(),
          { code },
          {
            signal: stop.signal,
            runtime: { execAllowed: true, functions: { pending, finish } },
            ...(end === 'timeout' ? { timeoutSeconds: 60 } : {}),
          },
        )
        await entered
        if (end === 'timeout') {
          vi.advanceTimersByTime(60_000)
          await expect(running).rejects.toThrow('monty: timed out after 60s')
        } else {
          if (end === 'cancel') stop.abort()
          expect((await running).exitCode).toBe(end === 'exit' ? 0 : 1)
        }
        expect(cancelled).toBe(true)
      } finally {
        stop.abort()
        if (end === 'timeout') vi.useRealTimers()
      }
    },
    30_000,
  )

  it('truncates nothing when its open stat revokes the run', async () => {
    const ctrl = new AbortController()
    const calls: string[] = []
    const rt = make(
      (op) => {
        calls.push(op)
        if (op !== 'stat') return Promise.resolve(undefined)
        ctrl.abort(new Error('revoked'))
        return Promise.resolve(new FileStat({ name: 'f', type: FileType.FILE, size: 3 }))
      },
      () => ['/data/'],
    )
    await interpret(rt, { code: "open('/data/f', 'w')" }, { signal: ctrl.signal }).catch(
      () => undefined,
    )
    expect(calls).toEqual(['stat'])
  }, 30_000)

  it('argv[0] is prog when the caller names the program', async () => {
    // A named caller (a CLI install) owns argv[0]; without one the
    // interpreter's own placeholder stands, as `python3 -c` expects.
    const named = await interpret(make(), { code: 'print(argv[0])', args: ['a'], prog: 'pager' })
    expect([named.exitCode, text(named.stdout)]).toEqual([0, 'pager\n'])
    const plain = await run(make(), 'print(argv[0])')
    expect(text(plain.stdout)).toBe('main.py\n')
  }, 30_000)

  it('serves os.environ as a dict of the run env', async () => {
    // The same nine reads the python host answers, so a program can be
    // written against either. Declining the engine's os.environ call
    // used to raise "not supported in this environment" here only.
    const code = [
      'import os',
      "print(os.environ.get('K'))",
      "print(os.environ.get('nope', 'dflt'))",
      "print(os.environ['K'])",
      "print('K' in os.environ, 'nope' in os.environ)",
      'print(sorted(os.environ))',
      'print(sorted(os.environ.items()))',
      'print(len(os.environ))',
      'print(type(os.environ).__name__)',
    ].join('\n')
    const result = await run(make(), code, [], { K: 'v', OTHER: 'w' })
    expect(result.exitCode).toBe(0)
    expect(text(result.stdout)).toBe(
      [
        'v',
        'dflt',
        'v',
        'True False',
        "['K', 'OTHER']",
        "[('K', 'v'), ('OTHER', 'w')]",
        '2',
        'dict',
      ]
        .map((line) => line + '\n')
        .join(''),
    )
  }, 30_000)

  it('a rename leaving the mount view raises EXDEV without dispatching', async () => {
    // The file adapter refuses a pair on different mounts before dispatching,
    // and a destination outside the view is the same boundary.
    const { dispatch, mutations } = makeBridge({ '/s3/a.txt': new Uint8Array([1]) })
    const rt = make(dispatch, () => ['/s3/'])
    const result = await run(
      rt,
      'from pathlib import Path\n' +
        'try:\n' +
        "    Path('/s3/a.txt').rename('/etc/b.txt')\n" +
        'except OSError as exc:\n' +
        "    print('typed:', exc)\n",
    )
    expect(result.exitCode).toBe(0)
    expect(text(result.stdout)).toContain('Errno 18')
    expect(mutations).toEqual([])
  }, 30_000)

  it('host filesystem stays invisible', async () => {
    // A path outside the view is refused with python's own
    // FileNotFoundError — the python host answers this exact type.
    const result = await run(
      make(),
      "from pathlib import Path\nprint(Path('/etc/passwd').read_text())",
    )
    expect(result.exitCode).toBe(1)
    expect(text(result.stderr)).toContain('FileNotFoundError')
  }, 30_000)

  it('max_memory caps a run and leaves a small one alone', async () => {
    const rt = new MontyRuntime({ config: { maxMemory: '1M' } })
    runtimes.push(rt)
    const big = await run(rt, 'x = [0] * 10_000_000')
    expect(big.exitCode).toBe(1)
    expect(text(big.stderr)).toContain('MemoryError')
    const small = await run(rt, 'print(sum(range(10)))')
    expect([small.exitCode, text(small.stdout)]).toEqual([0, '45\n'])
  }, 30_000)

  it('holds no more than its workspace has left', async () => {
    const rt = new MontyRuntime({ config: { maxMemory: '1G' } })
    runtimes.push(rt)
    const big = await runWithMemory(new MemoryBudget(1024 * 1024, () => 0), () =>
      run(rt, 'x = [0] * 10_000_000'),
    )
    expect(big.exitCode).toBe(1)
    expect(text(big.stderr)).toContain('MemoryError')
    const free = await run(rt, 'print(len([0] * 10_000_000))')
    expect([free.exitCode, text(free.stdout)]).toEqual([0, '10000000\n'])
  }, 30_000)

  it('max_memory must be a size', () => {
    expect(() => new MontyRuntime({ config: { maxMemory: 'lots' } })).toThrow(
      /max_memory must be a size/,
    )
    expect(() => new MontyRuntime({ config: { maxMemory: ' 10M ' } })).not.toThrow()
    expect(() => new MontyRuntime({ config: { maxMemory: 1048576 } })).not.toThrow()
  })

  it("a bound run takes the caller's cwd, not the session's", async () => {
    const rt = new MontyRuntime()
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.EXEC, machines: [rt] })
    try {
      expect((await ws.shell('mkdir /data/sub; cd /data')).exitCode).toBe(0)
      const code = 'import os; print(os.getcwd())'
      const fallback = await answerOf((output, errors) =>
        rt.execute([], [], context({ flags: { c: code } }), { output, errors }),
      )
      expect(text(fallback.stdout)).toBe('/\n')
      const explicit = await answerOf((output, errors) =>
        rt.execute(
          [],
          [],
          context({ flags: { c: code }, cwd: PathSpec.fromStrPath('/data/sub') }),
          { output, errors },
        ),
      )
      expect(text(explicit.stdout)).toBe('/data/sub\n')
    } finally {
      await ws.close()
    }
  })

  it('a failed mutation raises the typed guest exception, not a bare Error', async () => {
    // The real dispatcher rejects with coded fs errors (pinned in
    // dispatcher.test.ts), and monty picks the guest exception from
    // `err.name`, so an untranslated rejection is uncatchable.
    const failing =
      (code: string): BridgeDispatchFn =>
      (op, path) => {
        if (op === 'readdir') return Promise.resolve([])
        return Promise.reject(Object.assign(new Error(path), { code }))
      }
    const missing = await run(
      make(failing('ENOENT')),
      'from pathlib import Path\n' +
        'try:\n' +
        "    Path('/ram/gone.txt').unlink()\n" +
        'except FileNotFoundError as exc:\n' +
        "    print('typed:', exc)\n",
    )
    expect(missing.exitCode).toBe(0)
    expect(text(missing.stdout)).toContain('typed:')

    const taken = await run(
      make(failing('EEXIST')),
      'from pathlib import Path\n' +
        'try:\n' +
        "    Path('/ram/d').mkdir()\n" +
        'except FileExistsError as exc:\n' +
        "    print('typed:', exc)\n",
    )
    expect(taken.exitCode).toBe(0)
    expect(text(taken.stdout)).toContain('typed:')
  }, 30_000)

  it('a cross-mount rename raises a catchable OSError with EXDEV', async () => {
    const { dispatch, mutations } = makeBridge({ '/a/f.txt': new Uint8Array([1]) })
    const rt = make(dispatch, () => ['/a/', '/b/'])
    const result = await run(
      rt,
      'from pathlib import Path\n' +
        'try:\n' +
        "    Path('/a/f.txt').rename('/b/f.txt')\n" +
        'except OSError as exc:\n' +
        "    print('typed:', exc)\n",
    )
    expect(result.exitCode).toBe(0)
    expect(text(result.stdout)).toContain('Errno 18')
    expect(text(result.stdout)).toContain('Invalid cross-device link')
    expect(mutations).toEqual([])
  }, 30_000)

  it('refuses a file read past the memory room from the engine callback', async () => {
    const { dispatch } = makeBridge({ '/s3/big.bin': new Uint8Array(2_000_000) })
    const rt = make(dispatch)
    const result = await runWithMemory(new MemoryBudget(1_000_000, () => 0), () =>
      run(
        rt,
        "try:\n    open('/s3/big.bin', 'rb').read(1)\nexcept MemoryError as exc:\n    print('MemoryError', exc)",
      ),
    )
    expect(text(result.stdout)).toBe('MemoryError memory exhausted\n')
  }, 30_000)

  it('reads by a fresh row once a call changed the file', async () => {
    // The row an open stat'd answers its read only until a call changes a
    // file: a file past the memory room, replaced by one that fits before
    // the read, is read (python's
    // test_monty_reads_by_a_fresh_row_once_a_call_changed_the_file).
    const { dispatch } = makeBridge({ '/s3/big.bin': new Uint8Array(2_000_000) })
    const rt = make(dispatch, () => ['/s3/'])
    const result = await runWithMemory(new MemoryBudget(1_000_000, () => 0), () =>
      run(
        rt,
        'from pathlib import Path\n' +
          "f = open('/s3/big.bin', 'rb')\n" +
          "Path('/s3/big.bin').write_bytes(b'small')\n" +
          'print(f.read())',
      ),
    )
    expect(text(result.stderr)).toBe('')
    expect(text(result.stdout)).toBe("b'small'\n")
  }, 30_000)

  it('a missing virtual file surfaces as an error without poisoning the runtime', async () => {
    const { dispatch } = makeBridge({ '/s3/a.txt': new Uint8Array([1]) })
    const rt = make(dispatch)
    const bad = await run(rt, "from pathlib import Path\nPath('/s3/missing.txt').read_text()")
    expect(bad.exitCode).toBe(1)
    expect(text(bad.stderr)).toContain('Error')
    const ok = await run(rt, 'print(1 + 1)')
    expect(ok.exitCode).toBe(0)
    expect(text(ok.stdout)).toBe('2\n')
  }, 30_000)

  it('an append carries the delta, never the whole file', async () => {
    // Monty hands the append hook the new text alone; re-sending the
    // accumulated content would make a write loop quadratic against
    // the backend (python's test_monty_append_sends_only_the_new_bytes).
    const { dispatch, appends, writes, files } = makeBridge({
      '/s3/log.txt': new TextEncoder().encode('a'),
    })
    const result = await run(
      make(dispatch),
      "for part in ['b', 'c', 'd']:\n" +
        "    with open('/s3/log.txt', 'a') as f:\n" +
        '        f.write(part)',
    )
    expect(result.exitCode).toBe(0)
    expect(text(files.get('/s3/log.txt') ?? new Uint8Array())).toBe('abcd')
    expect(appends.map(([p, b]) => [p, text(b)])).toEqual([
      ['/s3/log.txt', 'b'],
      ['/s3/log.txt', 'c'],
      ['/s3/log.txt', 'd'],
    ])
    expect(writes).toEqual([])
  }, 30_000)

  it.each([
    ['wb', "[b'a', b'b', b'c']"],
    ['w', "['a', 'b', 'c']"],
  ])(
    'a write loop on one open file (%s) lands once',
    async (mode, parts) => {
      // Monty hands every write on (a binary one with its position, a text
      // one as an append) and says nothing at a close, so sending each on
      // costs a backend call per write, and on a mount with no append or
      // positioned write of its own (S3) a read and a rewrite of the whole
      // file per write. The open's handle keeps them until they land, as a
      // process's buffered file does (python's test_monty_write_loop_lands_once).
      const { dispatch, appends, writes, files, pwrites } = makeBridge({})
      const result = await run(
        make(dispatch),
        `with open('/s3/out.bin', '${mode}') as f:\n` +
          `    for part in ${parts}:\n` +
          '        f.write(part)',
      )
      expect(result.exitCode).toBe(0)
      expect(text(files.get('/s3/out.bin') ?? new Uint8Array())).toBe('abc')
      expect(pwrites.map(([p, at, b]) => [p, at, text(b)])).toEqual([['/s3/out.bin', 0, 'abc']])
      expect(appends).toEqual([])
      expect(writes).toEqual([])
    },
    30_000,
  )

  it('append falls back to whole-file writes when the mount has no append op', async () => {
    const { dispatch, appends, writes, files } = makeBridge(
      { '/s3/log.txt': new TextEncoder().encode('a') },
      { appendOp: false },
    )
    const rt = make(dispatch, () => ['/s3/'])
    const result = await run(
      rt,
      "for part in ['b', 'c']:\n" +
        "    with open('/s3/log.txt', 'a') as f:\n" +
        '        f.write(part)',
    )
    expect(result.exitCode).toBe(0)
    expect(appends).toEqual([])
    expect(text(files.get('/s3/log.txt') ?? new Uint8Array())).toBe('abc')
    // Each append's probe fails, then the bridge writes the whole content.
    expect(writes.map(([p, b]) => [p, text(b)])).toEqual([
      ['/s3/log.txt', 'ab'],
      ['/s3/log.txt', 'abc'],
    ])
  }, 30_000)

  // exist_ok forgives a directory, never a file — pathlib's own rule
  // (python's test_monty_mkdir_on_a_file_raises_even_under_exist_ok),
  // whether or not the guest read the file first.
  it.each([
    ['read first', "Path('/s3/a.txt').read_text()\n"],
    ['never read', ''],
  ])(
    'mkdir on a file raises even under exist_ok (%s)',
    async (_name, read) => {
      const { dispatch, mutations } = makeBridge({ '/s3/a.txt': new Uint8Array([1]) })
      const rt = make(dispatch, () => ['/s3/'])
      const result = await run(
        rt,
        `from pathlib import Path\n${read}Path('/s3/a.txt').mkdir(exist_ok=True)`,
      )
      expect(result.exitCode).toBe(1)
      expect(text(result.stderr)).toContain('FileExistsError')
      expect(mutations).toEqual([])
    },
    30_000,
  )

  it('refuses a path no mount serves, as python does', async () => {
    // The only filesystem a guest sees is the workspace's: with nothing
    // mounted at /tmp, a directory cannot be made there and a file
    // cannot be written, and a probe answers False.
    for (const code of [
      "from pathlib import Path\nPath('/tmp').mkdir()",
      "open('/tmp/x.txt', 'w').write('hi')",
    ]) {
      const result = await run(make(), code)
      expect(result.exitCode).toBe(1)
      expect(text(result.stderr)).toContain(
        'FileNotFoundError: [Errno 2] No such file or directory',
      )
    }
    const probe = await run(make(), "from pathlib import Path\nprint(Path('/tmp').exists())")
    expect(probe.exitCode).toBe(0)
    expect(text(probe.stdout)).toBe('False\n')
  }, 30_000)

  it('a dead worker maps to exit 1 with a note', async () => {
    // python's MontyCrashedError cannot be constructed from python
    // (the engine seals it), so this mapping is pinned here only; the
    // JS class is public and a fake pool injects the rejection.
    const monty = (await import('@pydantic/monty')) as unknown as {
      MontyCrashedError: new (message: string, options?: { timedOut?: boolean }) => Error
    }
    const crashed = (boom: Error) => ({
      checkout: () =>
        Promise.resolve({
          workerPid: undefined,
          feedRun: () => Promise.reject(boom),
          close: () => Promise.resolve(),
        }),
      close: () => Promise.resolve(),
    })
    const rt = make()
    ;((await rt.engine()) as unknown as { pool: unknown }).pool = crashed(
      new monty.MontyCrashedError('worker gone', { timedOut: false }),
    )
    const dead = await run(rt, 'print(1)')
    expect(dead.exitCode).toBe(1)
    expect(text(dead.stderr)).toBe('monty: worker crashed\n')

    const timedOut = make()
    ;((await timedOut.engine()) as unknown as { pool: unknown }).pool = crashed(
      new monty.MontyCrashedError('watchdog', { timedOut: true }),
    )
    const late = await run(timedOut, 'print(1)')
    expect(late.exitCode).toBe(1)
    expect(text(late.stderr)).toBe('monty: worker timed out\n')
  }, 30_000)

  it('reads what it wrote before the file lands', async () => {
    // A call after a write sees it, as a read after a flush does: what the
    // open's handle holds lands before the guest's next other call
    // (python's test_monty_reads_what_it_wrote_before_the_file_lands).
    const { dispatch, files } = makeBridge({})
    const result = await run(
      make(dispatch),
      'from pathlib import Path\n' +
        "f = open('/s3/out.txt', 'w')\n" +
        "f.write('one')\n" +
        "print(open('/s3/out.txt').read(), Path('/s3/out.txt').stat().st_size)\n" +
        "f.write('two')\n" +
        "print(open('/s3/out.txt').read())",
    )
    expect(text(result.stderr)).toBe('')
    expect(text(result.stdout)).toBe('one 3\nonetwo\n')
    expect(text(files.get('/s3/out.txt') ?? new Uint8Array())).toBe('onetwo')
  }, 30_000)

  // A mount that takes an open's create and refuses its writes.
  const refusingPwrite = (dispatch: BridgeDispatchFn): BridgeDispatchFn =>
    vi.fn<BridgeDispatchFn>((op, ...rest) =>
      op === 'pwrite'
        ? Promise.reject(Object.assign(new Error('Permission denied'), { code: 'EACCES' }))
        : dispatch(op, ...rest),
    )

  it("reports a file that cannot land at the run's end", async () => {
    // Writes still held at the end land as the process's exit lands them;
    // one that cannot fails the run and names the file (python's
    // test_monty_reports_a_file_that_cannot_land_at_the_runs_end).
    const { dispatch } = makeBridge({})
    const result = await run(
      make(refusingPwrite(dispatch)),
      "f = open('/s3/out.txt', 'w')\nf.write('x')\nprint('done')",
    )
    expect(text(result.stdout)).toBe('done\n')
    expect(result.exitCode).toBe(1)
    expect(text(result.stderr)).toMatch(/^monty: \/s3\/out\.txt: .*Permission denied/)
  }, 30_000)

  it('raises a landing that fails at the next call', async () => {
    // A landing made for the guest's next call raises there, as CPython
    // raises at the call that flushes (python's
    // test_monty_raises_a_landing_that_fails_at_the_next_call).
    const { dispatch } = makeBridge({})
    const result = await run(
      make(refusingPwrite(dispatch)),
      'import os\n' +
        "f = open('/s3/out.txt', 'w')\n" +
        "f.write('x')\n" +
        'try:\n' +
        "    os.path.exists('/s3/other')\n" +
        'except OSError as exc:\n' +
        "    print('OSError', exc)",
    )
    expect(text(result.stderr)).toBe('')
    expect(text(result.stdout)).toBe("OSError [Errno 13] Permission denied: '/s3/out.txt'\n")
  }, 30_000)

  it('never lands a refused landing later', async () => {
    // The handle whose landing was refused goes without landing again, so
    // the bytes the guest was told failed never reach the file, as a failed
    // fsync leaves nothing for close to write (python's
    // test_monty_a_refused_landing_never_lands_later).
    const { dispatch, files, pwrites } = makeBridge({})
    let refused = false
    const onceRefusing: BridgeDispatchFn = (op, ...rest) => {
      if (op !== 'pwrite' || refused) return dispatch(op, ...rest)
      refused = true
      return Promise.reject(Object.assign(new Error('Permission denied'), { code: 'EACCES' }))
    }
    const result = await run(
      make(onceRefusing),
      'import os\n' +
        "f = open('/s3/out.txt', 'w')\n" +
        "f.write('x')\n" +
        'try:\n' +
        "    os.path.exists('/s3/other')\n" +
        'except OSError as exc:\n' +
        '    print(type(exc).__name__)',
    )
    expect(text(result.stderr)).toBe('')
    expect(text(result.stdout)).toBe('PermissionError\n')
    expect(files.get('/s3/out.txt')).toEqual(new Uint8Array())
    expect(pwrites).toEqual([])
  }, 30_000)

  it("joins its end's landing when it is cancelled during it", async () => {
    // A cancel that reaches a run while its end lands the files the guest
    // held joins that landing: a file it had not reached yet still lands,
    // and one that cannot is reported (python's
    // test_monty_a_cancel_during_the_runs_end_joins_its_landing). The first
    // close waits at a gate; the spy's later calls are the real close.
    const { dispatch, files } = makeBridge({})
    const refusingA: BridgeDispatchFn = (op, path, ...rest) =>
      op === 'pwrite' && path === '/s3/a.txt'
        ? Promise.reject(Object.assign(new Error('Permission denied'), { code: 'EACCES' }))
        : dispatch(op, path, ...rest)
    let reached = (): void => undefined
    const closing = new Promise<void>((resolve) => {
      reached = resolve
    })
    let go = (): void => undefined
    const gate = new Promise<void>((resolve) => {
      go = resolve
    })
    const held = vi.spyOn(RuntimeFiles.prototype, 'close')
    held.mockImplementationOnce(async function (this: RuntimeFiles, fd: number) {
      reached()
      await gate
      await RuntimeFiles.prototype.close.call(this, fd)
    })
    const logs = captureLogs()
    try {
      const stop = new AbortController()
      const result = interpret(
        make(refusingA),
        {
          code:
            "a = open('/s3/a.txt', 'w')\n" +
            "b = open('/s3/b.txt', 'w')\n" +
            "a.write('A')\n" +
            "b.write('B')\n",
        },
        { signal: stop.signal },
      )
      await closing
      stop.abort()
      go()
      expect((await result).exitCode).toBe(1)
      expect(text(files.get('/s3/b.txt') ?? null)).toBe('B')
      const warned = logs.records.filter(
        (r) => r.name === 'mirage.runtime.python.monty.execution' && r.level === 'warn',
      )
      expect(warned).toHaveLength(1)
      expect(warned[0]?.message).toMatch(
        /^monty: an interrupted run's file did not land: \/s3\/a\.txt: .*Permission denied/,
      )
    } finally {
      logs.restore()
      held.mockRestore()
    }
  }, 30_000)

  it('lands every file past one whose client fails', async () => {
    // A file whose landing fails with any error is reported, and the files
    // after it still land (python's
    // test_monty_lands_every_file_past_one_whose_client_fails).
    const { dispatch, files } = makeBridge({})
    const failingA: BridgeDispatchFn = (op, path, ...rest) =>
      op === 'pwrite' && path === '/s3/a.txt'
        ? Promise.reject(new Error('upstream 502 Bad Gateway'))
        : dispatch(op, path, ...rest)
    const result = await run(
      make(failingA),
      "a = open('/s3/a.txt', 'w')\n" +
        "b = open('/s3/b.txt', 'w')\n" +
        "a.write('A')\n" +
        "b.write('B')\n",
    )
    expect(result.exitCode).toBe(1)
    expect(text(result.stderr)).toBe('monty: /s3/a.txt: upstream 502 Bad Gateway\n')
    expect(text(files.get('/s3/b.txt') ?? null)).toBe('B')
  }, 30_000)

  it('lands what a run wrote when its output fails', async () => {
    // A sink that rejects ends the run with its error, and the file the
    // program held open still lands (python's
    // test_monty_lands_what_a_run_wrote_when_its_output_fails).
    const { dispatch, files } = makeBridge({})
    const rt = make(dispatch)
    const engine = await rt.engine()
    const broken = (): Promise<void> => Promise.reject(new Error('Broken pipe'))
    await expect(
      rt.interpret(
        engine,
        {
          args: [],
          stdin: null,
          code: "f = open('/s3/out.txt', 'w')\nf.write('kept')\nprint('x')",
        },
        runContext(rt, {}),
        broken,
        broken,
      ),
    ).rejects.toThrow('Broken pipe')
    expect(text(files.get('/s3/out.txt') ?? null)).toBe('kept')
  }, 30_000)

  it('reads an unsized file once', async () => {
    // An open that only reads is a stat, which a mount that cannot size its
    // files answers too, so the file is fetched by the read alone (python's
    // test_monty_reads_an_unsized_file_once).
    const { dispatch } = makeBridge({ '/s3/a.json': new TextEncoder().encode('{"x": 1}') })
    const ops: string[] = []
    const unsized: BridgeDispatchFn = (op, path, ...rest) => {
      ops.push(op)
      if (op === 'stat' && path === '/s3/a.json') {
        return Promise.resolve(new FileStat({ name: path, type: FileType.FILE }))
      }
      return dispatch(op, path, ...rest)
    }
    const result = await run(
      make(unsized, () => ['/s3/']),
      "print(open('/s3/a.json').read())",
    )
    expect(text(result.stderr)).toBe('')
    expect(text(result.stdout)).toBe('{"x": 1}\n')
    expect(ops.filter((op) => op === 'read')).toEqual(['read'])
  }, 30_000)

  it('has the monty name', () => {
    expect(make().name).toBe('monty')
  })
})

describe('Workspace with the monty runtime', () => {
  it('reports an unavailable version runtime as command not found', async () => {
    const runtime = new MontyRuntime()
    vi.spyOn(runtime, 'version').mockRejectedValue(
      new MontyUnavailableError('install @pydantic/monty'),
    )
    const ws = new Workspace({ '/data': new RAMVFS() }, { machines: [runtime] })
    try {
      const io = await ws.shell('python3 --version')
      expect(io.exitCode).toBe(127)
      expect(new TextDecoder().decode(io.stdout)).toBe('')
      expect(new TextDecoder().decode(io.stderr)).toBe('python3: install @pydantic/monty\n')
    } finally {
      await ws.close()
    }
  })

  it('does not print Mirage versions for unbound interpreter commands', async () => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { machines: [] })
    try {
      for (const name of ['python3', 'python', 'node', 'js']) {
        const io = await ws.shell(`${name} --version`)
        expect(io.exitCode).toBe(127)
        expect(new TextDecoder().decode(io.stdout)).toBe('')
        expect(new TextDecoder().decode(io.stderr)).toBe(
          `bash: line 1: ${name}: command not found\n`,
        )
      }
    } finally {
      await ws.close()
    }
  })

  it('reports the guest Python version for --version and -V', async () => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { machines: [buildRuntime('monty')] })
    try {
      for (const line of ['python3 --version', 'python -V', 'python3 -VV']) {
        const io = await ws.shell(line)
        expect(io.exitCode).toBe(0)
        expect(new TextDecoder().decode(io.stdout)).toBe('Python 3.14.0 (monty)\n')
        expect(new TextDecoder().decode(io.stderr)).toBe('')
      }
    } finally {
      await ws.close()
    }
  })

  // Monty hands a binary write its position: the bytes land there.
  // Mirrors Python's test_a_binary_write_lands_where_the_program_seeks.
  it('lands a binary write where the program seeks', async () => {
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [buildRuntime('monty')] },
    )
    const code = [
      'f = open("/data/f", "wb")',
      'f.write(b"hello")',
      'f.seek(1)',
      'print(f.write(b"E"))',
      'f.close()',
      'print(open("/data/f", "rb").read())',
    ].join('\n')
    try {
      const io = await ws.shell(`python3 -c '${code}'`)
      expect(new TextDecoder().decode(io.stdout)).toBe("1\nb'hEllo'\n")
      expect(io.exitCode).toBe(0)
    } finally {
      await ws.close()
    }
  }, 30_000)

  // An empty write lands nowhere, so it is not refused for starting past
  // the end. Mirrors Python's test_an_empty_write_past_the_end_writes_nothing.
  it('writes nothing for an empty write past the end', async () => {
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [buildRuntime('monty')] },
    )
    const code = [
      'f = open("/data/f", "wb")',
      'f.write(b"ab")',
      'f.seek(5)',
      'print(f.write(b""))',
      'f.close()',
      'print(open("/data/f", "rb").read())',
    ].join('\n')
    try {
      const io = await ws.shell(`python3 -c '${code}'`)
      expect(new TextDecoder().decode(io.stdout)).toBe("0\nb'ab'\n")
      expect(io.exitCode).toBe(0)
    } finally {
      await ws.close()
    }
  }, 30_000)

  // Monty opens `w+b`, the one update mode it has: a read sees what the
  // handle wrote, and a write after a seek lands in place. Mirrors
  // Python's test_a_binary_update_handle_reads_what_it_wrote.
  it('reads back what a binary update handle wrote', async () => {
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [buildRuntime('monty')] },
    )
    const code = [
      'f = open("/data/f", "w+b")',
      'f.write(b"abc")',
      'f.seek(0)',
      'print(f.read())',
      'f.seek(1)',
      'print(f.write(b"Z"))',
      'f.close()',
      'print(open("/data/f", "rb").read())',
    ].join('\n')
    try {
      const io = await ws.shell(`python3 -c '${code}'`)
      expect(new TextDecoder().decode(io.stdout)).toBe("b'abc'\n1\nb'aZc'\n")
      expect(io.exitCode).toBe(0)
    } finally {
      await ws.close()
    }
  }, 30_000)

  // A walk to the bottom takes the read `find` takes: the whole subtree in
  // one answer, so no directory is listed, and the tree comes back as the
  // listings gave it. Mirrors Python's
  // test_monty_walk_reads_a_subtree_once_where_the_mount_answers_one.
  it('reads a subtree once to walk it where the mount answers one', async () => {
    const ram = new RAMVFS()
    const ws = new Workspace(
      { '/data': ram },
      { mode: MountMode.EXEC, machines: [buildRuntime('monty')] },
    )
    try {
      await ws.shell(
        'mkdir -p /data/sub/deep && echo a > /data/a.txt' +
          ' && echo b > /data/sub/b.txt && echo c > /data/sub/deep/c.txt',
      )
      const tree = vi.spyOn(ram, 'readTree')
      const listing = vi.spyOn(ram, 'readdir')
      const code = [
        'import os',
        'from pathlib import Path',
        'print([(d, ds, fs) for d, ds, fs in os.walk("/data")])',
        'print(sorted(str(p) for p in Path("/data").rglob("*.txt")))',
      ].join('\n')
      const io = await ws.shell(`python3 -c '${code}'`)
      expect(new TextDecoder().decode(io.stderr)).toBe('')
      expect(new TextDecoder().decode(io.stdout)).toBe(
        "[('/data', ['sub'], ['a.txt']), ('/data/sub', ['deep'], ['b.txt'])," +
          " ('/data/sub/deep', [], ['c.txt'])]\n" +
          "['/data/a.txt', '/data/sub/b.txt', '/data/sub/deep/c.txt']\n",
      )
      expect(tree).toHaveBeenCalledTimes(2)
      expect(listing).not.toHaveBeenCalled()
    } finally {
      await ws.close()
    }
  }, 30_000)

  // A scan that stops at a depth lists the directories it reaches rather
  // than reading a whole subtree for the levels it uses. Mirrors Python's
  // test_monty_glob_to_a_depth_lists_instead_of_reading_the_subtree.
  it('lists to a depth instead of reading the subtree', async () => {
    const ram = new RAMVFS()
    const ws = new Workspace(
      { '/data': ram },
      { mode: MountMode.EXEC, machines: [buildRuntime('monty')] },
    )
    try {
      await ws.shell(
        'mkdir -p /data/a/deep && echo x > /data/a/x.txt && echo y > /data/a/deep/y.txt',
      )
      const tree = vi.spyOn(ram, 'readTree')
      const code =
        'from pathlib import Path\nprint(sorted(str(p) for p in Path("/data").glob("*/*.txt")))'
      const io = await ws.shell(`python3 -c '${code}'`)
      expect(new TextDecoder().decode(io.stdout)).toBe("['/data/a/x.txt']\n")
      expect(tree).not.toHaveBeenCalled()
    } finally {
      await ws.close()
    }
  }, 30_000)

  // A run cut off while it holds a file open still lands what it wrote
  // there, as a killed process's writes reach its files. Mirrors Python's
  // test_monty_lands_what_an_interrupted_run_wrote.
  it('lands what an interrupted run wrote', async () => {
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [buildRuntime('monty')] },
    )
    const watched = vi.spyOn(RuntimeFiles.prototype, 'pwrite')
    try {
      const stop = new AbortController()
      const code = 'f = open("/data/out.txt", "w")\nf.write("kept")\nwhile True:\n    pass'
      const run = ws.shell(`python3 -c '${code}'`, { signal: stop.signal })
      await vi.waitFor(
        () => {
          expect(watched).toHaveBeenCalled()
        },
        { timeout: 20_000 },
      )
      await watched.mock.results[0]?.value
      stop.abort()
      await run.catch(() => undefined)
      const io = await ws.shell('cat /data/out.txt')
      expect(new TextDecoder().decode(io.stdout)).toBe('kept')
    } finally {
      watched.mockRestore()
      await ws.close()
    }
  }, 30_000)
})

describe('monty unavailable', () => {
  it('runInterpreter maps MontyUnavailableError to exit 127', async () => {
    const { runInterpreter } = await import('../../../commands/builtin/general/interpreter.ts')
    const { MontyUnavailableError } = await import('./index.ts')
    class UnavailableMonty extends MontyRuntime {
      override interpret(): Promise<never> {
        return Promise.reject(new MontyUnavailableError('install @pydantic/monty'))
      }
      override version(): Promise<never> {
        return this.interpret()
      }
    }
    const runtime = new UnavailableMonty()
    const out = runInterpreter(
      'python3',
      runtime,
      [],
      [],
      { stdin: null, flags: { c: 'print(1)' }, cwd: PathSpec.fromStrPath('/') },
      null,
    )
    if (out === null) throw new Error('no output')
    const [stdout, io] = out
    await materialize(stdout)
    expect(io.exitCode).toBe(127)
    expect(new TextDecoder().decode(io.stderr as Uint8Array)).toContain('@pydantic/monty')
  })
})

describe('python3 option table (CPython-pinned)', () => {
  // Each row runs its setup lines, then one python3 line: what that
  // line exits with, prints, and says on stderr (every phrase listed,
  // or nothing at all for '').
  it.each<[string, string[], string, number, string | null, string[] | '']>([
    [
      'takes -u before a script as a flag, not as the script',
      ["printf 'print(42)\\n' > /s.py"],
      'python3 -u /s.py',
      0,
      '42\n',
      '',
    ],
    [
      'exits 2 naming the letter for an unknown short option',
      [],
      "python3 -zz -c 'print(1)'",
      2,
      null,
      ['Unknown option: -z'],
    ],
    [
      "exits 2 with CPython's wording when a payload has no argument",
      [],
      'python3 -c',
      2,
      null,
      ['Argument expected for the -c option', 'usage: python3 [option] ...'],
    ],
    [
      'sets argv[0] to the script as typed',
      ["printf 'print(argv[0])\\n' > /s.py"],
      'python3 /s.py',
      0,
      '/s.py\n',
      '',
    ],
    ['sets argv[0] to -c under a payload', [], "python3 -c 'print(argv[0])'", 0, '-c\n', ''],
    [
      'refuses -m on a runtime with no import system',
      [],
      'python3 -m json.tool',
      1,
      null,
      ['-m', 'monty'],
    ],
    [
      'warns on an init switch monty cannot honor',
      [],
      "python3 -O -c 'print(1)'",
      0,
      null,
      ["-O is ignored by the 'monty' runtime"],
    ],
    ['does not warn for the by-design no-ops', [], "python3 -u -q -c 'print(1)'", 0, null, ''],
  ])('%s', async (_name, setup, line, exitCode, stdout, stderr) => {
    const ws = new Workspace(
      { '/': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        machines: [buildRuntime('monty')],
      },
    )
    try {
      for (const step of setup) await ws.shell(step)
      const io = await ws.shell(line)
      const err = new TextDecoder().decode(io.stderr)
      expect(io.exitCode).toBe(exitCode)
      if (stdout !== null) expect(new TextDecoder().decode(io.stdout)).toBe(stdout)
      if (stderr === '') expect(err).toBe('')
      else for (const phrase of stderr) expect(err).toContain(phrase)
    } finally {
      await ws.close()
    }
  })
})

describe('a remote monty', () => {
  const URL = 'https://monty.example'

  const shell = async (ws: Workspace, line: string) => {
    const io = await ws.shell(line)
    return { code: io.exitCode, out: text(io.stdout), err: text(io.stderr) }
  }

  it.each<[Record<string, unknown>, Record<string, string> | undefined]>([
    [{ apiKey: 'k' }, { authorization: 'Bearer k' }],
    [{}, undefined],
  ])(
    'runs on a remote pool of its own: %j',
    async (key, metadata) => {
      remote.asked.length = 0
      remote.closed = 0
      const spaces = [0, 1].map(
        () =>
          new Workspace(
            { '/d': new RAMVFS() },
            {
              mode: MountMode.EXEC,
              machines: { py: { provider: 'remote', runtime: 'monty', url: URL, ...key } },
            },
          ),
      )
      try {
        for (const ws of spaces) {
          const said = await shell(
            ws,
            `echo -n 6 > /d/n; python3 -c "print(int(open('/d/n').read()) * 7)"`,
          )
          expect(said.out).toBe('42\n')
        }
      } finally {
        for (const ws of spaces) await ws.close()
      }
      expect(remote.asked.map(([url]) => url)).toEqual([URL, URL])
      for (const [, options] of remote.asked) {
        expect(options.requestTimeout).toBe(REMOTE_REQUEST_TIMEOUT)
        const given = options.metadata as (() => Record<string, string>) | undefined
        expect(given?.()).toEqual(metadata)
      }
      expect(remote.closed).toBe(2)
    },
    30_000,
  )

  it('keeps a nested run remote', async () => {
    remote.asked.length = 0
    const [, rt] = buildEntry('py', { provider: 'remote', runtime: 'monty', url: URL })
    try {
      const said = await interpret(
        rt as MontyRuntime,
        { code: 'print(1)' },
        {
          processes: {
            checkSpawn: () => undefined,
            probe: () => true,
            signal: () => Promise.resolve(true),
            depth: 1,
          },
        },
      )
      expect(text(said.stdout)).toBe('1\n')
      expect(remote.asked.map(([url]) => url)).toEqual([URL])
    } finally {
      await rt.close()
    }
  }, 30_000)

  it('shows its runs on its own machine in ps', async () => {
    const ws = new Workspace(
      { '/d': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        machines: { py: { provider: 'remote', runtime: 'monty', url: URL } },
      },
    )
    try {
      const said = await shell(
        ws,
        "python3 -c 'import time; time.sleep(1)' & sleep 0.3; ps -o machine=; wait",
      )
      expect(said.out.split(/\s+/)).toContain('remote:py')
    } finally {
      await ws.close()
    }
  }, 30_000)

  it('exits 1 on one line when the server is out of reach', async () => {
    const real = await vi.importActual<typeof MontyModule>('@pydantic/monty')
    const [, rt] = buildEntry('py', {
      provider: 'remote',
      runtime: 'monty',
      url: 'http://127.0.0.1:1',
      apiKey: 's3cret',
    })
    ;((await (rt as MontyRuntime).engine()) as unknown as { module: unknown }).module = real
    const ws = new Workspace({ '/d': new RAMVFS() }, { mode: MountMode.EXEC, machines: [rt] })
    try {
      const said = await shell(ws, "python3 -c 'print(1)'")
      expect(said.code).toBe(1)
      expect(said.err.startsWith('monty: remote server: ')).toBe(true)
      expect(said.err.split('\n')).toHaveLength(2)
      expect(said.err).not.toContain('s3cret')
    } finally {
      await ws.close()
    }
  }, 30_000)

  it('is unavailable where monty has no remote client', async () => {
    const real = await vi.importActual<typeof MontyModule>('@pydantic/monty')
    const [, rt] = buildEntry('py', { provider: 'remote', runtime: 'monty', url: URL })
    ;((await (rt as MontyRuntime).engine()) as unknown as { module: unknown }).module = {
      ...real,
      MontyRemote: undefined,
    }
    const ws = new Workspace({ '/d': new RAMVFS() }, { mode: MountMode.EXEC, machines: [rt] })
    try {
      const said = await shell(ws, "python3 -c 'print(1)'")
      expect(said.code).toBe(127)
      expect(said.err).toBe("python3: a remote monty needs @pydantic/monty's Node build\n")
    } finally {
      await ws.close()
    }
  })

  it('never shows the key a refusal echoes', async () => {
    const real = await vi.importActual<typeof MontyModule>('@pydantic/monty')
    const [, rt] = buildEntry('py', {
      provider: 'remote',
      runtime: 'monty',
      url: URL,
      apiKey: 's3cret',
    })
    ;((await (rt as MontyRuntime).engine()) as unknown as { pool: unknown }).pool = {
      checkout: () => Promise.reject(new real.MontyRefusedError('denied:\r\nBearer s3cret')),
      close: () => Promise.resolve(),
    }
    try {
      const said = await run(rt as MontyRuntime, 'print(1)')
      expect(said.exitCode).toBe(1)
      expect(text(said.stderr)).toBe('monty: remote server: denied: Bearer <redacted>\n')
    } finally {
      await rt.close()
    }
  })

  it.each<[MontyConfig, string | null]>([
    [{ apiKey: 'pylf_v2_us_k' }, 'https://logfire-us.pydantic.dev'],
    [{ apiKey: 'pylf_v1_eu_k' }, 'https://logfire-eu.pydantic.dev'],
    [{ url: URL, apiKey: 'pylf_v2_us_k' }, URL],
    [{ url: URL }, URL],
    [{}, null],
  ])('reaches its url, else the region a Logfire key names: %j', (config, url) => {
    expect(remoteUrl(config)).toBe(url)
  })

  it.each(['k', 'pylf_v2_zz_k'])('needs a url for a key that names no known region: %s', (key) => {
    expect(() => new MontyRuntime({ config: { apiKey: key } })).toThrow(/needs a url/)
  })

  it('reaches the region a Logfire key alone names', async () => {
    remote.asked.length = 0
    const ws = new Workspace(
      { '/d': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        machines: { py: { provider: 'remote', runtime: 'monty', apiKey: 'pylf_v2_eu_k' } },
      },
    )
    try {
      expect((await shell(ws, "python3 -c 'print(1)'")).out).toBe('1\n')
    } finally {
      await ws.close()
    }
    expect(remote.asked.map(([url]) => url)).toEqual(['https://logfire-eu.pydantic.dev'])
  }, 30_000)
})

describe('called', () => {
  it('refuses a late callback before it starts', async () => {
    const call = vi.fn<FunctionCall>()
    await expect(called(call, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
    expect(call).not.toHaveBeenCalled()
  })

  it('keeps an argument named __proto__ as a key of its own', async () => {
    const got: Readonly<Record<string, JsonValue>>[] = []
    const call = (given: Readonly<Record<string, JsonValue>>): Promise<JsonValue> => {
      got.push(given)
      return Promise.resolve(null)
    }
    await called(
      call,
      new AbortController().signal,
      new Map<unknown, unknown>([['__proto__', 1]]),
      { a: 2 },
    )
    expect(
      got.map((one) => [Object.keys(one), Object.getPrototypeOf(one) as object | null]),
    ).toEqual([[['__proto__', 'a'], Object.prototype]])
  })

  it('refuses a key that is not a string and a number that is not finite', async () => {
    const call = (): Promise<JsonValue> => Promise.resolve(null)
    for (const raw of [new Map([[1, 'a']]), { a: Number.NaN }, { a: [Infinity] }]) {
      await expect(called(call, new AbortController().signal, raw)).rejects.toThrow(
        new TypeError('the value is not JSON serializable'),
      )
    }
  })
})
