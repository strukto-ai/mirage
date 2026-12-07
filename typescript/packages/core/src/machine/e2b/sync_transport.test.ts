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

import { Buffer } from 'node:buffer'
import { posix } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { SYNC_HOME, SYNC_PART_BYTES } from '../constants.ts'
import { GuestChannelLost, GuestHelper, HELPER_BYTES, HELPER_NAME } from '../sync/guest_helper.ts'
import { BUSY_TIMEOUT_SECONDS } from './constants.ts'
import { E2BSyncTransport, type E2BSyncProvider, logger } from './sync_transport.ts'

const ID = 'recorded-sandbox'
const USER_HOME = "/home/sandbox's space"
const HOME = `${USER_HOME}/${SYNC_HOME}`

class SandboxNotFoundError extends Error {}

class FakeCommand {
  private end?: (result: Awaited<ReturnType<Process['wait']>>) => void
  private fail?: (error: Error) => void
  private readonly exit = new Promise<Awaited<ReturnType<Process['wait']>>>((resolve, reject) => {
    this.end = resolve
    this.fail = reject
  })

  readonly sent: string[] = []
  running = true
  exitCode: number | undefined
  readonly kill = vi.fn(() => {
    this.finish()
    return Promise.resolve(true)
  })
  readonly closeStdin = vi.fn(() => {
    this.finish()
    return Promise.resolve()
  })
  readonly disconnect = vi.fn(() => Promise.resolve())

  constructor(
    readonly pid: number,
    readonly mode: 'serve' | 'once',
    private readonly onStdout: (chunk: string) => void,
    private readonly afterSend: (process: FakeCommand, line: string) => void,
  ) {}

  sendStdin(line: string): Promise<void> {
    return Promise.resolve().then(() => {
      this.sent.push(line)
      this.afterSend(this, line)
    })
  }

  wait(): ReturnType<Process['wait']> {
    return this.exit
  }

  stdout(...chunks: string[]): void {
    for (const chunk of chunks) this.onStdout(chunk)
  }

  finish(): void {
    this.running = false
    this.exitCode = 0
    this.end?.({ exitCode: 0, stdout: undefined, stderr: undefined })
  }

  drop(error: Error): void {
    this.fail?.(error)
  }
}

type Connection = Awaited<ReturnType<E2BSyncProvider['connect']>>
type RequestOptions = NonNullable<Parameters<E2BSyncProvider['connect']>[1]>
type StartOptions = Parameters<Connection['commands']['run']>[1]
type Process = Awaited<ReturnType<Connection['commands']['run']>>

class FakeCommands {
  readonly processes: FakeCommand[] = []
  readonly home = vi.fn(() => USER_HOME + '/')
  afterSend = (process: FakeCommand, line: string): void => {
    process.stdout(line.slice(0, 1), line.slice(1, -1), '\n')
  }

  readonly list = vi.fn((_options?: RequestOptions) =>
    Promise.resolve(this.processes.filter((process) => process.running)),
  )

  kill(pid: number): Promise<boolean> {
    return this.processes[pid]?.kill() ?? Promise.resolve(false)
  }

  async run(command: string, options?: RequestOptions): Promise<{ stdout: string }>
  async run(command: string, options: StartOptions): Promise<FakeCommand>
  async run(
    command: string,
    options?: RequestOptions | StartOptions,
  ): Promise<{ stdout: string } | FakeCommand> {
    if (options === undefined || !('onStdout' in options)) {
      expect(command).toBe('printf \'%s\' "$HOME"')
      return { stdout: this.home() }
    }
    const home = "'/home/sandbox'\\''s space/.mirage/sync"
    const mode = command.includes(' once --home ') ? 'once' : 'serve'
    expect(command).toBe(`exec python3 -I ${home}/${await HELPER_NAME}' ${mode} --home ${home}'`)
    expect(options).toMatchObject({
      background: true,
      stdin: true,
      timeoutMs: 0,
      retainOutput: false,
    })
    const process = new FakeCommand(this.processes.length, mode, options.onStdout, this.afterSend)
    this.processes.push(process)
    return process
  }
}

