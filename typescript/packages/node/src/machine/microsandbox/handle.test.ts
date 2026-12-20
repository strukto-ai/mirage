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

import { spawnSync } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type ByteSource } from '@struktoai/mirage-core/io/types'
import { MountMode, PathSpec } from '@struktoai/mirage-core/types'
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import { Workspace } from '../../workspace.ts'
import {
  CGROUP_LINE,
  CHECK_MARK,
  ENV_PRELUDE,
  EXEC_PRELUDE,
  envInput,
  runArgv,
  runDoneMark,
  runExitMark,
} from '@struktoai/mirage-core/machine/constants'
import { EMPTY_INPUT, ownSession } from './constants.ts'
import { MicrosandboxMachine } from './handle.ts'
import * as program from '../program.ts'
import { captured, machineRuntime, on } from '../../../tests/fixtures/machine.ts'
import { answerOf } from '@struktoai/mirage-core/runtime/binding'
import type { RunResult } from '@struktoai/mirage-core/runtime/types'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

type RunOptions = Parameters<typeof program.runProgram>[4]

/** What `msb` says, written through a run's sinks as `runProgram` writes it. */
async function said(
  options: RunOptions,
  stdout: string,
  stderr = '',
  exitCode = 0,
): Promise<RunResult> {
  if (stdout !== '') await options.output(ENC.encode(stdout))
  if (stderr !== '') await options.errors(ENC.encode(stderr))
  return { exitCode }
}

async function* piped(): AsyncIterable<Uint8Array> {
  await Promise.resolve()
  yield ENC.encode('input')
}

// A run's program leads a session of its own, and still gets its words
// unchanged and says how it ended.
it('runs a program in a session of its own as given', () => {
  const argv = ownSession(
    runArgv('t', 'n1', ['sh', '-c', 'printf "%s|" "$@"; exit 4', 'sh', 'a b', '']),
  )
  const done = spawnSync(argv[0] ?? '', argv.slice(1))
  expect([done.status, done.stdout.toString()]).toEqual([
    4,
    `a b||${DEC.decode(runDoneMark('n1'))}4\n`,
  ])
  expect(done.stderr.toString().endsWith(`${DEC.decode(runExitMark('n1'))}4\n`)).toBe(true)
})

/** `msb` answering status with `state` and failing the verbs in `refusals`. */
function fakeMsb(state = 'Running'): {
  state: string
  calls: string[][]
  signals: (AbortSignal | undefined)[]
  refusals: Map<string, string>
  resumed: Promise<void> | null
} {
  const msb = {
    state,
    calls: [] as string[][],
    signals: [] as (AbortSignal | undefined)[],
    refusals: new Map<string, string>(),
    resumed: null as Promise<void> | null,
  }
  vi.spyOn(program, 'runProgram').mockImplementation(async (_exe, _hint, args, _stdin, options) => {
    msb.calls.push(args.slice())
    msb.signals.push(options.signal)
    const verb = args[0] ?? ''
    if (verb === 'resume' && msb.resumed !== null) await msb.resumed
    const refusal = msb.refusals.get(verb)
    return said(
      options,
      verb === 'status' ? JSON.stringify({ status: msb.state }) : '',
      refusal ?? '',
      refusal === undefined ? 0 : 1,
    )
  })
  return msb
}

async function reached(): Promise<MicrosandboxMachine> {
  const machine = new MicrosandboxMachine('box', { sandbox: 'sb' })
  await machine.connect()
  await machine.close()
  return machine
}

