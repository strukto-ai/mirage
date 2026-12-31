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

import { bindCaller, currentCaller } from '../../context/session_context.ts'
import type { Stage } from '../../cache/staged/stage.ts'
import { describe, expect, it, vi } from 'vitest'
import type { Dispatcher } from './dispatcher.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import type { Handed } from '../../vfs/types.ts'
import { InvalidNameError } from '../../errors/types.ts'
import { ident } from '../../utils/stat_view.ts'
import { type FileStat, MountMode, PathSpec } from '../../types.ts'
import { Workspace } from '../workspace/workspace.ts'
import { HeldWrites } from './held_writes.ts'
import { SerialWrites } from './serial_writes.ts'

const ENC = new TextEncoder()

const DEC = new TextDecoder()

/** A store whose names are text, as an object store's are. */
class TextNames extends RAMVFS {
  override readonly byteNames = false
}

describe('a staged mount', () => {
  const staged = (): [Workspace, RAMVFS] => {
    const ram = new RAMVFS()
    return [new Workspace({ '/data': [ram, MountMode.WRITE] }, { write: 'staged' }), ram]
  }
  const unit = (ws: Workspace): [Stage, <T>(fn: () => Promise<T>) => Promise<T>] => {
    const stage = ws.registry.openStage()
    if (stage === null) throw new Error('no stage')
    return [stage, (fn) => bindCaller({ ...currentCaller(), stage }, fn)]
  }
  const text = (bytes: unknown): string => DEC.decode(bytes as Uint8Array)

  it('holds a unit writes, which the unit alone reads', async () => {
    const [ws] = staged()
    const [stage, inUnit] = unit(ws)
    try {
      await inUnit(() => ws.dispatch('write', '/data/a', [ENC.encode('held')]))
      await expect(ws.dispatch('read', '/data/a')).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await ws.dispatch('readdir', '/data')).toEqual([])
      const got = await inUnit(() => ws.dispatch('read', '/data/a'))
      const listing = await inUnit(() => ws.dispatch('readdir', '/data'))
      const row = (await inUnit(() => ws.dispatch('stat', '/data/a'))) as FileStat
      expect([text(got), listing, row.size]).toEqual(['held', ['/data/a'], 4])
      await ws.registry.writeOut(stage, currentCaller())
      expect(text(await ws.dispatch('read', '/data/a'))).toBe('held')
    } finally {
      await ws.close()
    }
  })

  it('keeps the bytes of two units appending to one file', async () => {
    // An append holds only what it adds, so it lands as an append: the later
    // landing keeps the earlier one's line instead of writing back the file as
    // it read it.
    const [ws] = staged()
    await ws.vfs.write('/data/log', '0\n')
    const [first, inFirst] = unit(ws)
    const [second, inSecond] = unit(ws)
    try {
      await inFirst(() => ws.dispatch('append', '/data/log', [ENC.encode('1\n')]))
      await inSecond(() => ws.dispatch('append', '/data/log', [ENC.encode('2\n')]))
      const seen = await inFirst(() => ws.dispatch('read', '/data/log'))
      const row = (await inFirst(() => ws.dispatch('stat', '/data/log'))) as FileStat
      expect([text(seen), row.size]).toEqual(['0\n1\n', 4])
      await ws.registry.writeOut(second, currentCaller())
      await ws.registry.writeOut(first, currentCaller())
      expect(text(await ws.vfs.read('/data/log'))).toBe('0\n2\n1\n')
    } finally {
      await ws.close()
    }
  })

  it('lands the held files a folder change touches first', async () => {
    const [ws] = staged()
    await ws.vfs.mkdir('/data/d')
    const [stage, inUnit] = unit(ws)
    try {
      await inUnit(() => ws.dispatch('write', '/data/d/f', [ENC.encode('x')]))
      await inUnit(() => ws.dispatch('write', '/data/g', [ENC.encode('y')]))
      await inUnit(() => ws.dispatch('rename', '/data/d', [PathSpec.fromStrPath('/data/e')]))
      expect(stage.files().map((held) => held.path.virtual)).toEqual(['/data/g'])
      expect(text(await ws.vfs.read('/data/e/f'))).toBe('x')
      expect(await ws.vfs.exists('/data/g')).toBe(false)
    } finally {
      await ws.close()
    }
  })

  it('refuses a held write as the store would refuse it', async () => {
    const [ws] = staged()
    await ws.vfs.mkdir('/data/d')
    await ws.vfs.write('/data/f', 'file')
    const [stage, inUnit] = unit(ws)
    try {
      const write = (path: string): Promise<unknown> =>
        inUnit(() => ws.dispatch('write', path, [ENC.encode('x')]))
      await expect(write('/data/d')).rejects.toMatchObject({ code: 'EISDIR' })
      await expect(write('/data/none/f')).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(write('/data/f/g')).rejects.toMatchObject({ code: 'ENOTDIR' })
      await expect(
        inUnit(() => ws.dispatch('truncate', '/data/gone', [0], { no_create: true })),
      ).rejects.toMatchObject({ code: 'ENOENT' })
      expect(stage.size).toBe(0)
    } finally {
      await ws.close()
    }
  })

  it('rewrites what the store holds as the syscall would', async () => {
    const [ws] = staged()
    await ws.vfs.write('/data/f', 'abcdef')
    const [stage, inUnit] = unit(ws)
    try {
      await inUnit(() => ws.dispatch('pwrite', '/data/f', [ENC.encode('XY'), 2]))
      await inUnit(() => ws.dispatch('truncate', '/data/f', [5]))
      await inUnit(() => ws.dispatch('append', '/data/f', [ENC.encode('!')]))
      await inUnit(() => ws.dispatch('create', '/data/f'))
      expect(text(await inUnit(() => ws.dispatch('read', '/data/f')))).toBe('abXYe!')
      expect(text(await ws.vfs.read('/data/f'))).toBe('abcdef')
      await ws.registry.writeOut(stage, currentCaller())
      expect(text(await ws.vfs.read('/data/f'))).toBe('abXYe!')
    } finally {
      await ws.close()
    }
  })

  it('has a store shortcut read give way to what a unit holds', async () => {
    // The store's own first_lines would answer from the bytes it has, not the
    // ones the unit holds, so it answers null and the caller reads.
    const [ws] = staged()
    await ws.vfs.write('/data/a', 'old\n')
    const [, inUnit] = unit(ws)
    try {
      await inUnit(() => ws.dispatch('write', '/data/a', [ENC.encode('1\n2\n')]))
      expect(await inUnit(() => ws.dispatch('first_lines', '/data/a', [1]))).toBeNull()
    } finally {
      await ws.close()
    }
  })

  it('lands a unit files in one batch on a store that takes one', async () => {
    const [ws, ram] = staged()
    const requests: string[][] = []
    const batchWrite = ram.batchWrite.bind(ram)
    ram.batchWrite = async (files) => {
      requests.push(files.map(([path]) => path.virtual))
      await batchWrite(files)
    }
    const [stage, inUnit] = unit(ws)
    try {
      for (const name of ['a', 'b', 'c'])
        await inUnit(() => ws.dispatch('write', `/data/${name}`, [ENC.encode('x')]))
      await ws.registry.writeOut(stage, currentCaller())
      expect(requests.map((request) => [...request].sort())).toEqual([
        ['/data/a', '/data/b', '/data/c'],
      ])
      expect((await ws.vfs.readdir('/data')).sort()).toEqual(['/data/a', '/data/b', '/data/c'])
    } finally {
      await ws.close()
    }
  })

  it('lands a write made after its unit ended at once', async () => {
    const [ws] = staged()
    const [stage, inUnit] = unit(ws)
    try {
      stage.close()
      await inUnit(() => ws.dispatch('write', '/data/late', [ENC.encode('z')]))
      expect(stage.size).toBe(0)
      expect(text(await ws.vfs.read('/data/late'))).toBe('z')
    } finally {
      await ws.close()
    }
  })

  it('keeps the bytes of two appends at once in one unit', async () => {
    // Each write of a held file builds on what the one before it left, however
    // the two interleave: the store's stat yields, as a remote one's does, so
    // the second starts before the first holds its bytes.
    const checks = HeldWrites.prototype as unknown as {
      holdable: (this: unknown, call: unknown, path: unknown) => Promise<unknown>
    }
    const holdable = checks.holdable
    const slow = vi.spyOn(checks, 'holdable').mockImplementation(async function (
      this: unknown,
      call,
      path,
    ) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      return holdable.call(this, call, path)
    })
    const [ws] = staged()
    const [, inUnit] = unit(ws)
    try {
      await inUnit(() =>
        Promise.all([
          ws.dispatch('append', '/data/log', [ENC.encode('1\n')]),
          ws.dispatch('append', '/data/log', [ENC.encode('2\n')]),
        ]),
      )
      const got = text(await inUnit(() => ws.dispatch('read', '/data/log')))
      expect(got.split('\n').filter(Boolean).sort()).toEqual(['1', '2'])
    } finally {
      slow.mockRestore()
      await ws.close()
    }
  })

  it('refuses a held write at a negative offset with EINVAL', async () => {
    // The store refuses it, so the stage does too, rather than cut bytes from
    // the end.
    const [ws] = staged()
    await ws.vfs.write('/data/f', 'abcdef')
    const [stage, inUnit] = unit(ws)
    try {
      await expect(
        inUnit(() => ws.dispatch('pwrite', '/data/f', [ENC.encode('XY'), -2])),
      ).rejects.toMatchObject({ code: 'EINVAL' })
      await expect(inUnit(() => ws.dispatch('truncate', '/data/f', [-1]))).rejects.toMatchObject({
        code: 'EINVAL',
      })
      expect(stage.size).toBe(0)
    } finally {
      await ws.close()
    }
  })

  it('stats a held file through the namespace', async () => {
    // A held file's stat gains what a stored one's does: the attributes the
    // namespace keeps for it and its mount's device.
    const [ws] = staged()
    await ws.vfs.write('/data/f', 'abc')
    await ws.namespace.setAttrs('/data/f', { uid: 4242 })
    const [, inUnit] = unit(ws)
    try {
      await inUnit(() => ws.dispatch('write', '/data/f', [ENC.encode('held!')]))
      const row = (await inUnit(() => ws.dispatch('stat', '/data/f'))) as FileStat
      expect([row.size, row.uid, row.dev]).toEqual([5, 4242, ident('/data/')])
    } finally {
      await ws.close()
    }
  })

  it('reads a streamed write before it waits on its file', async () => {
    // An append the stream makes to the same file goes first, not into a wait
    // on the write that pulls it.
    const [ws] = staged()
    const [, inUnit] = unit(ws)
    const body = async function* (): AsyncIterable<Uint8Array> {
      await ws.dispatch('append', '/data/f', [ENC.encode('inner\n')])
      yield ENC.encode('outer\n')
    }
    try {
      let timer: ReturnType<typeof setTimeout> | undefined
      const hung = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('the write waited on itself'))
        }, 5000)
      })
      try {
        await Promise.race([inUnit(() => ws.dispatch('append', '/data/f', [body()])), hung])
      } finally {
        clearTimeout(timer)
      }
      expect(text(await inUnit(() => ws.dispatch('read', '/data/f')))).toBe('inner\nouter\n')
    } finally {
      await ws.close()
    }
  })

  it.each([
    ['sized', true],
    ['unsized', false],
  ])('counts the stored file for a pwrite after an append (%s)', async (_, sized) => {
    // A unit that only appended holds the bytes it added, not the file: the
    // store's file counts too, so a pwrite past the room is refused before its
    // rewrite is made, from the store's size or, when the store answers none,
    // from the bytes read.
    const checks = HeldWrites.prototype as unknown as {
      storedStat: (this: unknown, mount: unknown, path: unknown) => Promise<FileStat | null>
    }
    const storedStat = checks.storedStat
    const unsized = vi.spyOn(checks, 'storedStat').mockImplementation(async function (
      this: unknown,
      mount,
      path,
    ) {
      const row = await storedStat.call(this, mount, path)
      return sized || row === null ? row : row.with({ size: null })
    })
    const reads = HeldWrites.prototype as unknown as {
      rewriteBase: (
        this: unknown,
        held: unknown,
        row: unknown,
        mount: unknown,
        path: PathSpec,
        ...rest: unknown[]
      ) => Promise<Uint8Array>
    }
    const rewriteBase = reads.rewriteBase
    const read: string[] = []
    const reading = vi.spyOn(reads, 'rewriteBase').mockImplementation(async function (
      this: unknown,
      held,
      row,
      mount,
      path,
      ...rest
    ) {
      read.push(path.virtual)
      return rewriteBase.call(this, held, row, mount, path, ...rest)
    })
    const ws = new Workspace(
      { '/data': [new RAMVFS(), MountMode.WRITE] },
      { write: 'staged', cache: { limit: 0, stagedLimit: 8 } },
    )
    await ws.vfs.write('/data/f', '01234567')
    const [stage, inUnit] = unit(ws)
    try {
      await inUnit(() => ws.dispatch('append', '/data/f', [ENC.encode('a')]))
      read.length = 0
      const hold = vi.spyOn(stage, 'hold')
      await expect(
        inUnit(() => ws.dispatch('pwrite', '/data/f', [ENC.encode('X'), 0])),
      ).rejects.toMatchObject({ code: 'EDQUOT' })
      expect(hold).not.toHaveBeenCalled()
      expect(read).toEqual(sized ? [] : ['/data/f'])
      const held = stage.held('/data/f')
      expect([text(held?.data), held?.appended]).toEqual(['a', true])
    } finally {
      reading.mockRestore()
      unsized.mockRestore()
      await ws.close()
    }
  })

  it('reads a file of no size only up to the room for a rewrite', async () => {
    // The store answers no size, so the file is read, but no further than the
    // room: past it the pwrite is EDQUOT, the rest never pulled.
    let pulled = 0
    class DrippedRAM extends RAMVFS {
      override read(
        path: PathSpec,
        handed?: Handed,
        offset = 0,
        size: number | null = null,
      ): AsyncIterable<Uint8Array> {
        const source = super.read(path, handed, offset, size)
        return (async function* () {
          const data: unknown = await source
          const chunks: Uint8Array[] = []
          if (data instanceof Uint8Array) chunks.push(data)
          else for await (const chunk of data as AsyncIterable<Uint8Array>) chunks.push(chunk)
          for (const chunk of chunks) {
            for (const byte of chunk) {
              pulled += 1
              yield new Uint8Array([byte])
            }
          }
        })()
      }
    }
    const vfs = new DrippedRAM()
    vfs.store.files.set('/f', new Uint8Array(64).fill(120))
    const checks = HeldWrites.prototype as unknown as {
      storedStat: (this: unknown, mount: unknown, path: unknown) => Promise<FileStat | null>
    }
    const storedStat = checks.storedStat
    const unsized = vi.spyOn(checks, 'storedStat').mockImplementation(async function (
      this: unknown,
      mount,
      path,
    ) {
      const row = await storedStat.call(this, mount, path)
      return row === null ? row : row.with({ size: null })
    })
    const ws = new Workspace(
      { '/data': [vfs, MountMode.WRITE] },
      { write: 'staged', cache: { limit: 0, stagedLimit: 8 } },
    )
    const [, inUnit] = unit(ws)
    try {
      await inUnit(() => ws.dispatch('append', '/data/f', [ENC.encode('a')]))
      pulled = 0
      await expect(
        inUnit(() => ws.dispatch('pwrite', '/data/f', [ENC.encode('X'), 0])),
      ).rejects.toMatchObject({ code: 'EDQUOT' })
      expect(pulled).toBeLessThanOrEqual(9)
    } finally {
      unsized.mockRestore()
      await ws.close()
    }
  })

  it('lands a held append once for changes at once', async () => {
    // Two changes that touch a held append land it once, and an append made
    // while it lands builds on what the landing left: the file is held for
    // the landing from the moment it is chosen.
    const backend = SerialWrites.prototype as unknown as {
      run: (this: unknown, call: { namesHeld?: boolean }, ...rest: unknown[]) => Promise<unknown>
    }
    const runs = backend.run
    let landed!: () => void
    const landing = new Promise<void>((resolve) => {
      landed = resolve
    })
    const slow = vi.spyOn(backend, 'run').mockImplementation(async function (
      this: unknown,
      call,
      ...rest
    ) {
      if (call.namesHeld === true) {
        landed()
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      return runs.call(this, call, ...rest)
    })
    const [ws] = staged()
    const [stage, inUnit] = unit(ws)
    try {
      await inUnit(() => ws.dispatch('append', '/data/log', [ENC.encode('x\n')]))
      const touches = [0, 1].map(() => inUnit(() => ws.dispatch('setattr', '/data/log')))
      await landing
      await inUnit(() => ws.dispatch('append', '/data/log', [ENC.encode('y\n')]))
      await Promise.all(touches)
      slow.mockRestore()
      await ws.registry.writeOut(stage, currentCaller())
      expect(text(await ws.dispatch('read', '/data/log'))).toBe('x\ny\n')
    } finally {
      slow.mockRestore()
      await ws.close()
    }
  })

  it('keeps each chunk of a streamed write as it came', async () => {
    // A producer that reuses its buffer does not change what is held.
    const [ws] = staged()
    const [, inUnit] = unit(ws)
    const buffer = ENC.encode('A')
    const body = async function* (): AsyncIterable<Uint8Array> {
      await Promise.resolve()
      yield buffer
      buffer.set(ENC.encode('B'))
      yield buffer
    }
    try {
      await inUnit(() => ws.dispatch('write', '/data/a', [body()]))
      expect(text(await inUnit(() => ws.dispatch('read', '/data/a')))).toBe('AB')
    } finally {
      await ws.close()
    }
  })

  it('lands at once a streamed write its unit outlived', async () => {
    // The unit ended while the stream was read: the write is late, so it
    // lands at once and holds nothing in the ended unit.
    const [ws] = staged()
    const [stage, inUnit] = unit(ws)
    let pulled!: () => void
    const reached = new Promise<void>((resolve) => {
      pulled = resolve
    })
    let open!: () => void
    const gate = new Promise<void>((resolve) => {
      open = resolve
    })
    const body = async function* (): AsyncIterable<Uint8Array> {
      yield ENC.encode('a')
      pulled()
      await gate
      yield ENC.encode('b')
    }
    try {
      const writing = inUnit(() => ws.dispatch('write', '/data/a', [body()]))
      await reached
      stage.close()
      await ws.registry.writeOut(stage, currentCaller())
      open()
      await writing
      expect([text(await ws.dispatch('read', '/data/a')), stage.size]).toEqual(['ab', 0])
    } finally {
      open()
      await ws.close()
    }
  })

  it('writes a held file once for two landings of it', async () => {
    // Under its name a landing writes only a file the stage still holds, and
    // gives it up before the name, so the second finds it gone.
    const [ws] = staged()
    const [stage, inUnit] = unit(ws)
    try {
      await inUnit(() => ws.dispatch('append', '/data/log', [ENC.encode('x\n')]))
      const files = stage.files()
      const { dispatcher } = ws as unknown as { dispatcher: Dispatcher }
      await Promise.all([
        dispatcher.heldWrites.writeOut(stage, currentCaller(), files),
        dispatcher.heldWrites.writeOut(stage, currentCaller(), files),
      ])
      expect(text(await ws.dispatch('read', '/data/log'))).toBe('x\n')
    } finally {
      await ws.close()
    }
  })

  it('notes each file a landing writes', async () => {
    // A read-ahead batch built after the write was held still holds the
    // store's old bytes; the landing's note keeps it from handing them out.
    const [ws] = staged()
    const [stage, inUnit] = unit(ws)
    try {
      await inUnit(() => ws.dispatch('write', '/data/a', [ENC.encode('new')]))
      const changes = ws.registry.changes
      const count = changes.count
      expect(changes.reachedSince(count, ['/data/a'])).toBe(false)
      await ws.registry.writeOut(stage, currentCaller())
      expect(changes.reachedSince(count, ['/data/a'])).toBe(true)
    } finally {
      await ws.close()
    }
  })

  it('lands a held file only on the mount that held it', async () => {
    // The prefix was mounted again on another backend after the write was
    // held: the write was admitted for the first one, so it lands nowhere.
    const [ws] = staged()
    const [stage, inUnit] = unit(ws)
    const replacement = new RAMVFS()
    try {
      await inUnit(() => ws.dispatch('write', '/data/a', [ENC.encode('held')]))
      await ws.unmount('/data')
      ws.addMount('/data', replacement, MountMode.WRITE, undefined, null, undefined, 'staged')
      await expect(ws.registry.writeOut(stage, currentCaller())).rejects.toMatchObject({
        code: 'ENOENT',
      })
      expect(replacement.store.files.size).toBe(0)
    } finally {
      await ws.close()
    }
  })

  it('holds a copy of the bytes a caller writes', async () => {
    // A caller that reuses its array for the next write does not change what
    // the unit holds.
    const [ws] = staged()
    const [, inUnit] = unit(ws)
    try {
      const buffer = ENC.encode('one')
      await inUnit(() => ws.dispatch('write', '/data/a', [buffer]))
      buffer.set(ENC.encode('two'))
      expect(text(await inUnit(() => ws.dispatch('read', '/data/a')))).toBe('one')
      const node = Buffer.from('one')
      await inUnit(() => ws.dispatch('write', '/data/b', [node]))
      node.write('two')
      expect(text(await inUnit(() => ws.dispatch('read', '/data/b')))).toBe('one')
    } finally {
      await ws.close()
    }
  })

  it('refuses a name its store cannot hold as the unit writes it', async () => {
    const ws = new Workspace({ '/data': [new TextNames(), MountMode.WRITE] }, { write: 'staged' })
    const [stage, inUnit] = unit(ws)
    const write = (path: string): Promise<unknown> =>
      inUnit(() => ws.dispatch('write', path, [ENC.encode('x')]))
    try {
      await expect(write('/data/n\udcff')).rejects.toBeInstanceOf(InvalidNameError)
      await expect(write('/data/d\udcff/n')).rejects.toMatchObject({ code: 'ENOENT' })
      await write('/data/a')
      await ws.registry.writeOut(stage, currentCaller())
      expect(await ws.vfs.readdir('/data')).toEqual(['/data/a'])
    } finally {
      await ws.close()
    }
  })

  it('lists the held files under the link it lists', async () => {
    const [ws] = staged()
    await ws.vfs.mkdir('/data/sub')
    await ws.vfs.write('/data/sub/old', 'o')
    await ws.vfs.symlink('/data/link', '/data/sub')
    const [, inUnit] = unit(ws)
    try {
      await inUnit(() => ws.dispatch('write', '/data/sub/new', [ENC.encode('n')]))
      const listing = (await inUnit(() => ws.dispatch('readdir', '/data/link'))) as string[]
      expect([...listing].sort()).toEqual(['/data/link/new', '/data/link/old'])
      const direct = (await inUnit(() => ws.dispatch('readdir', '/data/sub'))) as string[]
      expect([...direct].sort()).toEqual(['/data/sub/new', '/data/sub/old'])
    } finally {
      await ws.close()
    }
  })

  it('answers no copy of its store', async () => {
    // cp then reads and writes, and the write is held like any other.
    const [ws] = staged()
    try {
      const mount = ws.registry.mountFor('/data/x')
      expect(mount.calls.has('copy') || mount.calls.has('dir_copy')).toBe(false)
      expect(mount.calls.has('write')).toBe(true)
    } finally {
      await ws.close()
    }
  })
})

it('keeps a name its store cannot hold out of a batch of writes', async () => {
  // One file of the copy is refused by itself and the others still land.
  const ws = new Workspace({ '/r': new RAMVFS(), '/t': new TextNames() }, { mode: MountMode.EXEC })
  try {
    const io = await ws.shell("mkdir /r/d; cd /r/d; touch a $'n\\xff' z; cp -r /r/d /t/d; ls /t/d")
    expect(io.stdoutText).toBe('a\nz\n')
    expect(Buffer.from(io.stderr).toString('latin1')).toBe(
      "cp: cannot create regular file '/t/d/n\xff': Invalid argument\n",
    )
  } finally {
    await ws.close()
  }
})
