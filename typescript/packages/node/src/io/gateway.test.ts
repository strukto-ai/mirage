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

import { type AddressInfo, connect, createServer, type Socket } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { reset } from './gateway.ts'

const opened: (() => void)[] = []

afterEach(() => {
  for (const close of opened.splice(0)) close()
})

// One loopback connection: the end a relay holds and the end its program
// holds.
async function pair(): Promise<[Socket, Socket]> {
  const server = createServer()
  const accepted = new Promise<Socket>((resolve) => server.once('connection', resolve))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const program = connect((server.address() as AddressInfo).port, '127.0.0.1')
  program.on('error', () => undefined)
  const connected = new Promise<void>((resolve) => {
    program.once('connect', () => {
      resolve()
    })
  })
  const held = await accepted
  await connected
  opened.push(() => {
    program.destroy()
    held.destroy()
    server.close()
  })
  return [held, program]
}

// How a socket went once it was let go: closed, or the error it raised.
function outcome(socket: Socket): Promise<string> {
  return new Promise((resolve) => {
    socket.once('close', () => {
      resolve('closed')
    })
    socket.once('error', (err: NodeJS.ErrnoException) => {
      resolve(err.code ?? err.message)
    })
  })
}

describe('reset', () => {
  it('cuts a live connection so its program reads a reset', async () => {
    const [held, program] = await pair()
    const read = outcome(program)
    program.resume()
    reset(held)
    expect(await read).toBe('ECONNRESET')
  })

  // Seen from the relay's end: a program on macOS loopback does not always
  // notice a reset that lands on megabytes it has yet to read.
  it('resets a connection that ended with output still queued', async () => {
    const [held] = await pair()
    const cut = vi.spyOn(held, 'resetAndDestroy')
    const went = outcome(held)
    held.write(Buffer.alloc(32 << 20))
    held.end()
    expect(held.writableLength).toBeGreaterThan(0)
    reset(held)
    expect(cut).toHaveBeenCalledOnce()
    expect(await went).toBe('closed')
  })

  it('closes a connection whose end the relay already passed on', async () => {
    const [held] = await pair()
    const went = outcome(held)
    held.end()
    reset(held)
    expect(await went).toBe('closed')
  })

  it('closes a connection its program hung up', async () => {
    const [held, program] = await pair()
    const went = outcome(held)
    const ended = new Promise<void>((resolve) => {
      held.once('end', () => {
        queueMicrotask(resolve)
      })
    })
    held.resume()
    program.destroy()
    await ended
    reset(held)
    expect(await went).toBe('closed')
  })
})