describe('MicrosandboxMachine pause', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })
  it('resumes a paused sandbox after its status', async () => {
    const msb = fakeMsb('Paused')
    await new MicrosandboxMachine('box', { sandbox: 'sb' }).connect()
    expect(msb.calls).toEqual([
      ['status', 'sb', '--format', 'json'],
      ['resume', 'sb', '--quiet'],
    ])
  })
  it('fails the connect loud when the resume fails', async () => {
    const msb = fakeMsb('Paused')
    msb.refusals.set('resume', 'error: snapshot unreadable')
    await expect(new MicrosandboxMachine('box', { sandbox: 'sb' }).connect()).rejects.toThrow(
      'msb resume sb --quiet failed',
    )
  })
  it('pauses the sandbox it reached', async () => {
    const msb = fakeMsb()
    await (await reached()).pause()
    expect(msb.calls.at(-1)).toEqual(['pause', 'sb', '--quiet'])
  })
  it('leaves alone a sandbox it never reached', async () => {
    const msb = fakeMsb()
    await new MicrosandboxMachine('box', { sandbox: 'sb' }).pause()
    expect(msb.calls).toEqual([])
  })
  it('counts a sandbox already gone as paused', async () => {
    const msb = fakeMsb()
    const machine = await reached()
    msb.refusals.set('pause', 'error: sandbox not found: sb')
    await expect(machine.pause()).resolves.toBeUndefined()
  })
  it('raises any other pause failure', async () => {
    const msb = fakeMsb()
    const machine = await reached()
    msb.refusals.set('pause', 'error: sandbox "sb" has no live runtime')
    await expect(machine.pause()).rejects.toThrow('no live runtime')
  })
  it('leaves the sandbox alone for a later workspace that never ran', async () => {
    const msb = fakeMsb()
    const machine = new MicrosandboxMachine('box', { sandbox: 'sb' })
    await machine.connect()
    await machine.close()
    await machine.close()
    await machine.pause()
    expect(msb.calls).not.toContainEqual(['pause', 'sb', '--quiet'])
  })
  it('pauses a sandbox a resume under way at close reached', async () => {
    const msb = fakeMsb('Paused')
    let resume = (): void => undefined
    msb.resumed = new Promise((resolve) => {
      resume = resolve
    })
    const machine = new MicrosandboxMachine('box', { sandbox: 'sb' })
    const connecting = machine.connect()
    await vi.waitFor(() => {
      expect(msb.calls).toContainEqual(['resume', 'sb', '--quiet'])
    })
    const closing = machine.close()
    resume()
    await connecting
    await closing
    await machine.pause()
    expect(msb.calls.at(-1)).toEqual(['pause', 'sb', '--quiet'])
  })
  it('stops a resume on the caller signal', async () => {
    const msb = fakeMsb('Paused')
    const stop = new AbortController()
    await new MicrosandboxMachine('box', { sandbox: 'sb' }).connect(stop.signal)
    expect(msb.signals.at(-1)).toBe(stop.signal)
  })
  it('asks the workspace to pause it only with onPause: pause', () => {
    const asks = (onPause?: 'pause'): boolean =>
      new MicrosandboxMachine('box', {
        sandbox: 'sb',
        ...(onPause === undefined ? {} : { onPause }),
      }).configAsksToPause()
    expect([asks('pause'), asks()]).toEqual([true, false])
    expect(
      () => new MicrosandboxMachine('box', { sandbox: 'sb', onPause: 'stop' as never }),
    ).toThrow('microsandbox onPause must be one of pause, not "stop"')
  })
})

