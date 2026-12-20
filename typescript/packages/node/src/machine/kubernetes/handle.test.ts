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

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { materialize, type ByteSource } from '@struktoai/mirage-core/io/types'
import { ENV_PRELUDE, envInput, pipeLine, wrapLine } from '@struktoai/mirage-core/machine/constants'
import { ConnectionLostError } from '@struktoai/mirage-core/machine/errors'
import { buildMachine } from '@struktoai/mirage-core/machine/registry'
import type { OutputFn, RunAnswer, RunResult } from '@struktoai/mirage-core/runtime/types'
import { singleQuote } from '@struktoai/mirage-core/utils/quote'
import { describe, expect, it } from 'vitest'
import type { KubernetesConfig } from './config.ts'
import { ExitLineFilter, exitReportStart, KubernetesMachine } from './handle.ts'

const DEC = new TextDecoder()
const ENC = new TextEncoder()
const PREFIX = 'command terminated with exit code '
const REPORT = `${PREFIX}3\n`

class FakeKubernetesMachine extends KubernetesMachine {
  phase = 'Running'
  stderr = ''
  code = 0
  readonly calls: [string[], Uint8Array | null][] = []

  /** One line run as the base class runs it, into the given sinks. */
  line(line: string, output: OutputFn, errors: OutputFn): Promise<RunResult> {
    return this.execArgv(['/bin/sh', '-c', line], null, {}, '/', output, errors)
  }

  protected override async execProgram(
    args: string[],
    source: ByteSource | null,
    output: OutputFn,
    errors: OutputFn,
  ): Promise<RunResult> {
    const stdin = source === null ? null : await materialize(source)
    this.calls.push([args.slice(), stdin])
    if (args[0] === 'get') {
      await output(ENC.encode(JSON.stringify({ status: { phase: this.phase } })))
      return { exitCode: 0 }
    }
    if (this.stderr !== '') await errors(ENC.encode(this.stderr))
    await output(ENC.encode('out'))
    return { exitCode: this.code }
  }
}

class CutOffMachine extends KubernetesMachine {
  streamed(errors: OutputFn, signal?: AbortSignal): Promise<RunResult> {
    return this.execArgv(['x'], null, {}, '/', () => Promise.resolve(), errors, signal)
  }

  protected override async execProgram(
    _args: string[],
    _source: ByteSource | null,
    _output: OutputFn,
    errors: OutputFn,
  ): Promise<RunResult> {
    await errors(ENC.encode('command'))
    throw new Error('aborted')
  }
}

function makeMachine(
  config: KubernetesConfig | Record<string, unknown> = { pod: 'p' },
  fake: Partial<Pick<FakeKubernetesMachine, 'phase' | 'stderr' | 'code'>> = {},
): FakeKubernetesMachine {
  return Object.assign(new FakeKubernetesMachine('box', config as KubernetesConfig), fake)
}

function collector(): [Uint8Array[], OutputFn] {
  const chunks: Uint8Array[] = []
  return [
    chunks,
    (chunk) => {
      chunks.push(chunk)
      return Promise.resolve()
    },
  ]
}

function text(chunks: readonly Uint8Array[]): string {
  return chunks.map((chunk) => DEC.decode(chunk)).join('')
}

