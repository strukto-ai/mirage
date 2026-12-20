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

import { Readable } from 'node:stream'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { recordingScope } from '@struktoai/mirage-core/observe/context'
import { PathSpec } from '@struktoai/mirage-core/types'
import type { ReadStream, SFTPWrapper } from 'ssh2'
import { SSHAccessor } from '../../../accessor/ssh.ts'
import { StreamAccessor, makeFakeAccessor } from '../../../../tests/core/ssh/_test_utils.ts'
import { follow, readStream } from './stream.ts'

class DelayedCloseStream extends Readable {
  private sent = false
  private closeCallback: ((error?: Error | null) => void) | null = null
  private closeError: Error | null = null

  constructor() {
    super({ emitClose: false, autoDestroy: false })
    this.on('end', this.destroyOnEnd.bind(this))
  }

  private destroyOnEnd(): void {
    this.destroy()
  }

  override _read(): void {
    if (this.sent) return
    this.sent = true
    this.push(Buffer.from('x'))
    this.push(null)
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.closeError = error
    this.closeCallback = callback
  }

  releaseClose(): void {
    const callback = this.closeCallback
    if (callback === null) throw new Error('stream close was not requested')
    this.closeCallback = null
    callback(this.closeError)
    if (this.closeError === null) this.emit('close')
  }
}

class DelayedCloseSftp {
  constructor(private readonly rs: ReadStream) {}

  createReadStream(): ReadStream {
    return this.rs
  }
}

class DelayedCloseAccessor extends SSHAccessor {
  private readonly fakeSftp: SFTPWrapper

  constructor(rs: ReadStream) {
    super({ host: 'fake' })
    this.fakeSftp = new DelayedCloseSftp(rs) as unknown as SFTPWrapper
  }

  override sftp(): Promise<SFTPWrapper> {
    return Promise.resolve(this.fakeSftp)
  }
}

function markSettled(): boolean {
  return true
}

async function markPending(): Promise<boolean> {
  await nextTurn()
  return false
}

function spec(p: string): PathSpec {
  return PathSpec.fromStrPath(p)
}

describe('core/ssh/fs/stream', () => {
  it('yields all bytes', async () => {
    const accessor = makeFakeAccessor({
      files: new Map([['/x', { data: new TextEncoder().encode('hello stream') }]]),
      dirs: new Map([['/', {}]]),
    })
    const chunks: Uint8Array[] = []
    for await (const c of readStream(accessor, spec('/x'))) chunks.push(c)
    const decoded = chunks.map((c) => new TextDecoder().decode(c)).join('')
    expect(decoded).toBe('hello stream')
  })

  it('records the read and its bytes', async () => {
    const accessor = makeFakeAccessor({
      files: new Map([['/x', { data: new TextEncoder().encode('hello stream') }]]),
      dirs: new Map([['/', {}]]),
    })
    const [chunks, records] = await recordingScope(async () => {
      const got: Uint8Array[] = []
      for await (const c of readStream(accessor, spec('/x'))) got.push(c)
      return got
    })
    expect(new TextDecoder().decode(Buffer.concat(chunks))).toBe('hello stream')
    expect(records.map((r) => [r.op, r.path, r.bytes])).toEqual([['read', '/x', 12]])
  })

  it('throws ENOENT on missing', async () => {
    const accessor = makeFakeAccessor({
      files: new Map(),
      dirs: new Map([['/', {}]]),
    })
    const it = readStream(accessor, spec('/missing'))
    await expect(it[Symbol.asyncIterator]().next()).rejects.toBeDefined()
  })

  it('waits for the remote handle to close after reading ends', async () => {
    const rs = new DelayedCloseStream()
    const accessor = new DelayedCloseAccessor(rs as unknown as ReadStream)
    const iterator = readStream(accessor, spec('/x'))[Symbol.asyncIterator]()
    await expect(iterator.next()).resolves.toMatchObject({ done: false })
    const done = iterator.next()
    const settledBeforeClose = await Promise.race([done.then(markSettled), markPending()])
    rs.releaseClose()
    await expect(done).resolves.toEqual({ done: true, value: undefined })
    expect(settledBeforeClose).toBe(false)
  })
})