class FakeFiles {
  readonly stored = new Map<string, Uint8Array>()
  private readonly directories = new Set<string>()
  readonly exists = vi.fn((path: string, _options?: RequestOptions) =>
    Promise.resolve(this.stored.has(path)),
  )
  readonly write = vi.fn((path: string, bytes: ArrayBuffer) => {
    this.directories.add(posix.dirname(path))
    this.stored.set(path, new Uint8Array(bytes))
    return Promise.resolve({ path })
  })

  readonly rename = vi.fn((source: string, destination: string) => {
    const data = this.stored.get(source)
    if (data === undefined) return Promise.reject(new Error('Missing staged file'))
    if (!this.directories.has(posix.dirname(destination))) {
      return Promise.reject(new Error('Missing destination directory'))
    }
    this.stored.delete(source)
    this.stored.set(destination, data)
    return Promise.resolve({ path: destination })
  })

  readonly makeDir = vi.fn((path: string) => {
    this.directories.add(path)
    return Promise.resolve(true)
  })

  readonly remove = vi.fn((path: string) => {
    this.stored.delete(path)
    return Promise.resolve()
  })

  readonly read = vi.fn((path: string, options: Parameters<Connection['files']['read']>[1]) => {
    expect(options.format).toBe('stream')
    const data = this.stored.get(path)
    if (data === undefined) return Promise.reject(new Error('Missing file'))
    return Promise.resolve(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(data)
          controller.close()
        },
      }),
    )
  })
}

class FakeProvider implements E2BSyncProvider {
  readonly SandboxNotFoundError = SandboxNotFoundError
  readonly commands = new FakeCommands()
  readonly files = new FakeFiles()
  state: 'running' | 'paused' | 'destroyed' = 'running'

  readonly getInfo = vi.fn((sandboxId: string, _options?: RequestOptions) => {
    if (this.state === 'destroyed') return Promise.reject(new SandboxNotFoundError())
    return Promise.resolve({ sandboxId, state: this.state })
  })

  readonly connect = vi.fn((sandboxId: string, _options?: RequestOptions) => {
    if (this.state === 'destroyed') return Promise.reject(new SandboxNotFoundError())
    this.state = 'running'
    return Promise.resolve({ sandboxId, commands: this.commands, files: this.files })
  })

  readonly pause = vi.fn((_sandboxId: string, _options?: RequestOptions) => {
    if (this.state === 'destroyed') return Promise.reject(new SandboxNotFoundError())
    const changed = this.state !== 'paused'
    this.state = 'paused'
    return Promise.resolve(changed)
  })

  readonly kill = vi.fn((_sandboxId: string, _options?: RequestOptions) => {
    const changed = this.state !== 'destroyed'
    this.state = 'destroyed'
    return Promise.resolve(changed)
  })
}