describe('KubernetesMachine', () => {
  it('connect checks the pod is running', async () => {
    const machine = makeMachine({ pod: 'p', namespace: 'agents', context: 'prod' })
    await machine.connect()
    expect(machine.calls[0]?.[0]).toEqual([
      'get',
      'pod',
      '--context',
      'prod',
      '--namespace',
      'agents',
      'p',
      '--output',
      'json',
    ])
  })

  it('connect fails loud on a pod not running', async () => {
    await expect(makeMachine({ pod: 'p' }, { phase: 'Pending' }).connect()).rejects.toThrow(
      'pod p is not running',
    )
  })

  it('pod is required', () => {
    expect(() => makeMachine({})).toThrow('pod')
  })

  it("registers under the config name 'kubernetes'", () => {
    const machine = buildMachine('box', { provider: 'kubernetes', pod: 'p' })
    expect(machine).toBeInstanceOf(KubernetesMachine)
    expect(String(machine.machine)).toBe('kubernetes:box')
  })

  it('carries cwd on the command and env on its input', async () => {
    const machine = makeMachine({
      pod: 'p',
      namespace: 'agents',
      container: 'main',
      context: 'prod',
    })
    const result = await machine.execLine('wc -l', ENC.encode('a\n'), { E: '1' }, '/work')
    expect(DEC.decode(result.stdout)).toBe('out')
    expect(DEC.decode(result.stderr)).toBe('')
    expect(result.exitCode).toBe(0)
    const [args, stdin] = machine.calls[machine.calls.length - 1] ?? [[], null]
    expect(args).toEqual([
      'exec',
      '--stdin',
      '--quiet',
      '--context',
      'prod',
      '--namespace',
      'agents',
      '--container',
      'main',
      'p',
      '--',
      '/bin/sh',
      '-c',
      ENV_PRELUDE,
      'sh',
      '/bin/sh',
      '-c',
      wrapLine(['/bin/sh', '-c', 'wc -l'], {}, '/work'),
    ])
    expect(DEC.decode(stdin ?? new Uint8Array())).toBe(
      DEC.decode(envInput({ E: '1', PWD: '/work' })) + 'a\n',
    )
  })

  it("reads an empty pipe of the pod's for a run with no input", async () => {
    const machine = makeMachine({ pod: 'p' })
    await machine.execLine('wc -c', new Uint8Array(), {}, '/')
    const [args, stdin] = machine.calls[machine.calls.length - 1] ?? [[], null]
    expect(args).toEqual([
      'exec',
      '--stdin',
      '--quiet',
      'p',
      '--',
      '/bin/sh',
      '-c',
      ENV_PRELUDE,
      'sh',
      '/bin/sh',
      '-c',
      `: | {\n${wrapLine(['/bin/sh', '-c', 'wc -c'], {}, '/')}\n}`,
    ])
    expect(stdin).toEqual(envInput({ PWD: '/' }))
    const drop = (): Promise<void> => Promise.resolve()
    await machine.line('wc -c', drop, drop)
    const [plain, none] = machine.calls[machine.calls.length - 1] ?? [[], null]
    expect([plain.slice(0, 2), none]).toEqual([['exec', '--quiet'], null])
  })

  it('a failed kubectl keeps what was held', async () => {
    const [chunks, collect] = collector()
    await expect(new CutOffMachine('box', { pod: 'p' }).streamed(collect)).rejects.toThrow(
      'aborted',
    )
    expect(text(chunks)).toBe('command')
  })

  it('a cancel does not wait on the receiver', async () => {
    const [chunks, collect] = collector()
    const stop = new AbortController()
    stop.abort()
    await expect(
      new CutOffMachine('box', { pod: 'p' }).streamed(collect, stop.signal),
    ).rejects.toThrow('aborted')
    expect(chunks).toEqual([])
  })

  it('a failing program says only what it said', async () => {
    const machine = makeMachine({ pod: 'p' }, { stderr: `boom\n${REPORT}`, code: 3 })
    const result = await machine.execLine('false', null, {}, '/')
    expect(DEC.decode(result.stderr)).toBe('boom\n')
    expect(result.exitCode).toBe(3)
  })

  it('a failure with no final newline keeps what it wrote', async () => {
    const machine = makeMachine({ pod: 'p' }, { stderr: `boom${REPORT}`, code: 3 })
    const result = await machine.execLine('false', null, {}, '/')
    expect(DEC.decode(result.stderr)).toBe('boom')
    expect(result.exitCode).toBe(3)
  })

  it('a silent failing program has no stderr', async () => {
    const machine = makeMachine({ pod: 'p' }, { stderr: REPORT, code: 3 })
    const result = await machine.execLine('false', null, {}, '/')
    expect(DEC.decode(result.stderr)).toBe('')
    expect(result.exitCode).toBe(3)
  })

  it('a program that prints the report keeps it', async () => {
    const machine = makeMachine({ pod: 'p' }, { stderr: REPORT })
    const result = await machine.execLine('true', null, {}, '/')
    expect(DEC.decode(result.stderr)).toBe(REPORT)
    expect(result.exitCode).toBe(0)
  })

  // What the run wrote before kubectl failed reached its sinks already.
  it('kubectl failing by itself is a lost connection', async () => {
    const said = 'error: lost connection to pod\n'
    const machine = makeMachine({ pod: 'p' }, { stderr: said, code: 1 })
    const [out, output] = collector()
    const [err, errors] = collector()
    const caught = await machine.line('sleep 9', output, errors).catch((error: unknown) => error)
    expect(caught).toBeInstanceOf(ConnectionLostError)
    expect([text(out), text(err)]).toEqual(['out', said])
  })

  it("a report for another status is kubectl's own failure", async () => {
    const machine = makeMachine({ pod: 'p' }, { stderr: REPORT, code: 1 })
    await expect(machine.execLine('x', null, {}, '/')).rejects.toBeInstanceOf(ConnectionLostError)
  })
})