describe('MicrosandboxMachine', () => {
  it.each([
    ['{"status":"Stopped"}', 'not running'],
    ['{"status":"Crashed"}', 'not running'],
    ['{"status":"Draining"}', 'not running'],
    ['{"status":"Starting"}', 'not running'],
    ['{"status":"Created"}', 'not running'],
    ['{"status":"unknown"}', 'not running'],
    ['{}', 'unreadable json'],
    ['null', 'unreadable json'],
    ['[]', 'unreadable json'],
    ['not json', 'unreadable json'],
  ])('refuses unusable status %s before exec', async (status, message) => {
    // A guest that is not running, or whose status cannot be read, ran
    // nothing: the run ends 126 and says so, as any machine not reached.
    const invoke = vi
      .spyOn(program, 'runProgram')
      .mockImplementation((_exe, _hint, _args, _stdin, options) => said(options, status))
    try {
      const runtime = new MicrosandboxMachine('box', { sandbox: 'box' })
      const answer = await answerOf((output, errors) =>
        machineRuntime(runtime).execute(
          [],
          [],
          {
            flags: { c: 'touch /must-not-exist' },
            cwd: PathSpec.fromStrPath('/'),
            env: {},
            stdin: null,
          },
          { kind: 'line', output, errors },
        ),
      )
      const told = DEC.decode(answer.stderr)
      expect(answer.exitCode).toBe(126)
      expect(told).toContain('could not reach microsandbox:box, so it did not run')
      expect(told).toContain(message)
      // The cgroup probe asks first, and is refused as the run is.
      expect(invoke.mock.calls.map((call) => call[2])).toEqual([
        ['status', 'box', '--format', 'json'],
        ['status', 'box', '--format', 'json'],
      ])
    } finally {
      invoke.mockRestore()
    }
  })

  // The doctor asks the guest's state, which asking never changes: a paused
  // guest is left paused, one not running says how to start it, and a
  // running one gets the doctor's line.
  it.each([
    ['Paused', 'not_checked', 0],
    ['Stopped', 'failed', 0],
    ['Running', 'ok', 1],
  ] as const)('reads a %s guest for the doctor and resumes none', async (state, found, execs) => {
    const invoke = vi
      .spyOn(program, 'runProgram')
      .mockImplementation((_exe, _hint, args, _stdin, options) =>
        said(options, args[0] === 'status' ? JSON.stringify({ status: state }) : 'D cgroup ro\n'),
      )
    try {
      const findings = await new MicrosandboxMachine('box', { sandbox: 'box' }).doctor()
      expect([findings[0]?.check, findings[0]?.state]).toEqual(['reachable', found])
      const verbs = invoke.mock.calls.map((call) => call[2][0])
      expect(verbs).not.toContain('resume')
      expect(verbs.filter((verb) => verb === 'exec')).toHaveLength(execs)
    } finally {
      invoke.mockRestore()
    }
  })

  it.each(['Running', 'Paused', 'Stopped'])(
    'checks a %s guest without resuming it',
    async (state) => {
      const invoke = vi
        .spyOn(program, 'runProgram')
        .mockImplementation((_exe, _hint, args, _stdin, options) =>
          said(options, args[0] === 'status' ? JSON.stringify({ status: state }) : CHECK_MARK),
        )
      const machine = new MicrosandboxMachine('box', { sandbox: 'box' })
      const ws = new Workspace({ '/': new RAMVFS() }, { machines: { box: machine } })
      try {
        expect((await ws.machines(machine.machine))[0]?.state).toBe(
          state === 'Running' ? 'managed' : 'unreachable',
        )
        expect(invoke.mock.calls.map((call) => call[2][0])).toEqual(
          state === 'Running' ? ['status', 'exec'] : ['status'],
        )
      } finally {
        await ws.close()
        invoke.mockRestore()
      }
    },
  )

  // A guest paused after the doctor read it running stays paused: the
  // doctor's line refuses to resume it, and a run after still does.
  it('leaves a guest paused meanwhile paused for the doctor', async () => {
    const states = ['Running']
    const invoke = vi
      .spyOn(program, 'runProgram')
      .mockImplementation((_exe, _hint, args, _stdin, options) =>
        said(
          options,
          args[0] === 'status' ? JSON.stringify({ status: states.shift() ?? 'Paused' }) : '',
        ),
      )
    try {
      const machine = new MicrosandboxMachine('box', { sandbox: 'box' })
      const findings = await machine.doctor()
      expect([findings[0]?.check, findings[0]?.state]).toEqual(['reachable', 'failed'])
      expect(findings[0]?.detail).toContain('sandbox box is paused; reaching it would resume it')
      expect(invoke.mock.calls.map((call) => call[2][0])).toEqual(['status', 'status'])
      await machine.connect()
      expect(invoke.mock.calls.map((call) => call[2][0])).toEqual([
        'status',
        'status',
        'status',
        'resume',
      ])
    } finally {
      invoke.mockRestore()
    }
  })

  it('preserves the status error', async () => {
    const invoke = vi
      .spyOn(program, 'runProgram')
      .mockImplementation((_exe, _hint, _args, _stdin, options) =>
        said(options, '', 'sandbox not found', 1),
      )
    try {
      await expect(
        new MicrosandboxMachine('box', { sandbox: 'missing' }).connect(),
      ).rejects.toThrow('sandbox not found')
    } finally {
      invoke.mockRestore()
    }
  })

  it.each(['', '  '])('refuses a blank sandbox name %j', (sandbox) => {
    expect(() => new MicrosandboxMachine('box', { sandbox })).toThrow(
      'microsandbox config needs a nonblank sandbox',
    )
  })

  it('requires a sandbox name and rejects unknown config', () => {
    expect(() => new MicrosandboxMachine('box', {} as never)).toThrow('sandbox')
    expect(() => new MicrosandboxMachine('box', { sandbox: 'box', typo: true } as never)).toThrow(
      'typo',
    )
  })

  it.each<[string, ByteSource | null, string[]]>([
    ['bytes', ENC.encode('input'), []],
    ['empty bytes', new Uint8Array(), []],
    ['a pipe', piped(), []],
    ['no stdin', null, ['--stream', '--no-stdin']],
  ])('maps process requests with %s to the msb contract', async (_label, input, stream) => {
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('r-u-n-i-d')
    const invoke = vi
      .spyOn(program, 'runProgram')
      .mockImplementation((_exe, _hint, args, _stdin, options) =>
        args[0] === 'status'
          ? said(options, '{"status":"Running"}')
          : said(options, 'output', 'diagnostic', 7),
      )
    try {
      const runtime = new MicrosandboxMachine('box', { sandbox: 'box' })
      const words = ['python3', 'a b', '$(literal)', '', '--flag'] as const
      const result = await answerOf((output, errors) =>
        machineRuntime(runtime).execute(
          [],
          words,
          { flags: {}, cwd: PathSpec.fromStrPath('/work'), stdin: input },
          { kind: 'process', output, errors },
        ),
      )
      expect(
        invoke.mock.calls
          .filter(
            ([, , args]) => args[0] === 'exec' && args[1] === 'box' && args.at(-1) !== CGROUP_LINE,
          )
          .map(([executable, _hint, args, stdin]) => [executable, args, stdin]),
      ).toEqual([
        [
          'msb',
          [
            'exec',
            'box',
            '--quiet',
            ...stream,
            '-w',
            '/',
            '--',
            '/bin/sh',
            '-c',
            EXEC_PRELUDE,
            'sh',
            '/work',
            ...ownSession(
              runArgv('runid', 'runid', words, [
                `bash: ${words[0]}: `,
                'command not found',
                'bash: ',
              ]),
            ),
          ],
          input,
        ],
      ])
      // The msb client is the connection, so its death on a signal is one lost.
      expect(new Set(invoke.mock.calls.map((call) => call[4].connection))).toEqual(new Set([true]))
      expect(DEC.decode(result.stdout)).toBe('output')
      expect(DEC.decode(result.stderr)).toBe('diagnostic')
      expect(result.exitCode).toBe(7)
    } finally {
      invoke.mockRestore()
    }
  })

  it.each<[string, Uint8Array | null]>([
    ['input', ENC.encode('input')],
    ['no input', null],
  ])("sends a run's variables with %s on its input, never its arguments", async (_label, given) => {
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('r-u-n-i-d')
    const invoke = vi
      .spyOn(program, 'runProgram')
      .mockImplementation((_exe, _hint, args, _stdin, options) =>
        said(options, args[0] === 'status' ? '{"status":"Running"}' : ''),
      )
    try {
      const runtime = new MicrosandboxMachine('box', { sandbox: 'box', env: { MARK: 'c' } })
      const words = ['python3', '-V'] as const
      await answerOf((output, errors) =>
        machineRuntime(runtime).execute(
          [],
          words,
          { flags: {}, cwd: PathSpec.fromStrPath('/work'), env: { MARK: 'secret' }, stdin: given },
          { kind: 'process', output, errors },
        ),
      )
      const runs = invoke.mock.calls.filter(
        ([, , args]) => args[0] === 'exec' && args.at(-1) !== CGROUP_LINE,
      )
      expect(runs).toHaveLength(1)
      const [, , args, stdin] = runs[0] ?? []
      let command = [
        '/bin/sh',
        '-c',
        EXEC_PRELUDE,
        'sh',
        '/work',
        ...ownSession(
          runArgv('runid', 'runid', words, [`bash: ${words[0]}: `, 'command not found', 'bash: ']),
        ),
      ]
      if (given === null) command = ['/bin/sh', '-c', EMPTY_INPUT, 'sh', ...command]
      expect(args).toEqual([
        'exec',
        'box',
        '--quiet',
        ...(given === null ? ['--stream'] : []),
        '-w',
        '/',
        '--',
        '/bin/sh',
        '-c',
        ENV_PRELUDE,
        'sh',
        ...command,
      ])
      expect(args?.some((arg) => arg.includes('secret'))).toBe(false)
      const chunks = (stdin as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
      expect((await chunks.next()).value).toEqual(envInput({ MARK: 'secret' }))
      const rest = chunks.next()
      if (given !== null) {
        expect((await rest).value).toEqual(given)
        return
      }
      // With no input of its own, msb's input stays open until the run ends.
      const first = await Promise.race([
        rest.then(() => 'ended'),
        Promise.resolve().then(() => 'pending'),
      ])
      expect(first).toBe('pending')
    } finally {
      invoke.mockRestore()
    }
  })

  it.each(['initial', 'revalidation'] as const)('cancels the actual %s probe', async (phase) => {
    let probeSignal: AbortSignal | undefined
    let started: () => void = () => undefined
    const probing = new Promise<void>((resolve) => {
      started = resolve
    })
    // The cgroup probe a first program waits on keeps a deadline of its own,
    // so it is answered here: the probe the run's cancel reaches is its own.
    let probed = phase !== 'initial'
    const invoke = vi
      .spyOn(program, 'runProgram')
      .mockImplementation((_exe, _hint, args, _stdin, options) => {
        if (!probed) {
          if (args[0] === 'exec' && args.at(-1) === CGROUP_LINE) probed = true
          return said(options, args[0] === 'status' ? '{"status":"Running"}' : '')
        }
        probeSignal = options.signal
        started()
        return new Promise((_resolve, reject) => {
          probeSignal?.addEventListener(
            'abort',
            () => {
              reject(new DOMException('probe aborted', 'AbortError'))
            },
            { once: true },
          )
        })
      })
    const controller = new AbortController()
    try {
      const runtime = new MicrosandboxMachine('box', { sandbox: 'box' })
      const pending =
        phase === 'initial'
          ? answerOf((output, errors) =>
              machineRuntime(runtime).execute(
                [],
                ['true'],
                {
                  flags: {},
                  cwd: PathSpec.fromStrPath('/'),
                  env: {},
                  stdin: null,
                  signal: controller.signal,
                },
                { kind: 'process', output, errors },
              ),
            )
          : runtime.execLine('true', null, {}, '/', controller.signal)
      const refused = expect(pending).rejects.toThrow()
      await probing
      controller.abort()
      expect(probeSignal?.aborted).toBe(true)
      await refused
    } finally {
      controller.abort()
      invoke.mockRestore()
    }
  })
})

const SANDBOX = process.env.MIRAGE_INTEG_MICROSANDBOX_SANDBOX ?? ''
const STOPPED_SANDBOX = process.env.MIRAGE_INTEG_MICROSANDBOX_STOPPED_SANDBOX ?? ''
const MOUNT_SANDBOX = process.env.MIRAGE_INTEG_MICROSANDBOX_MOUNT_SANDBOX ?? ''

it('rejects an unknown mount type', () => {
  expect(
    () => new MicrosandboxMachine('box', { sandbox: 'box', mountType: 'unknown' as never }),
  ).toThrow('mountType must be one of')
})

describe.skipIf(!MOUNT_SANDBOX)('real guest workspace mounts', () => {
  it.each(['ssh', 'both'] as const)(
    'serves the host session with %s and unmounts',
    async (mountType) => {
      const prefix = `/mirage-typescript-${mountType}`
      const runtime = captured(
        new MicrosandboxMachine('box', { sandbox: MOUNT_SANDBOX, mountType }),
        ['python3'],
      )
      const ws = new Workspace(
        { [prefix]: new RAMVFS() },
        {
          mode: MountMode.EXEC,
          profiles: { agent: { paths: { hide: [`${prefix}/secret.txt`] } } },
          ...on(runtime),
        },
      )
      try {
        expect((await ws.shell(`echo host > ${prefix}/hello.txt`)).exitCode).toBe(0)
        expect((await ws.shell(`echo hidden > ${prefix}/secret.txt`)).exitCode).toBe(0)
        const agent = await ws.session('agent', { profile: 'agent' })
        const result = await agent.shell(
          `python3 -c 'from pathlib import Path; ` +
            `assert Path("${prefix}/hello.txt").read_text() == "host\\n"; ` +
            `assert not Path("${prefix}/secret.txt").exists(); ` +
            `Path("${prefix}/new.txt").write_text("guest\\n"); print("host workspace served")'`,
        )
        expect(DEC.decode(result.stderr), 'guest stderr').toBe('')
        expect(result.exitCode).toBe(0)
        expect(DEC.decode(result.stdout)).toBe('host workspace served\n')
        expect(DEC.decode((await ws.shell(`cat ${prefix}/new.txt`)).stdout)).toBe('guest\n')
        const other = await ws.session('other')
        const refused = await other.shell("python3 -c 'print(1)'")
        expect(refused.exitCode).toBe(1)
        expect(DEC.decode(refused.stderr)).toContain("session agent's view")
      } finally {
        await ws.close()
      }
      const check = await new MicrosandboxMachine('box', { sandbox: MOUNT_SANDBOX }).execLine(
        `mountpoint -q ${prefix}`,
        null,
        {},
        '/',
      )
      expect(check.exitCode).not.toBe(0)
    },
    60_000,
  )
})

it.skipIf(!STOPPED_SANDBOX)('does not start a real stopped guest', async () => {
  const runtime = new MicrosandboxMachine('box', { sandbox: STOPPED_SANDBOX })
  await expect(
    answerOf((output, errors) =>
      machineRuntime(runtime).execute(
        [],
        [],
        { flags: { c: 'echo must-not-run' }, cwd: PathSpec.fromStrPath('/'), env: {}, stdin: null },
        { kind: 'line', output, errors },
      ),
    ),
  ).rejects.toThrow('state: Stopped')
  await expect(
    new MicrosandboxMachine('box', { sandbox: STOPPED_SANDBOX }).connect(),
  ).rejects.toThrow('state: Stopped')
})

describe.skipIf(!SANDBOX)('MicrosandboxMachine real guest', () => {
  it('preserves process and shell I/O and reads/writes guest Mirage FUSE', async () => {
    const runtime = new MicrosandboxMachine('box', { sandbox: SANDBOX, env: { MARK: 'config' } })
    expect(runtime).toBeInstanceOf(MicrosandboxMachine)
    const cwd = PathSpec.fromStrPath('/data')
    const payload = new Uint8Array([105, 110, 112, 117, 116, 0, 255, 13, 10])
    const words = ['a b', '$(echo literal)', '', '--flag']
    const result = await answerOf((output, errors) =>
      machineRuntime(runtime).execute(
        [],
        [
          'python3',
          '-c',
          'import json,os,sys; sys.stdout.buffer.write(sys.stdin.buffer.read()); ' +
            "sys.stderr.write(json.dumps([os.getcwd(),os.environ['MARK'],sys.argv[1:]])); sys.exit(7)",
          ...words,
        ],
        { flags: {}, cwd: cwd, env: { MARK: 'request' }, stdin: payload },
        { kind: 'process', output, errors },
      ),
    )
    expect(new Uint8Array(result.stdout)).toEqual(payload)
    expect(JSON.parse(DEC.decode(result.stderr))).toEqual(['/data', 'request', words])
    expect(result.exitCode).toBe(7)
    const shell = await answerOf((output, errors) =>
      machineRuntime(runtime).execute(
        [],
        [],
        { flags: { c: 'printf "%s" "$MARK"; pwd' }, cwd: cwd, env: {}, stdin: null },
        { kind: 'line', output, errors },
      ),
    )
    expect(DEC.decode(shell.stdout)).toBe('config/data\n')
    expect(DEC.decode(shell.stderr)).toBe('')
    expect(shell.exitCode).toBe(0)
    const files = await answerOf((output, errors) =>
      machineRuntime(runtime).execute(
        [],
        [
          'python3',
          '-c',
          'from pathlib import Path; ' +
            "assert any(' /data fuse ' in line for line in Path('/proc/mounts').read_text().splitlines()); " +
            "assert Path('hello.txt').read_text() == 'hello from Mirage FUSE\\n'; " +
            "Path('typescript.txt').write_text('typescript adapter\\n'); " +
            "assert Path('typescript.txt').read_text() == 'typescript adapter\\n'; " +
            "print('Mirage FUSE read/write passed')",
        ],
        { flags: {}, cwd: cwd, env: {}, stdin: null },
        { kind: 'process', output, errors },
      ),
    )
    expect(DEC.decode(files.stdout)).toBe('Mirage FUSE read/write passed\n')
    expect(DEC.decode(files.stderr)).toBe('')
    expect(files.exitCode).toBe(0)
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        ...on(
          captured(new MicrosandboxMachine('box', { sandbox: SANDBOX }), ['python3', '@external']),
        ),
      },
    )
    try {
      const routed = await ws.shell(
        `python3 -c 'from pathlib import Path; print(Path("/data/typescript.txt").read_text(), end="")'`,
      )
      expect(DEC.decode(routed.stdout)).toBe('typescript adapter\n')
      expect(DEC.decode(routed.stderr)).toBe('')
      expect(routed.exitCode).toBe(0)
    } finally {
      await ws.close()
    }
    await runtime.close()
    await new MicrosandboxMachine('box', { sandbox: SANDBOX }).connect()
  }, 60_000)
})
