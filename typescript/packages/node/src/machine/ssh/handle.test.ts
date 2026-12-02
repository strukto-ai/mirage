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

import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import type * as Os from 'node:os'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import { debuglog } from 'node:util'
import ssh2 from 'ssh2'
import { buildMachine } from '@struktoai/mirage-core/machine/registry'
import { wrapLine } from '@struktoai/mirage-core/machine/constants'
import { ConnectionLostError } from '@struktoai/mirage-core/machine/errors'
import { materialize, type ByteSource } from '@struktoai/mirage-core/io/types'
import type { OutputFn, RunResult } from '@struktoai/mirage-core/runtime/types'
import { MountMode, PathSpec } from '@struktoai/mirage-core/types'
import type { SessionProfile } from '@struktoai/mirage-core/policy/profile'
import { SSHVFS } from '../../vfs/ssh/ssh.ts'
import { Workspace } from '../../workspace.ts'
import { describe, expect, it, vi } from 'vitest'
import { SSHMachine } from './handle.ts'
import { ProcessTable } from '@struktoai/mirage-core/execution/process/table'
import { runAsProcess } from '@struktoai/mirage-core/context/session_context'
import type { SshSdk } from './sdk.ts'
import { machineRuntime, on } from '../../../tests/fixtures/machine.ts'

/**
 * A fresh ed25519 key pair ssh2 can read back. Its generator strips every
 * leading zero byte from the public key, so one pair in 256 comes out a byte
 * short and ssh2 refuses it as malformed; such a pair is minted again, as the
 * server's `mintKeyPair` does.
 */
function edKeyPair(): ReturnType<typeof ssh2.utils.generateKeyPairSync> {
  for (;;) {
    const pair = ssh2.utils.generateKeyPairSync('ed25519')
    if (!(ssh2.utils.parseKey(pair.private) instanceof Error)) return pair
  }
}

vi.mock('node:os', async (original) => ({
  ...(await original<typeof Os>()),
  homedir: () => '/private/tmp/mirage-ssh-test-no-default-keys',
}))

const DEC = new TextDecoder()
const ENC = new TextEncoder()
const ignore: OutputFn = () => Promise.resolve()

class FakeSSHMachine extends SSHMachine {
  readonly calls: [string, Uint8Array | null][] = []

  override connect(): Promise<void> {
    return Promise.resolve()
  }

  protected override async ssh(
    command: string,
    stdin: ByteSource | null,
    output: OutputFn,
    errors: OutputFn,
  ): Promise<RunResult> {
    this.calls.push([command, stdin === null ? null : await materialize(stdin)])
    await output(ENC.encode(`out:${command}`))
    await errors(ENC.encode('warn'))
    return { exitCode: 0 }
  }
}

const made: FakeClient[] = []

class FakeClient {
  opts: Record<string, unknown> | null = null
  ended = false
  noDelay = false
  private readonly handlers = new Map<string, (...args: unknown[]) => void>()

  constructor() {
    made.push(this)
  }

  on(event: string, fn: (...args: unknown[]) => void): this {
    this.handlers.set(event, fn)
    return this
  }

  setNoDelay(on: boolean): this {
    this.noDelay = on
    return this
  }

  connect(opts: Record<string, unknown>): void {
    this.opts = opts
    queueMicrotask(() => {
      this.handlers.get('ready')?.()
    })
  }

  end(): void {
    this.ended = true
    this.handlers.get('close')?.()
  }
}

class SdkFakeRuntime extends SSHMachine {
  protected override ssh(): Promise<RunResult> {
    return Promise.resolve({ exitCode: 0 })
  }
  protected override loadSdk(): Promise<SshSdk> {
    return Promise.resolve({ Client: FakeClient } as unknown as SshSdk)
  }
}

async function withAgentSock<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const prior = process.env.SSH_AUTH_SOCK
  if (value === undefined) delete process.env.SSH_AUTH_SOCK
  else process.env.SSH_AUTH_SOCK = value
  try {
    return await fn()
  } finally {
    if (prior === undefined) delete process.env.SSH_AUTH_SOCK
    else process.env.SSH_AUTH_SOCK = prior
  }
}