function file(vfsPath: string): PathSpec {
  return new PathSpec({
    virtual: `/s/${vfsPath}`,
    directory: '/s',
    vfsPath,
    rawPath: `/s/${vfsPath}`,
  })
}

describe('follow', () => {
  const ENC = new TextEncoder()
  const DEC = new TextDecoder()
  const COMMAND =
    "test -f 'data/a b.txt' && exec 3< 'data/a b.txt' && command -v tail >/dev/null" +
    ' && echo && exec tail -n 2 -f <&3 3<&-'

  it("streams what the server's tail prints", async () => {
    const accessor = new StreamAccessor('data', [
      ENC.encode('\nb\nc\n'),
      ENC.encode('d\n'),
      ENC.encode('e'),
    ])
    const stream = await follow(accessor, file('a b.txt'), 2, 1)
    const chunks: string[] = []
    for await (const chunk of stream ?? []) chunks.push(DEC.decode(chunk))
    expect(chunks).toEqual(['b\nc\n', 'd\n', 'e'])
    expect(accessor.streamed).toEqual([COMMAND])
    expect(accessor.sent).toEqual([])
    expect(accessor.closed).toBe(1)
  })

  it('quotes a path holding placeholders and replacement patterns as it is', async () => {
    const accessor = new StreamAccessor('data', [ENC.encode('\n')])
    const stream = (await follow(
      accessor,
      file('log{n}$&$$.txt'),
      3,
      1,
    )) as AsyncIterableIterator<Uint8Array>
    await stream.return?.()
    expect(accessor.streamed).toEqual([
      "test -f 'data/log{n}$&$$.txt' && exec 3< 'data/log{n}$&$$.txt'" +
        ' && command -v tail >/dev/null && echo && exec tail -n 3 -f <&3 3<&-',
    ])
  })

  it('closes the command for a follow closed before its first pull', async () => {
    const accessor = new StreamAccessor('data', [ENC.encode('\nx\n'), ENC.encode('y\n')])
    const stream = (await follow(accessor, file('a'), 1, 1)) as AsyncIterableIterator<Uint8Array>
    await stream.return?.()
    expect(accessor.closed).toBe(1)
  })

  it('closes the command when the caller stops', async () => {
    const accessor = new StreamAccessor('data', [
      ENC.encode('\n'),
      ENC.encode('x\n'),
      ENC.encode('y\n'),
    ])
    const stream = await follow(accessor, file('a'), 0, 1)
    for await (const chunk of stream ?? []) {
      expect(DEC.decode(chunk)).toBe('x\n')
      break
    }
    expect(accessor.closed).toBe(1)
  })

  it('closes a quiet follow at once', async () => {
    let closed = 0
    let pulls = 0
    const quiet = new StreamAccessor('data', [])
    quiet.runStream = () => ({
      next: () => {
        pulls += 1
        return pulls === 1
          ? Promise.resolve({ value: ENC.encode('\n'), done: false })
          : new Promise<IteratorResult<Uint8Array>>(() => undefined)
      },
      return: () => {
        closed += 1
        return Promise.resolve({ value: undefined, done: true })
      },
      [Symbol.asyncIterator]() {
        return this
      },
    })
    const stream = (await follow(quiet, file('a'), 0, 1)) as AsyncIterableIterator<Uint8Array>
    void stream.next()
    await stream.return?.()
    expect(closed).toBe(1)
  })

  it.each<[string, Uint8Array[] | Error]>([
    ['no output', []],
    ['a forced sftp', [ENC.encode('This service allows sftp connections only.\n')]],
    ['a closed connection', new Error('closed')],
  ])('leaves the poll on %s', async (_name, chunks) => {
    const accessor = new StreamAccessor('data', chunks)
    expect(await follow(accessor, file('a'), 1, 1)).toBeNull()
    if (!(chunks instanceof Error)) expect(accessor.closed).toBe(1)
  })
})