describe('E2BSyncTransport', () => {
  it('logs process cleanup failures and still stops the recorded sandbox', async () => {
    const provider = new FakeProvider()
    const transport = new E2BSyncTransport(ID, provider)
    const debug = vi.fn<(message: string) => void>()
    logger.debug = debug
    vi.useFakeTimers()
    try {
      await transport.exchange('{}\n')
      const process = provider.commands.processes[0]
      if (process === undefined) throw new Error('Expected transport to start the helper')
      process.closeStdin.mockResolvedValueOnce(undefined)
      process.kill.mockRejectedValueOnce(new Error('kill unavailable'))
      process.disconnect.mockImplementationOnce(() => {
        process.finish()
        return Promise.reject(new Error('disconnect unavailable'))
      })
      const stopped = transport.stop()
      await vi.advanceTimersByTimeAsync(35_000)
      await stopped
      expect(debug.mock.calls.map(([message]) => message)).toEqual([
        expect.stringContaining('was not killed'),
        expect.stringContaining('was not disconnected'),
      ])
      expect(provider.kill).toHaveBeenCalledExactlyOnceWith(ID, expect.anything())
    } finally {
      delete logger.debug
      vi.useRealTimers()
    }
  })

  it('reaches, resumes, pauses and stops only the recorded sandbox', async () => {
    const provider = new FakeProvider()
    provider.state = 'paused'
    const transport = new E2BSyncTransport(ID, provider)

    await expect(transport.reach()).resolves.toEqual({ state: 'running' })
    expect(provider.state).toBe('running')
    expect(provider.commands.home).not.toHaveBeenCalled()
    await transport.pause()
    await transport.pause()
    expect(provider.state).toBe('paused')
    await expect(transport.reach()).resolves.toEqual({ state: 'running' })
    await transport.stop()
    await transport.stop()
    await transport.pause()
    await expect(transport.reach()).resolves.toEqual({ state: 'destroyed' })

    expect(provider.getInfo.mock.calls.map(([id]) => id)).toEqual([ID, ID, ID])
    expect(provider.connect.mock.calls.map(([id]) => id)).toEqual([ID, ID])
    expect(provider.pause.mock.calls.map(([id]) => id)).toEqual([ID, ID, ID])
    expect(provider.kill.mock.calls.map(([id]) => id)).toEqual([ID, ID])
  })

  it('classifies only a typed sandbox 404 as destruction', async () => {
    const provider = new FakeProvider()
    const transport = new E2BSyncTransport(ID, provider)
    const unavailable = new Error('Gateway unavailable')

    provider.getInfo.mockRejectedValueOnce(unavailable)
    await expect(transport.reach()).rejects.toBe(unavailable)
    expect(provider.connect).not.toHaveBeenCalled()
    provider.connect.mockRejectedValueOnce(unavailable)
    await expect(transport.reach()).rejects.toBe(unavailable)
    provider.connect.mockRejectedValueOnce(new SandboxNotFoundError())
    await expect(transport.reach()).resolves.toEqual({ state: 'destroyed' })

    provider.pause.mockRejectedValueOnce(unavailable)
    await expect(transport.pause()).rejects.toBe(unavailable)
    provider.kill.mockRejectedValueOnce(unavailable)
    await expect(transport.stop()).rejects.toBe(unavailable)
    provider.kill.mockRejectedValueOnce(new SandboxNotFoundError())
    await expect(transport.stop()).resolves.toBeUndefined()
  })

  it('installs once and serializes stdout frames across a stream drop', async () => {
    const provider = new FakeProvider()
    const transport = new E2BSyncTransport(ID, provider)
    const firstSent = new Promise<FakeCommand>((resolve) => {
      provider.commands.afterSend = (process, line) => {
        process.stdout(line.slice(0, 2))
        resolve(process)
      }
    })
    const line = '{"first":"æ"}\n'
    const first = transport.exchange(line)
    const failed = expect(first).rejects.toMatchObject({
      constructor: GuestChannelLost,
      cause: new Error('Stream dropped'),
    })
    const dropped = await firstSent
    expect(dropped.sent).toEqual([line])

    provider.commands.afterSend = (process, request) => {
      process.stdout(request.slice(0, -1), '\n')
    }
    const replay = transport.exchange(line)
    const next = transport.exchange('{"next":true}\n')
    dropped.drop(new Error('Stream dropped'))

    await failed
    await expect(replay).resolves.toBe(line)
    await expect(next).resolves.toBe('{"next":true}\n')
    expect(provider.commands.processes.map((process) => process.sent)).toEqual([
      [line],
      [line, '{"next":true}\n'],
    ])
    expect(dropped.closeStdin).toHaveBeenCalledOnce()
    expect(dropped.kill).not.toHaveBeenCalled()
    expect(dropped.disconnect).toHaveBeenCalledOnce()
    expect(provider.connect.mock.calls.map(([id]) => id)).toEqual([ID, ID])
    expect(provider.commands.home).toHaveBeenCalledOnce()

    const helper = `${HOME}/${await HELPER_NAME}`
    expect(provider.files.exists.mock.calls.map(([path]) => path)).toEqual([helper, helper])
    expect(provider.files.write).toHaveBeenCalledOnce()
    expect(provider.files.rename.mock.calls.at(0)?.at(1)).toBe(helper)
    expect(provider.files.stored.get(helper)).toEqual(HELPER_BYTES)
    await transport.stop()
  })

  it.each(['eof', 'multiple lines', 'oversized line'])(
    'fails the pending exchange after %s and closes its process',
    async (failure) => {
      const provider = new FakeProvider()
      const transport = new E2BSyncTransport(ID, provider)
      provider.commands.afterSend = (process) => {
        switch (failure) {
          case 'eof':
            process.finish()
            break
          case 'multiple lines':
            process.stdout('{}\n{}\n')
            break
          case 'oversized line':
            process.stdout('é'.repeat(32_768), '\n')
            break
        }
      }

      await expect(transport.exchange('{}\n')).rejects.toBeInstanceOf(GuestChannelLost)
      expect(provider.commands.processes[0]?.kill).not.toHaveBeenCalled()
      expect(provider.commands.processes[0]?.disconnect).toHaveBeenCalledOnce()
    },
  )

  it('times out an open stream that accepts input without replying', async () => {
    vi.useFakeTimers()
    try {
      const provider = new FakeProvider()
      const transport = new E2BSyncTransport(ID, provider)
      const sent = new Promise<void>((resolve) => {
        provider.commands.afterSend = () => {
          resolve()
        }
      })
      const failed = expect(transport.exchange('{}\n')).rejects.toThrow('timed out')
      await sent
      await vi.advanceTimersByTimeAsync(BUSY_TIMEOUT_SECONDS * 1_000)
      await failed
      expect(provider.commands.processes[0]?.closeStdin).toHaveBeenCalledOnce()
      expect(provider.commands.processes[0]?.kill).not.toHaveBeenCalled()
      await transport.pause()
      expect(provider.pause).toHaveBeenCalledExactlyOnceWith(ID, expect.anything())
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not publish an incomplete helper install', async () => {
    const provider = new FakeProvider()
    const transport = new E2BSyncTransport(ID, provider)
    const helper = `${HOME}/${await HELPER_NAME}`
    provider.files.write.mockImplementationOnce((path) => {
      provider.files.stored.set(path, HELPER_BYTES.slice(0, 1))
      return Promise.reject(new Error('Helper upload cut short'))
    })

    await expect(transport.exchange('{}\n')).rejects.toBeInstanceOf(GuestChannelLost)
    expect(provider.files.stored.size).toBe(0)
    expect(provider.commands.processes).toHaveLength(0)
    expect(provider.files.remove).toHaveBeenCalledOnce()

    await expect(transport.exchange('{}\n')).resolves.toBe('{}\n')
    expect([...provider.files.stored]).toEqual([[helper, HELPER_BYTES]])
    await transport.stop()
  })

  it('publishes only completed parts, even if an abandoned write arrives late', async () => {
    const provider = new FakeProvider()
    const transport = new E2BSyncTransport(ID, provider)
    const bytes = Buffer.from([23, 0, 255, 99]).subarray(1, 3)
    const failure = new Error('Part upload cut short')
    provider.files.write.mockImplementationOnce((path, data) => {
      provider.files.stored.set(path, new Uint8Array(data).slice(0, 1))
      return Promise.reject(failure)
    })

    await expect(transport.upload('../escape', 0, bytes)).rejects.toThrow('Invalid')
    await expect(transport.upload('part\n', 0, bytes)).rejects.toThrow('Invalid')
    await expect(transport.download('part', Number.MAX_SAFE_INTEGER + 1)).rejects.toThrow('Invalid')
    await expect(transport.upload('part', 0, new Uint8Array(SYNC_PART_BYTES + 1))).rejects.toThrow(
      'Invalid',
    )
    expect(provider.connect).not.toHaveBeenCalled()

    await expect(transport.upload('attempt_01', 4, bytes)).rejects.toBe(failure)
    await transport.upload('attempt_01', 4, bytes)

    const [first, second] = provider.files.write.mock.calls.map(([written]) => written)
    if (first === undefined || second === undefined) throw new Error('Missing staged writes')
    expect(first).not.toBe(second)
    expect([first, second].every((path) => path.startsWith(`${HOME}/transfers/.stage/`))).toBe(true)
    const path = `${HOME}/transfers/attempt_01/4`
    expect(provider.files.rename.mock.calls[0]?.slice(0, 2)).toEqual([second, path])
    provider.files.stored.set(first, Uint8Array.of(17))
    await expect(transport.download('attempt_01', 4)).resolves.toEqual(Uint8Array.of(0, 255))
    expect(provider.files.read).toHaveBeenLastCalledWith(
      path,
      expect.objectContaining({ format: 'stream' }),
    )
    expect(provider.connect.mock.calls.map(([id]) => id)).toEqual([ID, ID])
    expect(provider.commands.home).toHaveBeenCalledOnce()
    expect(provider.commands.processes).toHaveLength(0)
    expect(provider.files.exists).not.toHaveBeenCalled()
  })

  it('replays the identical frame in once after two lost serve streams', async () => {
    const provider = new FakeProvider()
    const transport = new E2BSyncTransport(ID, provider)
    const helper = new GuestHelper(transport)
    const request = z.object({ id: z.string(), generation: z.number() })
    provider.commands.afterSend = (process, line) => {
      if (process.mode === 'serve') {
        process.drop(new Error('Persistent streams unavailable'))
        return
      }
      const { id, generation } = request.parse(JSON.parse(line))
      process.stdout(
        JSON.stringify({
          v: 1,
          id,
          ok: true,
          admission: { state: 'closed', generation },
        }) + '\n',
      )
      process.finish()
    }

    await expect(helper.closeAdmission(5)).resolves.toEqual({ state: 'closed', generation: 5 })
    await expect(helper.closeAdmission(6)).resolves.toEqual({ state: 'closed', generation: 6 })
    expect(provider.commands.processes.map(({ mode }) => mode)).toEqual([
      'serve',
      'serve',
      'once',
      'once',
    ])
    const [first, second, third, fourth] = provider.commands.processes.map(({ sent }) => sent)
    expect(second).toEqual(first)
    expect(third).toEqual(first)
    expect(fourth).not.toEqual(third)
  })

  it('stops reading an oversized download and cancels its stream', async () => {
    const provider = new FakeProvider()
    const transport = new E2BSyncTransport(ID, provider)
    const cancel = vi.fn()
    const chunks = [new Uint8Array(SYNC_PART_BYTES), Uint8Array.of(1)]
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const chunk = chunks.shift()
          if (chunk === undefined) throw new Error('Read beyond the overflow')
          controller.enqueue(chunk)
        },
        cancel,
      },
      { highWaterMark: 0 },
    )
    provider.files.read.mockResolvedValueOnce(stream)

    await expect(transport.download('test', 0)).rejects.toThrow('Invalid sync transfer part size')
    expect(cancel).toHaveBeenCalledOnce()
    expect(stream.locked).toBe(false)
  })

  it('cancels the streaming download and releases the lock while the body is stalled', async () => {
    const provider = new FakeProvider()
    const transport = new E2BSyncTransport(ID, provider)
    const ac = new AbortController()
    const cause = new Error('Download cancelled')
    const cancel = vi.fn()
    let streamRead: () => void = () => undefined
    const reading = new Promise<void>((resolve) => {
      streamRead = resolve
    })
    const stream = new ReadableStream<Uint8Array>(
      {
        pull() {
          streamRead()
        },
        cancel,
      },
      { highWaterMark: 0 },
    )
    provider.files.read.mockResolvedValueOnce(stream)
    const failed = expect(transport.download('test', 0, ac.signal)).rejects.toMatchObject({
      name: 'AbortError',
      cause,
    })
    await reading
    expect(provider.files.read).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
      format: 'stream',
      signal: ac.signal,
    })
    ac.abort(cause)
    await failed
    expect(cancel).toHaveBeenCalledOnce()
    expect(stream.locked).toBe(false)
    await transport.pause()
    expect(provider.pause).toHaveBeenCalledOnce()
  })

  it('cancels a request queued on an exchange and preserves the current request', async () => {
    const provider = new FakeProvider()
    const transport = new E2BSyncTransport(ID, provider)
    const ac = new AbortController()
    const sent = new Promise<FakeCommand>((resolve) => {
      provider.commands.afterSend = (process) => {
        resolve(process)
      }
    })
    const active = transport.exchange('{}\n')
    const process = await sent
    const blocked = expect(
      transport.exchange('{"queued":true}\n', ac.signal),
    ).rejects.toMatchObject({ name: 'AbortError' })
    ac.abort()
    await blocked
    expect(process.sent).toEqual(['{}\n'])
    process.stdout('{}\n')
    await expect(active).resolves.toBe('{}\n')
    await transport.stop()
  })

  it('bounds stalled startup and sends cancellation into the SDK call', async () => {
    vi.useFakeTimers()
    try {
      const provider = new FakeProvider()
      const transport = new E2BSyncTransport(ID, provider)
      provider.connect.mockImplementationOnce(() => new Promise(() => undefined))
      const failed = expect(transport.exchange('{}\n')).rejects.toThrow('timed out')
      await vi.advanceTimersByTimeAsync(15_000)
      await failed
      expect(provider.connect.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
      await transport.stop()
      expect(provider.kill).toHaveBeenCalledExactlyOnceWith(ID, expect.anything())
    } finally {
      vi.useRealTimers()
    }
  })

  it('polls for exit while the watcher is stalled', async () => {
    vi.useFakeTimers()
    try {
      const provider = new FakeProvider()
      const transport = new E2BSyncTransport(ID, provider)
      await transport.exchange('{}\n')
      const process = provider.commands.processes[0]
      if (process === undefined) throw new Error('Expected transport to start the helper')
      process.closeStdin.mockResolvedValueOnce(undefined)
      provider.commands.list.mockResolvedValueOnce([process]).mockImplementationOnce(() => {
        process.running = false
        return Promise.resolve([])
      })

      const paused = transport.pause()
      await vi.advanceTimersByTimeAsync(250)
      expect(provider.pause).toHaveBeenCalledExactlyOnceWith(ID, expect.anything())
      await paused
      expect(provider.commands.list).toHaveBeenCalledTimes(2)
      expect(process.exitCode).toBeUndefined()
      expect(process.closeStdin).toHaveBeenCalledOnce()
      expect(process.kill).not.toHaveBeenCalled()
      expect(process.disconnect).toHaveBeenCalledOnce()
      process.finish()
    } finally {
      vi.useRealTimers()
    }
  })

  it('uses watcher exit while the process list is stalled', async () => {
    vi.useFakeTimers()
    try {
      const provider = new FakeProvider()
      const transport = new E2BSyncTransport(ID, provider)
      await transport.exchange('{}\n')
      const process = provider.commands.processes[0]
      if (process === undefined) throw new Error('Expected transport to start the helper')
      process.closeStdin.mockResolvedValueOnce(undefined)
      const listing = new Promise<AbortSignal>((started) => {
        provider.commands.list.mockImplementationOnce(
          (options) =>
            new Promise((_resolve, reject) => {
              const signal = options?.signal
              if (signal === undefined) throw new Error('Expected cancellation signal')
              signal.addEventListener(
                'abort',
                () => {
                  reject(new Error('Process list cancelled'))
                },
                { once: true },
              )
              started(signal)
            }),
        )
      })

      const paused = transport.pause()
      const signal = await listing
      process.finish()
      process.exitCode = undefined
      await vi.advanceTimersByTimeAsync(0)

      expect(signal.aborted).toBe(true)
      expect(provider.pause).toHaveBeenCalledExactlyOnceWith(ID, expect.anything())
      await paused
      expect(process.kill).not.toHaveBeenCalled()
      expect(process.disconnect).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('gives replay a fresh startup budget after retirement', async () => {
    vi.useFakeTimers()
    try {
      const provider = new FakeProvider()
      const transport = new E2BSyncTransport(ID, provider)
      provider.commands.afterSend = (process) => {
        process.closeStdin.mockResolvedValueOnce(undefined)
        process.kill.mockResolvedValueOnce(true)
        process.drop(new Error('Stream dropped'))
      }
      const failed = expect(transport.exchange('{}\n')).rejects.toBeInstanceOf(GuestChannelLost)
      await vi.advanceTimersByTimeAsync(35_000)
      await failed
      const process = provider.commands.processes[0]
      if (process === undefined) throw new Error('Expected transport to start the helper')
      expect(process.running).toBe(true)

      process.closeStdin.mockImplementationOnce(() => new Promise(() => undefined))
      provider.commands.list
        .mockImplementationOnce(() => new Promise(() => undefined))
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              setTimeout(() => {
                process.running = false
                resolve([])
              }, 4_000)
            }),
        )
      provider.commands.afterSend = (next, line) => {
        next.stdout(line)
      }
      const connect = provider.connect.getMockImplementation()
      if (connect === undefined) throw new Error('Missing fake connection')
      provider.connect.mockImplementationOnce(async (id, options) => {
        await new Promise((resolve) => setTimeout(resolve, 2_000))
        return connect(id, options)
      })

      const replayed = expect(transport.exchange('{}\n')).resolves.toBe('{}\n')
      await vi.advanceTimersByTimeAsync(16_000)
      await replayed
      expect(provider.commands.processes).toHaveLength(2)
      process.finish()
      await transport.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([false, true])(
    'fences replay while termination is uncertain (kill acknowledged: %s)',
    async (killAcknowledged) => {
      vi.useFakeTimers()
      try {
        const provider = new FakeProvider()
        const transport = new E2BSyncTransport(ID, provider)
        const started = new Promise<FakeCommand>((resolve) => {
          provider.commands.afterSend = (process) => {
            process.closeStdin.mockImplementation(() => new Promise(() => undefined))
            process.kill.mockImplementationOnce(() =>
              killAcknowledged ? Promise.resolve(true) : new Promise(() => undefined),
            )
            process.disconnect.mockImplementationOnce(() => new Promise(() => undefined))
            process.drop(new Error('Stream dropped'))
            resolve(process)
          }
        })
        const failed = expect(transport.exchange('{}\n')).rejects.toBeInstanceOf(GuestChannelLost)
        const process = await started
        await vi.advanceTimersByTimeAsync(39_000)
        expect(process.closeStdin).toHaveBeenCalledOnce()
        expect(process.kill).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(11_000)
        await failed
        const replay = expect(transport.exchange('{}\n')).rejects.toThrow(
          'termination is uncertain',
        )
        await vi.advanceTimersByTimeAsync(5_000)
        await replay
        const pause = expect(transport.pause()).rejects.toThrow('termination is uncertain')
        await vi.advanceTimersByTimeAsync(5_000)
        await pause
        expect(provider.pause).not.toHaveBeenCalled()
        expect(provider.commands.processes).toHaveLength(1)
        await transport.stop()
        expect(provider.kill).toHaveBeenCalledExactlyOnceWith(ID, expect.anything())
      } finally {
        vi.useRealTimers()
      }
    },
  )

  it.each(['{}', '{}\n{}\n', 'é'.repeat(32_768) + '\n'])(
    'rejects an invalid request before opening SDK connections',
    async (line) => {
      const provider = new FakeProvider()
      const transport = new E2BSyncTransport(ID, provider)
      await expect(transport.exchange(line)).rejects.toThrow('Invalid input frame')
      expect(provider.connect).not.toHaveBeenCalled()
    },
  )
})