describe('SSHMachine', () => {
  it('host is required', () => {
    expect(() => new SSHMachine('box', {} as never)).toThrow('host')
  })

  it('dresses the line with cwd and env and threads stdin', async () => {
    const runtime = new FakeSSHMachine('box', { host: 'box' })
    const result = await runtime.execLine('wc -l', ENC.encode('a\nb\n'), { E: '1' }, '/w')
    expect(result.exitCode).toBe(0)
    expect(DEC.decode(result.stdout)).toBe(
      `out:${wrapLine(['/bin/sh', '-c', 'wc -l'], { E: '1', PWD: '/w' }, '/w')}`,
    )
    expect(DEC.decode(result.stderr)).toBe('warn')
    const [, stdin] = runtime.calls[0] ?? ['', null]
    expect(DEC.decode(stdin ?? new Uint8Array())).toBe('a\nb\n')
  })

  it('connect maps the config onto ssh2 connect options', async () => {
    const runtime = new SdkFakeRuntime('box', {
      host: 'box',
      hostname: '10.0.0.5',
      port: 2222,
      username: 'deploy',
      timeout: 5,
    })
    await withAgentSock(undefined, () => runtime.connect())
    expect(made[made.length - 1]?.opts).toEqual({
      host: '10.0.0.5',
      port: 2222,
      username: 'deploy',
      readyTimeout: 5000,
      authHandler: [{ type: 'none', username: 'deploy' }],
    })
    expect(made[made.length - 1]?.noDelay).toBe(true)
  })

  it('username defaults to the local user and the agent rides when no key is named', async () => {
    const runtime = new SdkFakeRuntime('box', { host: 'box' })
    await withAgentSock('/tmp/agent.sock', () => runtime.connect())
    expect(made[made.length - 1]?.opts).toEqual({
      host: 'box',
      port: 22,
      username: userInfo().username,
      readyTimeout: 30000,
      authHandler: [
        { type: 'none', username: userInfo().username },
        { type: 'agent', username: userInfo().username, agent: '/tmp/agent.sock' },
      ],
    })
  })

  it('connect tries the agent and the named identity', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mirage-ssh-key-'))
    const keyPath = join(dir, 'id_ed25519')
    await writeFile(keyPath, 'fake-key')
    try {
      const runtime = new SdkFakeRuntime('box', { host: 'box', identityFile: keyPath })
      await withAgentSock('/tmp/agent.sock', () => runtime.connect())
      expect(made[made.length - 1]?.opts).toEqual({
        host: 'box',
        port: 22,
        username: userInfo().username,
        readyTimeout: 30000,
        authHandler: [
          { type: 'none', username: userInfo().username },
          { type: 'agent', username: userInfo().username, agent: '/tmp/agent.sock' },
          { type: 'publickey', username: userInfo().username, key: Buffer.from('fake-key') },
        ],
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('connect offers a private key given as its own text, and not the agent', async () => {
    const runtime = new SdkFakeRuntime('box', { host: 'box', privateKey: 'key-text' })
    await withAgentSock('/tmp/agent.sock', () => runtime.connect())
    expect(made[made.length - 1]?.opts?.authHandler).toEqual([
      { type: 'none', username: userInfo().username },
      { type: 'publickey', username: userInfo().username, key: 'key-text' },
    ])
  })

  it('sshConfig must be true or false', () => {
    expect(() => new SSHMachine('box', { host: 'box', sshConfig: 'false' } as never)).toThrow(
      'sshConfig must be true or false',
    )
  })

  it('logs in to a real server with a private key given as its own text', async () => {
    const { Server, utils } = ssh2
    const hostKey = edKeyPair()
    const clientKey = edKeyPair()
    const allowed = utils.parseKey(clientKey.public)
    if (allowed instanceof Error) throw allowed
    const server = new Server({ hostKeys: [hostKey.private] }, (conn) => {
      // Only the generated key gets in: no agent, password or default key.
      conn.on('authentication', (ctx) => {
        if (
          ctx.method !== 'publickey' ||
          ctx.key.algo !== allowed.type ||
          !ctx.key.data.equals(allowed.getPublicSSH())
        ) {
          ctx.reject(['publickey'])
          return
        }
        const { blob, signature } = ctx
        if (signature === undefined) ctx.accept()
        else if (blob !== undefined && allowed.verify(blob, signature, ctx.hashAlgo)) ctx.accept()
        else ctx.reject(['publickey'])
      })
      conn.on('ready', () => {
        conn.on('session', (accept) => {
          accept().on('exec', (acceptExec) => {
            const stream = acceptExec()
            stream.write('in')
            stream.exit(0)
            stream.end()
          })
        })
      })
    })
    await new Promise<void>((resolveFn) => server.listen(0, '127.0.0.1', resolveFn))
    const { port } = server.address() as AddressInfo
    const runtime = new SSHMachine('box', {
      host: '127.0.0.1',
      port,
      username: 'test',
      privateKey: clientKey.private,
    })
    try {
      const result = await withAgentSock(undefined, async () => {
        await runtime.connect()
        return runtime.execLine('true', null, {}, '/')
      })
      expect(result.exitCode).toBe(0)
      expect(DEC.decode(result.stdout)).toBe('in')
    } finally {
      await runtime.close()
      server.close()
    }
  })

  it('checks the host key against known_hosts and refuses an impostor', async () => {
    const { Server, utils } = ssh2
    const hostKey = edKeyPair()
    const rsaKey = utils.generateKeyPairSync('rsa', { bits: 2048 })
    const other = edKeyPair()
    const server = new Server({ hostKeys: [hostKey.private, rsaKey.private] }, (conn) => {
      conn.on('authentication', (ctx) => {
        ctx.accept()
      })
      conn.on('error', (error) => {
        debuglog('mirage')('test ssh server connection ended: %s', error)
      })
    })
    await new Promise<void>((resolveFn) => server.listen(0, '127.0.0.1', resolveFn))
    const { port } = server.address() as AddressInfo
    const dir = await mkdtemp(join(tmpdir(), 'known-hosts-'))
    const reach = async (known: string): Promise<void> => {
      const knownHosts = join(dir, 'known_hosts')
      await writeFile(knownHosts, `[127.0.0.1]:${String(port)} ${known}\n`)
      const runtime = new SSHMachine('box', {
        host: '127.0.0.1',
        port,
        username: 'test',
        privateKey: edKeyPair().private,
        knownHosts,
      })
      try {
        await withAgentSock(undefined, () => runtime.connect())
      } finally {
        await runtime.close()
      }
    }
    try {
      await reach(hostKey.public)
      // The server offers ed25519 first; listing only its RSA key still connects.
      await reach(rsaKey.public)
      await expect(reach(other.public)).rejects.toThrow(
        'Host key is not trusted for host 127.0.0.1',
      )
    } finally {
      server.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("registers under the config name 'ssh'", () => {
    const machine = buildMachine('box', { provider: 'ssh', host: 'box' })
    expect(machine).toBeInstanceOf(SSHMachine)
    expect(String(machine.machine)).toBe('ssh:box')
  })
})

// One exec channel whose command runs until something kills it.
class HungChannel extends EventEmitter {
  readonly stderr = new PassThrough()
  readonly signals: string[] = []
  closed = false

  write(): boolean {
    return true
  }

  end(): void {
    this.emit('eof')
  }

  signal(name: string): void {
    this.signals.push(name)
  }

  close(): void {
    this.closed = true
  }

  finish(): void {
    this.stderr.end()
    this.emit('end')
    this.emit('close')
  }
}

class HungRuntime extends SSHMachine {
  readonly channel = new HungChannel()

  constructor() {
    super('box', { host: 'box' })
    const client = {
      exec: (_command: string, done: (err: undefined, stream: HungChannel) => void) => {
        queueMicrotask(() => {
          done(undefined, this.channel)
        })
      },
    }
    Object.assign(this, { client })
  }

  line(command: string, signal: AbortSignal, tagged = false, errors = ignore): Promise<RunResult> {
    return this.ssh(command, null, ignore, errors, signal, tagged)
  }
}

describe('SSHMachine cancellation', () => {
  it('signals the command and closes its channel when the line is aborted', async () => {
    const runtime = new HungRuntime()
    const controller = new AbortController()
    const started = new Promise((resolve) => runtime.channel.once('eof', resolve))
    const running = runtime.line('sleep 30', controller.signal)
    await started
    controller.abort()
    await expect(running).rejects.toMatchObject({ name: 'AbortError' })
    expect([runtime.channel.signals, runtime.channel.closed]).toEqual([['KILL'], true])
  })

  // A kill that names a gentler signal leaves a run's tagged command to the
  // stop, which sends it that signal first; an untagged one (mount setup, a
  // direct exec) has no stop behind it and is killed.
  it.each([
    [true, []],
    [false, ['KILL']],
  ])('leaves only a tagged command to the stop on TERM: %s', async (tagged, signals) => {
    const runtime = new HungRuntime()
    const controller = new AbortController()
    const started = new Promise((resolve) => runtime.channel.once('eof', resolve))
    const runner = new ProcessTable(undefined, undefined, runAsProcess).start({
      sessionId: 's',
      command: 'sleep',
      cwd: PathSpec.fromStrPath('/'),
      cancel: () => {
        controller.abort()
      },
      run: () => runtime.line('sleep 30', controller.signal, tagged).then(() => 0),
    })
    await started
    expect(runner.terminate(15)).toBe(true)
    expect((await runner.join()).exit).toBe(143)
    expect([runtime.channel.signals, runtime.channel.closed]).toEqual([signals, true])
  })

  // A channel that closed with no exit status and no signal lost the remote
  // command's end; one that reported either keeps it.
  it('treats a channel closed without an exit as a lost connection', async () => {
    const runtime = new HungRuntime()
    const started = new Promise((resolve) => runtime.channel.once('eof', resolve))
    const running = runtime.line('true', new AbortController().signal)
    await started
    runtime.channel.finish()
    await expect(running).rejects.toBeInstanceOf(ConnectionLostError)
  })

  it.each([
    [0, undefined, 0],
    [3, undefined, 3],
    [null, 'TERM', 143],
  ])('keeps a reported exit %s %s as %s', async (code, signalName, exitCode) => {
    const runtime = new HungRuntime()
    const started = new Promise((resolve) => runtime.channel.once('eof', resolve))
    const running = runtime.line('true', new AbortController().signal)
    await started
    runtime.channel.emit('exit', code, signalName)
    runtime.channel.finish()
    await expect(running).resolves.toMatchObject({ exitCode })
  })

  it('delivers buffered stderr before returning the exit status', async () => {
    const runtime = new HungRuntime()
    const seen: Uint8Array[] = []
    const started = new Promise((resolve) => runtime.channel.once('eof', resolve))
    const running = runtime.line('tool', new AbortController().signal, false, async (bytes) => {
      await setImmediate()
      seen.push(bytes)
    })
    await started
    runtime.channel.stderr.write(Buffer.from('first'))
    const tail = Buffer.from([0xfe, 0, 13, 10])
    runtime.channel.stderr.write(tail)
    runtime.channel.emit('exit', 5)
    runtime.channel.finish()
    expect((await running).exitCode).toBe(5)
    expect(Buffer.concat(seen)).toEqual(Buffer.concat([Buffer.from('first'), tail]))
  })

  it('closes its channel and stops listening when the channel fails', async () => {
    const runtime = new HungRuntime()
    const controller = new AbortController()
    const started = new Promise((resolve) => runtime.channel.once('eof', resolve))
    const running = runtime.line('true', controller.signal)
    await started
    runtime.channel.emit('error', new Error('connection lost'))
    await expect(running).rejects.toThrow('connection lost')
    controller.abort()
    expect([runtime.channel.signals, runtime.channel.closed]).toEqual([[], true])
  })
})

it('reconnects after the previous client closes', async () => {
  const runtime = new SdkFakeRuntime('box', { host: 'box' })
  const ctx = { stdin: null, flags: { c: 'true' }, cwd: PathSpec.fromStrPath('/') }
  await machineRuntime(runtime).runLine(undefined, [], [], ctx, ignore, ignore)
  const first = made.at(-1)
  if (first === undefined) throw new Error('no SSH client')
  await machineRuntime(runtime).runLine(undefined, [], [], ctx, ignore, ignore)
  expect(made.at(-1)).toBe(first)
  first.end()
  await machineRuntime(runtime).runLine(undefined, [], [], ctx, ignore, ignore)
  expect(made.at(-1)).not.toBe(first)
  await runtime.close()
})

const RESTRICTIONS: SessionProfile[] = [
  { paths: { hide: ['/data/secret'] } },
  { mounts: new Map([['/data', { mode: MountMode.READ }]]) },
]

it.each(RESTRICTIONS)(
  'refuses a line with no mount type under a session restriction',
  async (profile) => {
    const runtime = new FakeSSHMachine('box', { host: 'box' })
    const ws = new Workspace(
      { '/data': new SSHVFS({ host: 'box' }) },
      { mode: MountMode.EXEC, profiles: { agent: profile }, ...on(runtime) },
    )
    try {
      const agent = await ws.session('agent', { profile: 'agent' })
      const result = await agent.shell('tool run')
      expect([result.exitCode, DEC.decode(result.stdout), DEC.decode(result.stderr)]).toEqual([
        126,
        '',
        'ssh: Permission denied\n',
      ])
      expect(runtime.calls).toEqual([])
      const other = await ws.session('other')
      expect((await other.shell('tool run')).exitCode).toBe(0)
    } finally {
      await ws.close()
    }
  },
)