describe('exitReportStart', () => {
  it.each<[string, number]>([
    ['', 0],
    ['boom\n', 5],
    ['c', 0],
    ['abc', 2],
    ['boomcommand', 4],
    [`boom${REPORT}`, 4],
    [`${REPORT}${REPORT}`, REPORT.length],
    [PREFIX, 0],
    [`${PREFIX}255`, 0],
    [`${PREFIX}255\n`, 0],
    [`${PREFIX}1234`, PREFIX.length + 4],
    [`${PREFIX}\n`, PREFIX.length + 1],
    [`${PREFIX}1x`, PREFIX.length + 2],
  ])('%j holds from %i', (stderr, start) => {
    expect(exitReportStart(Buffer.from(stderr))).toBe(start)
  })
})

describe('ExitLineFilter', () => {
  it('passes other stderr as it arrives', async () => {
    const [chunks, collect] = collector()
    const said = new ExitLineFilter(collect)
    await said.write(ENC.encode('prompt> '))
    expect(text(chunks)).toBe('prompt> ')
    await said.write(ENC.encode('a\nb\n'))
    expect(text(chunks)).toBe('prompt> a\nb\n')
  })

  it('removes a report split across reads', async () => {
    const [chunks, collect] = collector()
    const said = new ExitLineFilter(collect)
    await said.write(ENC.encode('boom\ncommand term'))
    await said.write(ENC.encode('inated with exit code'))
    await said.write(ENC.encode(' 3\n'))
    expect(await said.finish(3)).toBe(true)
    expect(text(chunks)).toBe('boom\n')
  })

  it('releases a line that only began like the report', async () => {
    const [chunks, collect] = collector()
    const said = new ExitLineFilter(collect)
    await said.write(ENC.encode('command'))
    expect(chunks).toEqual([])
    await said.write(ENC.encode('s failed\n'))
    expect(text(chunks)).toBe('commands failed\n')
    expect(await said.finish(0)).toBe(true)
  })

  it('does not hold a report of endless digits', async () => {
    const [chunks, collect] = collector()
    const said = new ExitLineFilter(collect)
    await said.write(ENC.encode(PREFIX))
    await said.write(ENC.encode('1'.repeat(100_000)))
    expect(text(chunks)).toBe(`${PREFIX}${'1'.repeat(100_000)}`)
    expect(await said.finish(0)).toBe(true)
  })

  it('releases a held line when kubectl exits zero', async () => {
    const [chunks, collect] = collector()
    const said = new ExitLineFilter(collect)
    await said.write(ENC.encode('command'))
    expect(await said.finish(0)).toBe(true)
    expect(text(chunks)).toBe('command')
  })
})

describe.skipIf(process.platform === 'win32')('KubernetesMachine pipe', () => {
  it('holds kubectl exec open byte for byte, with a stdin of its own', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fake-kubectl-'))
    const fake = join(dir, 'kubectl')
    await writeFile(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > "$0.args"\nexec cat\n`, { mode: 0o755 })
    const path = process.env.PATH
    process.env.PATH = `${dir}:${path ?? ''}`
    try {
      const pipe = await new KubernetesMachine('box', { pod: 'p' }).openPipe('exec sshfs x y')
      const payload = Uint8Array.from({ length: 256 }, (_, i) => i)
      pipe.writer.write(payload)
      pipe.writer.end()
      const got: number[] = []
      for await (const chunk of pipe.reader) got.push(...chunk)
      expect(got).toEqual([...payload])
      await pipe.stop()
      expect((await readFile(`${fake}.args`, 'utf8')).split('\n')).toEqual([
        'exec',
        '--stdin',
        '--quiet',
        'p',
        '--',
        '/bin/sh',
        '-c',
        'cat 2>/dev/null | { (exec sshfs x y); kill "$$"; }',
        '',
      ])
    } finally {
      process.env.PATH = path
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('runs its command in its cwd with its env', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fake-kubectl-'))
    const fake = join(dir, 'kubectl')
    await writeFile(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > "$0.args"\nexec cat\n`, { mode: 0o755 })
    const path = process.env.PATH
    process.env.PATH = `${dir}:${path ?? ''}`
    try {
      const machine = new KubernetesMachine('box', { pod: 'p' })
      const pipe = await machine.openPipe('exec server', { TOKEN: 't' }, '/srv')
      pipe.writer.end()
      const read: Uint8Array[] = []
      for await (const chunk of pipe.reader) read.push(chunk)
      await pipe.stop()
      expect(Buffer.concat(read)).toEqual(Buffer.from(envInput({ TOKEN: 't' })))
      const started = [
        '/bin/sh',
        '-c',
        ENV_PRELUDE,
        'sh',
        '/bin/sh',
        '-c',
        pipeLine('exec server', {}, '/srv'),
      ]
        .map(singleQuote)
        .join(' ')
      const tail = `/bin/sh\n-c\ncat 2>/dev/null | { (exec ${started}); kill "$$"; }\n`
      const args = await readFile(`${fake}.args`, 'utf8')
      expect(args.slice(-tail.length)).toBe(tail)
    } finally {
      process.env.PATH = path
      await rm(dir, { recursive: true, force: true })
    }
  })
})

