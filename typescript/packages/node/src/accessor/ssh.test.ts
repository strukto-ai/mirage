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
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type * as Ssh2 from 'ssh2'
import { describe, expect, it, vi } from 'vitest'
import { SSHAccessor } from './ssh.ts'

const clients: FakeClient[] = []

// A command channel: its output is what the test emits on it, and close() is
// what the stream's return() must reach.
class FakeChannel extends EventEmitter {
  readonly stderr = { resume: vi.fn() }
  paused = false
  end = vi.fn()
  pause = vi.fn(() => {
    this.paused = true
  })
  resume = vi.fn(() => {
    this.paused = false
  })
  isPaused(): boolean {
    return this.paused
  }
  close = vi.fn(() => {
    this.emit('close')
  })
}

class FakeClient extends EventEmitter {
  readonly channels: FakeChannel[] = []
  // Each exec waits here until the test opens it, so a close can land first.
  readonly opens: (() => void)[] = []
  constructor() {
    super()
    clients.push(this)
  }
  exec(_command: string, done: (err: Error | undefined, channel: FakeChannel) => void): void {
    const channel = new FakeChannel()
    this.channels.push(channel)
    this.opens.push(() => {
      done(undefined, channel)
    })
  }
  // As ssh2 does, a verifier that refuses the server's key fails the handshake.
  connect(options: { hostVerifier?: (key: Buffer) => boolean }): void {
    setImmediate(() => {
      if (options.hostVerifier?.(Buffer.from('server-key')) === false)
        this.emit('error', new Error('Host denied (verification failed)'))
      else this.emit('ready')
    })
  }
  setNoDelay = vi.fn()
  sftp(done: (err: Error | undefined, sftp: object) => void): void {
    done(undefined, { from: clients.length })
  }
  end(): void {
    this.emit('close')
  }
}

vi.mock('ssh2', async (importOriginal) => {
  const real = (await importOriginal<{ default: typeof Ssh2 }>()).default
  return { ...real, Client: FakeClient, default: { ...real, Client: FakeClient } }
})

function last<T>(items: T[]): T {
  const item = items.at(-1)
  if (item === undefined) throw new Error('nothing made yet')
  return item
}

// The client the accessor connected, once its exec is waiting to open.
async function execWaiting(accessor: SSHAccessor): Promise<FakeClient> {
  await accessor.sftp()
  const client = last(clients)
  for (let i = 0; i < 10 && client.opens.length === 0; i++) await new Promise(setImmediate)
  return client
}

async function opened(accessor: SSHAccessor): Promise<FakeChannel> {
  const client = await execWaiting(accessor)
  client.opens.shift()?.()
  await new Promise(setImmediate)
  return last(client.channels)
}

describe('SSHAccessor', () => {
  // The server or the network ending the connection leaves its SFTP channel
  // dead; the next call connects afresh. Mirrors test_ssh.py.
  it('reconnects after the connection closes', async () => {
    const accessor = new SSHAccessor({ host: 'unused', root: '/' })
    const first = await accessor.sftp()
    expect(await accessor.sftp()).toBe(first)
    clients.at(-1)?.emit('close')
    const second = await accessor.sftp()
    expect(second).not.toBe(first)
    expect(clients).toHaveLength(2)
    await accessor.close()
  })

  it('streams a command until its channel closes', async () => {
    const accessor = new SSHAccessor({ host: 'unused', root: '/' })
    const stream = accessor.runStream('tail -f x')
    const first = stream.next()
    const channel = await opened(accessor)
    expect(channel.end).toHaveBeenCalled()
    channel.emit('data', Buffer.from('a\n'))
    const step = await first
    expect(step.done === true ? null : new TextDecoder().decode(step.value)).toBe('a\n')
    const second = stream.next()
    channel.emit('close')
    expect((await second).done).toBe(true)
    await accessor.close()
  })

  it('pauses the channel while the reader is behind and resumes it as it reads', async () => {
    const accessor = new SSHAccessor({ host: 'unused', root: '/' })
    const stream = accessor.runStream('tail -f x', 4)
    const first = stream.next()
    const channel = await opened(accessor)
    channel.emit('data', Buffer.from('ab'))
    await first
    channel.emit('data', Buffer.from('cd'))
    channel.emit('data', Buffer.from('ef'))
    expect(channel.pause).toHaveBeenCalledTimes(1)
    expect(channel.paused).toBe(true)
    await stream.next()
    expect(channel.resume).toHaveBeenCalledTimes(1)
    expect(channel.paused).toBe(false)
    await stream.return?.()
    await accessor.close()
  })

  it('closes the channel at once when a pull is waiting', async () => {
    const accessor = new SSHAccessor({ host: 'unused', root: '/' })
    const stream = accessor.runStream('tail -f x')
    const pending = stream.next()
    const channel = await opened(accessor)
    await stream.return?.()
    expect(channel.close).toHaveBeenCalledTimes(1)
    expect((await pending).done).toBe(true)
    await accessor.close()
  })

  it('closes a channel that opens after the stream was closed', async () => {
    const accessor = new SSHAccessor({ host: 'unused', root: '/' })
    const stream = accessor.runStream('tail -f x')
    const pending = stream.next()
    const client = await execWaiting(accessor)
    await stream.return?.()
    client.opens.shift()?.()
    expect((await pending).done).toBe(true)
    expect(client.channels.at(-1)?.close).toHaveBeenCalledTimes(1)
    await accessor.close()
  })

  it('refuses a server whose key known_hosts does not list', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'known-hosts-'))
    const knownHosts = join(dir, 'known_hosts')
    const type = Buffer.from('ssh-ed25519')
    const blob = Buffer.alloc(4 + type.length + 4 + 32)
    blob.writeUInt32BE(type.length, 0)
    type.copy(blob, 4)
    blob.writeUInt32BE(32, 4 + type.length)
    await writeFile(knownHosts, `h ssh-ed25519 ${blob.toString('base64')}\n`)
    try {
      const accessor = new SSHAccessor({ host: 'h', privateKey: 'k', knownHosts })
      await expect(accessor.sftp()).rejects.toThrow('Host key is not trusted for host h')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