const KEYED: KubernetesConfig = {
  pod: 'p',
  namespace: 'ns1',
  server: 'https://k8s.example:6443',
  token: 'the-token',
  certificateAuthorityData: 'Q0EtREFUQQ==',
}
const ECHO_KUBECTL = `#!/bin/sh
for arg in "$@"; do
  case "$arg" in --kubeconfig=*) cat "\${arg#--kubeconfig=}" ;; esac
done
printf '\\nARGS %s\\n' "$*"
`

class AskingKubernetesMachine extends KubernetesMachine {
  ask(args: string[]): Promise<RunAnswer> {
    return this.programAnswer(args)
  }
}

describe('KubernetesMachine server login', () => {
  it('refuses a pod kubectl would read as an option', () => {
    expect(() => new KubernetesMachine('box', { pod: '--kubeconfig=/elsewhere' })).toThrow(
      "start with '-'",
    )
  })

  it.each([
    [{ server: 'https://k' }, 'server and token'],
    [{ token: 't' }, 'server and token'],
    [{ server: 'https://k', token: '' }, 'server and token'],
    [{ server: 'http://k', token: 't' }, 'https'],
    [{ server: 'https://k', token: 't', context: 'c' }, 'context'],
  ])('checks %o whole', (extra, refusal) => {
    expect(() => new KubernetesMachine('box', { pod: 'p', ...extra })).toThrow(refusal)
  })
})

describe.skipIf(process.platform === 'win32')('KubernetesMachine server login pipe', () => {
  async function withEchoKubectl(body: () => Promise<void>): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), 'echo-kubectl-'))
    await writeFile(join(dir, 'kubectl'), ECHO_KUBECTL, { mode: 0o755 })
    const path = process.env.PATH
    process.env.PATH = `${dir}:${path ?? ''}`
    try {
      await body()
    } finally {
      process.env.PATH = path
      await rm(dir, { recursive: true, force: true })
    }
  }

  it('reaches kubectl through a pipe, never its arguments', async () => {
    await withEchoKubectl(async () => {
      const said = DEC.decode(
        (await new AskingKubernetesMachine('box', KEYED).ask(['get', 'pod', 'p'])).stdout,
      )
      const [config = '', args = ''] = said.split('\nARGS ')
      const login = JSON.parse(config) as {
        users: { user: { token: string } }[]
        clusters: { cluster: Record<string, string> }[]
      }
      expect(login.users[0]?.user.token).toBe('the-token')
      expect(login.clusters[0]?.cluster).toEqual({
        server: 'https://k8s.example:6443',
        'certificate-authority-data': 'Q0EtREFUQQ==',
      })
      expect(args.startsWith('--kubeconfig=/dev/fd/')).toBe(true)
      expect(args).not.toContain('the-token')
    })
  })

  it("reaches the pipe's kubectl", async () => {
    await withEchoKubectl(async () => {
      const pipe = await new KubernetesMachine('box', KEYED).openPipe('true')
      let said = ''
      try {
        const reader = pipe.reader.getReader()
        while (!said.includes('ARGS')) {
          const { value, done } = await reader.read()
          if (done) break
          said += DEC.decode(value)
        }
        reader.releaseLock()
      } finally {
        await pipe.stop()
      }
      expect(said.split('\nARGS ')[0]).toContain('"token":"the-token"')
    })
  })
})
