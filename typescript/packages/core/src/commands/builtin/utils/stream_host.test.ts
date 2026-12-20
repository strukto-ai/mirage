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

import { describe, expect, it } from 'vitest'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { enotsup } from '../../../errors/fs.ts'
import { SharedInput } from '../../../io/async_line_iterator.ts'
import { CHUNK_SIZE } from '../../../io/cooperative.ts'
import { MemoryExhausted } from '../../../io/errors.ts'
import { MemoryBudget, runWithMemory } from '../../../io/memory.ts'
import { IOResult, materialize, type ByteSource } from '../../../io/types.ts'
import { FileStat, FileType, MountMode, PathSpec } from '../../../types.ts'
import { concat } from '../../../utils/bytes.ts'
import { stripSlash } from '../../../utils/slash.ts'
import type { Context } from '../../config.ts'
import { Files } from '../../../workspace/files.ts'
import { StreamHost } from './stream_host.ts'

const ENC = new TextEncoder()

function spec(path: string): PathSpec {
  return new PathSpec({ vfsPath: stripSlash(path), virtual: path, directory: path, resolved: true })
}

async function* parts(...chunks: string[]): AsyncIterable<Uint8Array> {
  for (const chunk of chunks) {
    await Promise.resolve()
    yield ENC.encode(chunk)
  }
}

function host(
  files: Record<string, string>,
  stdin: AsyncIterable<Uint8Array> | null = null,
): StreamHost {
  async function* stream(p: PathSpec): AsyncIterable<Uint8Array> {
    await Promise.resolve()
    const content = files[p.virtual]
    if (content === undefined) throw Object.assign(new Error(p.virtual), { code: 'ENOENT' })
    yield ENC.encode(content)
  }
  const ctx = { stdin, flags: {}, cwd: PathSpec.fromStrPath('/') } as unknown as Context
  return new StreamHost([spec('/a.txt')], stream, ctx)
}

describe('StreamHost', () => {
  it('asks whether an object fits the workspace', async () => {
    const h = host({})
    const ask = (size: number) => () => h.serve({ op: 'memory', size }, new Uint8Array())
    const budget = new MemoryBudget(10, () => 4)
    expect(await runWithMemory(budget, ask(6))).toEqual({ reply: {} })
    await expect(runWithMemory(budget, ask(7))).rejects.toBeInstanceOf(MemoryExhausted)
  })

  it('hands the plan over a batch at a time, making each member as it goes', async () => {
    const h = host({})
    let made = 0
    h.plan(function* () {
      for (let i = 0; i < 1500; i++) {
        made += 1
        yield i
      }
    })
    expect(made).toBe(0)
    const ask = async (start: boolean): Promise<[unknown, number[]]> => {
      const served = await h.serve({ op: 'members', start }, new Uint8Array())
      return [
        served.reply,
        JSON.parse(new TextDecoder().decode(served.data as Uint8Array)) as number[],
      ]
    }
    const [first, batch] = await ask(true)
    expect(first).toEqual({ end: false })
    expect([batch.length, made]).toEqual([1024, 1024])
    const [last, rest] = await ask(false)
    expect(last).toEqual({ end: true })
    expect([rest[0], rest.length]).toEqual([1024, 476])
    expect(await ask(false)).toEqual([{ end: true }, []])
    const [again, over] = await ask(true)
    expect([again, over[0], made]).toEqual([{ end: false }, 0, 2524])
  })

  it('refuses to hand over a plan the command never gave', async () => {
    const asked = host({}).serve({ op: 'members', start: true }, new Uint8Array())
    await expect(asked).rejects.toThrow('never gave')
  })

  it('lets go of a plan the stream left unfinished when it closes', async () => {
    const h = host({})
    let released = false
    h.plan(async function* () {
      try {
        for (let i = 0; i < 1500; i++) yield await Promise.resolve(i)
      } finally {
        released = true
      }
    })
    await h.serve({ op: 'members', start: true }, new Uint8Array())
    await h.close()
    expect(released).toBe(true)
  })

  it('reads an operand as typed through the mount', async () => {
    const h = host({ '/a.txt': 'one\n' })
    const first = await h.serve({ op: 'read', fd: 1, path: '/a.txt', operand: 1 }, new Uint8Array())
    expect(first).toEqual({ reply: {}, data: ENC.encode('one\n') })
    expect((await h.serve({ op: 'read', fd: 1 }, new Uint8Array())).reply).toEqual({ end: true })
    const gathered = { op: 'read', fd: 1, path: '/a.txt', operand: 1, least: 8 }
    const whole = await h.serve(gathered, new Uint8Array())
    expect(whole).toEqual({ reply: { end: true }, data: ENC.encode('one\n') })
    const missing = await h.serve({ op: 'read', fd: 2, path: '/b.txt' }, new Uint8Array())
    expect(missing.reply).toEqual({ error: 'No such file or directory', errno: 'ENOENT' })
  })

  it.each([4, 5])('keeps gathered reads in parts with a minimum of %i bytes', async (least) => {
    const h = host({}, parts('ab', 'cd'))
    const read = { op: 'read', fd: 1, path: '-', least }
    const served = await h.serve(read, new Uint8Array())
    expect(served.reply).toEqual(least > 4 ? { end: true } : {})
    expect(served.data).toEqual([ENC.encode('ab'), ENC.encode('cd')])
    await h.close()
  })

  it.each([256, 513])('packs %i tiny fragments without reading ahead', async (count) => {
    const rows = Array.from({ length: count }, (_, i) => String.fromCharCode(65 + (i % 26)))
    const h = host({}, parts(...rows.flatMap((row) => [row, '']), 'tail'))
    try {
      const read = { op: 'read', fd: 1, path: '-', least: count }
      const { data, reply } = await h.serve(read, new Uint8Array())
      const chunks = data instanceof Uint8Array ? [data] : (data ?? [])
      expect(chunks.length).toBeLessThanOrEqual(3)
      expect(concat(chunks)).toEqual(ENC.encode(rows.join('')))
      expect(reply).toEqual({})
      expect((await h.serve({ op: 'read', fd: 1 }, new Uint8Array())).data).toEqual(
        ENC.encode('tail'),
      )
    } finally {
      await h.close()
    }
  })

  it('reads a name standing in for an operand as the operand is read', async () => {
    // Outside a workspace only the operand's reader can serve a name.
    const h = host({ '/a.txt.zip': 'stored\n' })
    const named = await h.serve({ op: 'read', fd: 1, path: '/a.txt.zip' }, new Uint8Array())
    expect(named.reply).toEqual({ error: 'No such file or directory', errno: 'ENOENT' })
    const read = { op: 'read', fd: 2, path: '/a.txt.zip', as_operand: true }
    expect(await h.serve(read, new Uint8Array())).toEqual({
      reply: {},
      data: ENC.encode('stored\n'),
    })
  })

  it('shares one stdin cursor between readers', async () => {
    const h = host({}, parts('p\n', 'q\n'))
    const first = await h.serve({ op: 'read', fd: 1, path: '-' }, new Uint8Array())
    const second = await h.serve({ op: 'read', fd: 2, path: '/dev/stdin' }, new Uint8Array())
    expect([first.data, second.data]).toEqual([ENC.encode('p\n'), ENC.encode('q\n')])
  })

  it('sends a spool to the output once', async () => {
    const h = host({})
    await h.serve({ op: 'spool', fd: 3 }, ENC.encode('held'))
    const served = await h.serve({ op: 'emit', fd: 3 }, new Uint8Array())
    expect(await materialize(served.output ?? null)).toEqual(ENC.encode('held'))
    expect((await h.serve({ op: 'emit', fd: 3 }, new Uint8Array())).output).toBeNull()
  })

  it('lands a replacement whole once flushed', async () => {
    const files = new Map<string, Uint8Array>([['/out', ENC.encode('old')]])
    const dispatch = async (
      op: string,
      p: PathSpec,
      args: readonly unknown[] = [],
    ): Promise<[unknown, IOResult]> => {
      if (p.virtual === '/ro') throw Object.assign(new Error('/ro'), { code: 'EACCES' })
      const body = await materialize((args[0] ?? new Uint8Array()) as ByteSource)
      const kept = op === 'append' ? (files.get(p.virtual) ?? new Uint8Array()) : new Uint8Array()
      files.set(p.virtual, new Uint8Array([...kept, ...body]))
      return [null, new IOResult()]
    }
    const ctx = {
      stdin: null,
      flags: {},
      cwd: PathSpec.fromStrPath('/'),
      vfs: new Files(dispatch, null, null, { logOps: false }),
    } as unknown as Context
    const h = new StreamHost([], () => parts(), ctx)
    await h.serve({ op: 'write', path: '/out', atomic: true }, ENC.encode('new '))
    await h.serve({ op: 'spool', fd: 4 }, ENC.encode('tail'))
    await h.serve({ op: 'write', path: '/out', append: true, spool: 4 }, new Uint8Array())
    expect(files.get('/out')).toEqual(ENC.encode('old'))
    expect((await h.serve({ op: 'flush', path: '/out' }, new Uint8Array())).reply).toEqual({})
    expect(files.get('/out')).toEqual(ENC.encode('new tail'))
    const refused = await h.serve({ op: 'write', path: '/ro', atomic: true }, new Uint8Array())
    expect(refused.reply).toEqual({ error: 'Permission denied', errno: 'EACCES' })
    expect((await h.serve({ op: 'flush' }, new Uint8Array())).reply).toEqual({})
    await h.close()
  })

  it('reads a file a script names, never stdin', async () => {
    const h = host({}, parts('p\n'))
    const read = await h.serve({ op: 'read', fd: 1, path: '-', file: true }, new Uint8Array())
    expect(read.reply).toEqual({ error: 'No such file or directory', errno: 'ENOENT' })
  })

  it('lets a stalled read lose to the abort', async () => {
    const controller = new AbortController()
    const stalled = (): AsyncIterable<Uint8Array> => ({
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<Uint8Array>>(() => undefined),
      }),
    })
    const ctx = {
      stdin: null,
      flags: {},
      cwd: PathSpec.fromStrPath('/'),
      signal: controller.signal,
    } as unknown as Context
    const h = new StreamHost([spec('/a.txt')], stalled, ctx)
    const pending = h.serve({ op: 'read', fd: 1, path: '/a.txt', operand: 1 }, new Uint8Array())
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await h.close()
  })

  it.each([
    [true, false, 'left', 'left|tail'],
    [false, true, 'left', 'left|tail'],
    [false, false, 'left', ''],
    [true, false, '', '|tail'],
  ])(
    'gives stdin back what the stream left (unbuffered %s, seekable %s, left %j)',
    async (unbuffered, seekable, left, rest) => {
      // A buffer an earlier reader left comes whole, longer than a piece:
      // the piece goes to the stream, and what it hands back comes before
      // the rest of that buffer, even when the stream itself left nothing.
      const shared = new SharedInput(parts(), null, seekable)
      shared.lines.unread(ENC.encode('x'.repeat(CHUNK_SIZE) + '|tail'))
      const ctx = { stdin: shared, flags: {}, cwd: PathSpec.fromStrPath('/') } as unknown as Context
      const h = new StreamHost(
        [],
        () => parts(),
        ctx,
        true,
        '',
        () => true,
        unbuffered,
      )
      const first = await h.serve({ op: 'read', fd: 1, path: '-' }, new Uint8Array())
      expect(first.data).toEqual(ENC.encode('x'.repeat(CHUNK_SIZE)))
      expect((await h.serve({ op: 'unread' }, ENC.encode(left))).reply).toEqual({})
      expect(new TextDecoder().decode(await materialize(shared))).toBe(rest)
    },
  )

  it('lands a kept copy as a rename would put it', async () => {
    const files = new Map<string, Uint8Array>([
      ['/f', ENC.encode('body')],
      ['/f.bak', ENC.encode('old')],
    ])
    const modes = new Map<string, number>([['/f', 0o640]])
    const calls: string[] = []
    const dispatch = async (
      op: string,
      p: PathSpec,
      args: readonly unknown[] = [],
      kwargs: Record<string, unknown> = {},
    ): Promise<[unknown, IOResult]> => {
      calls.push(`${op} ${p.virtual}`)
      if (op === 'stat' && p.virtual === '/d') {
        return [new FileStat({ name: 'd', type: FileType.DIRECTORY }), new IOResult()]
      }
      if (op === 'stat' && files.has(p.virtual)) {
        const mode = modes.get(p.virtual) ?? null
        return [new FileStat({ name: 'f', type: FileType.FILE, mode }), new IOResult()]
      }
      if (op === 'stat') throw Object.assign(new Error(p.virtual), { code: 'ENOENT' })
      if (op === 'copy') throw enotsup('ram', op, p)
      if (op === 'read') return [files.get(p.virtual), new IOResult()]
      if (op === 'write') files.set(p.virtual, await materialize(args[0] as ByteSource))
      if (op === 'unlink') files.delete(p.virtual)
      if (op === 'setattr') modes.set(p.virtual, kwargs.mode as number)
      return [null, new IOResult()]
    }
    const ctx = {
      stdin: null,
      flags: {},
      cwd: PathSpec.fromStrPath('/'),
      vfs: new Files(dispatch, null, null, { logOps: false }),
    } as unknown as Context
    const h = new StreamHost([], () => parts(), ctx)
    const kept = await h.serve({ op: 'copy', path: '/f', to: '/f.bak' }, new Uint8Array())
    expect(kept.reply).toEqual({})
    // The store cannot copy, so the bytes stream through in place of the
    // file standing there, its mode kept.
    expect([files.get('/f.bak'), modes.get('/f.bak')]).toEqual([ENC.encode('body'), 0o640])
    expect(calls).toContain('unlink /f.bak')
    const none = await h.serve({ op: 'copy', path: '/none', to: '/f.bak' }, new Uint8Array())
    expect(none.reply).toEqual({ error: 'No such file or directory', errno: 'ENOENT' })
    expect(files.get('/f.bak')).toEqual(ENC.encode('body'))
    const onto = await h.serve({ op: 'copy', path: '/f', to: '/d' }, new Uint8Array())
    expect(onto.reply).toEqual({ error: 'Is a directory', errno: 'EISDIR' })
    const missing = await h.serve({ op: 'readlink', path: '/none' }, new Uint8Array())
    expect(missing.reply).toEqual({ error: 'No such file or directory', errno: 'ENOENT' })
    expect((await h.serve({ op: 'readlink', path: '/f' }, new Uint8Array())).reply).toEqual({})
  })

  it('removes at close a scratch file the stream left, never one it moved', async () => {
    const files = new Map<string, string>([
      ['/out/ziA', 'partial'],
      ['/out/ziB', 'done'],
      ['/out/ziD', 'held'],
    ])
    // The store refuses the first unlink of ziD, as a busy file is refused.
    const refused = new Set(['/out/ziD'])
    const calls: string[] = []
    const dispatch = (
      op: string,
      p: PathSpec,
      args: readonly unknown[] = [],
    ): Promise<[unknown, IOResult]> => {
      calls.push(`${op} ${p.virtual}`)
      if (op === 'unlink' && refused.delete(p.virtual))
        return Promise.reject(Object.assign(new Error(p.virtual), { code: 'EACCES' }))
      if (op === 'unlink' && !files.delete(p.virtual))
        return Promise.reject(Object.assign(new Error(p.virtual), { code: 'ENOENT' }))
      if (op === 'rename') {
        files.set((args[0] as PathSpec).virtual, files.get(p.virtual) ?? '')
        files.delete(p.virtual)
      }
      return Promise.resolve([null, new IOResult()])
    }
    const ctx = {
      stdin: null,
      flags: {},
      cwd: PathSpec.fromStrPath('/'),
      vfs: new Files(dispatch, null, null, { logOps: false }),
    } as unknown as Context
    const h = new StreamHost([], () => parts(), ctx)
    for (const path of ['/out/ziA', '/out/ziB', '/out/ziC', '/out/ziD', '/out/ziE']) {
      expect((await h.serve({ op: 'scratch', path }, new Uint8Array())).reply).toEqual({})
    }
    await h.serve({ op: 'rename', path: '/out/ziB', to: '/out/z.zip' }, new Uint8Array())
    await h.serve({ op: 'unlink', path: '/out/ziC' }, new Uint8Array())
    const busy = await h.serve({ op: 'unlink', path: '/out/ziD' }, new Uint8Array())
    expect(busy.reply.errno).toBe('EACCES')
    await h.close()
    expect([...files]).toEqual([['/out/z.zip', 'done']])
    expect(calls.filter((call) => call.startsWith('unlink'))).toEqual([
      'unlink /out/ziC',
      'unlink /out/ziD',
      'unlink /out/ziA',
      'unlink /out/ziD',
      'unlink /out/ziE',
    ])
    const bare = host({})
    await bare.serve({ op: 'scratch', path: '/out/ziF' }, new Uint8Array())
    await bare.close()
  })

  it('makes a link only where nothing stands', async () => {
    const links = new Map<string, unknown>()
    const dispatch = async (
      op: string,
      p: PathSpec,
      _args: readonly unknown[] = [],
      kwargs: Record<string, unknown> = {},
    ): Promise<[unknown, IOResult]> => {
      await Promise.resolve()
      if (op === 'stat' && p.virtual !== '/f') {
        const code = p.virtual === '/locked' ? 'EACCES' : 'ENOENT'
        throw Object.assign(new Error(p.virtual), { code })
      }
      if (op === 'symlink') links.set(p.virtual, kwargs.target)
      return [null, new IOResult()]
    }
    const ctx = {
      stdin: null,
      flags: {},
      cwd: PathSpec.fromStrPath('/'),
      vfs: new Files(dispatch, null, null, { logOps: false }),
    } as unknown as Context
    const h = new StreamHost([], () => parts(), ctx)
    const ask = async (path: string) =>
      (await h.serve({ op: 'symlink', path, target: '../a' }, new Uint8Array())).reply
    expect(await ask('/new')).toEqual({})
    expect(await ask('/f')).toEqual({ error: 'File exists', errno: 'EEXIST' })
    expect(await ask('/locked')).toEqual({ error: 'Permission denied', errno: 'EACCES' })
    expect([...links]).toEqual([['/new', '../a']])
  })

  it('opens a file a skip passes whole', async () => {
    const asked: [string, number | undefined, number | null | undefined][] = []
    async function* stream(
      p: PathSpec,
      offset?: number,
      size?: number | null,
    ): AsyncIterable<Uint8Array> {
      await Promise.resolve()
      asked.push([p.virtual, offset, size])
      if (p.virtual === '/locked') throw Object.assign(new Error(p.virtual), { code: 'EACCES' })
      yield ENC.encode('x')
    }
    const ctx = { stdin: null, flags: {}, cwd: PathSpec.fromStrPath('/') } as unknown as Context
    const h = new StreamHost(
      [spec('/a'), spec('/locked')],
      stream,
      ctx,
      true,
      'od',
      () => true,
      false,
      () => Promise.resolve(1024),
    )
    const none = new Uint8Array()
    const whole = await h.serve({ op: 'read', fd: 1, path: '/a', operand: 1, skip: 1 << 20 }, none)
    expect(whole.reply).toEqual({ skipped: 1024, size: 1024, end: true })
    expect(asked).toEqual([['/a', 0, 1]])
    const locked = await h.serve(
      { op: 'read', fd: 2, path: '/locked', operand: 2, skip: 1 << 20 },
      none,
    )
    expect(locked.reply.errno).toBe('EACCES')
    expect(locked.reply).not.toHaveProperty('skipped')
  })

  it('refuses what needs a workspace outside one', async () => {
    const h = host({})
    const write = await h.serve({ op: 'write', path: 'out', append: false }, ENC.encode('x'))
    expect(write.reply).toEqual({ fatal: 'file output requires a workspace' })
    const run = await h.serve({ op: 'run', command: 'ls' }, new Uint8Array())
    expect(run.reply).toEqual({ fatal: 'running a command requires a workspace' })
    await h.close()
  })

  it('reads times on the session wall clock', async () => {
    const ctx = {
      stdin: null,
      flags: {},
      cwd: PathSpec.fromStrPath('/'),
      env: { TZ: 'Asia/Tokyo' },
    } as unknown as Context
    const h = new StreamHost([], () => parts(), ctx)
    const walls = await h.serve({ op: 'walls', times: [1_000_000_000] }, new Uint8Array())
    expect(walls.reply).toEqual({ walls: [1_000_032_400] })
  })

  it('stats a time and reaches the mount for a mode or an rmdir', async () => {
    const calls: string[] = []
    const modes = new Map<string, number>()
    const dispatch = async (
      op: string,
      p: PathSpec,
      _args: readonly unknown[] = [],
      kwargs: Record<string, unknown> = {},
    ): Promise<[unknown, IOResult]> => {
      await Promise.resolve()
      calls.push(`${op} ${p.virtual}`)
      if (op === 'stat') {
        const modified = '2001-09-09T01:46:40+00:00'
        const row = new FileStat({
          name: 'f',
          type: FileType.FILE,
          modified,
          mode: 0o750,
          size: p.virtual === '/unsized' ? null : 7,
        })
        return [row, new IOResult()]
      }
      if (op === 'setattr') modes.set(p.virtual, kwargs.mode as number)
      return [null, new IOResult()]
    }
    const ctx = {
      stdin: null,
      flags: {},
      cwd: PathSpec.fromStrPath('/'),
      vfs: new Files(dispatch, null, null, { logOps: false }),
    } as unknown as Context
    const h = new StreamHost([], () => parts(), ctx)
    const stat = await h.serve({ op: 'stat', path: '/f' }, new Uint8Array())
    expect(stat.reply).toEqual({
      kind: 'file',
      mode: 0o750,
      length: 7,
      mtime: 1_000_000_000,
      wall: 1_000_000_000,
    })
    const unsized = await h.serve({ op: 'stat', path: '/unsized' }, new Uint8Array())
    expect(unsized.reply).not.toHaveProperty('length')
    const chmod = await h.serve({ op: 'chmod', path: '/f', mode: 416 }, new Uint8Array())
    expect(chmod.reply).toEqual({})
    expect(modes.get('/f')).toBe(416)
    expect((await h.serve({ op: 'rmdir', path: '/d' }, new Uint8Array())).reply).toEqual({})
    expect(calls).toContain('rmdir /d')
    await h.close()
  })

  it('sets a utime, a local one read in the session zone', async () => {
    const set: Record<string, unknown>[] = []
    const dispatch = async (
      op: string,
      _p: PathSpec,
      _args: readonly unknown[] = [],
      kwargs: Record<string, unknown> = {},
    ): Promise<[unknown, IOResult]> => {
      await Promise.resolve()
      if (op === 'setattr') set.push(kwargs)
      return [null, new IOResult()]
    }
    const ctx = {
      stdin: null,
      flags: {},
      env: { TZ: 'UTC-8' },
      cwd: PathSpec.fromStrPath('/'),
      vfs: new Files(dispatch, null, null, { logOps: false }),
    } as unknown as Context
    const h = new StreamHost([], () => parts(), ctx)
    const utc = { op: 'utime', path: '/f', mtime: 0 }
    expect((await h.serve(utc, new Uint8Array())).reply).toEqual({})
    expect((await h.serve({ ...utc, local: true }, new Uint8Array())).reply).toEqual({})
    expect(set.map((f) => f.mtime)).toEqual(['1970-01-01T00:00:00Z', '1969-12-31T16:00:00Z'])
    expect(set.every((f) => typeof f.atime === 'string')).toBe(true)
    await h.close()
  })

  // Every op that touches a file needs the workspace's files; outside one each
  // is refused as fatal rather than run against nothing.
  it.each([
    [{ op: 'chmod', path: '/f', mode: 416 }],
    [{ op: 'utime', path: '/f', mtime: 0 }],
    [{ op: 'stat', path: '/f' }],
    [{ op: 'unlink', path: '/f' }],
    [{ op: 'readlink', path: '/f' }],
    [{ op: 'copy', path: '/f', to: '/g' }],
    [{ op: 'rename', path: '/f', to: '/g' }],
    [{ op: 'symlink', path: '/f', target: 'g' }],
  ])('refuses %j outside a workspace', async (request) => {
    const h = host({})
    const served = await h.serve(request, new Uint8Array())
    expect(served.reply).toEqual({ fatal: 'file output requires a workspace' })
  })

  // A request missing the field its op reads, or an op it does not know, is a
  // stream bug, never a file's failure.
  it.each([
    [{ op: 'read' }],
    [{ op: 'fill' }],
    [{ op: 'spool' }],
    [{ op: 'emit' }],
    [{ op: 'nope' }],
  ])('refuses the malformed request %j', async (request) => {
    await expect(host({}).serve(request, new Uint8Array())).rejects.toThrow(
      /unknown stream request/,
    )
  })

  // A window of a spool reads that many bytes past its skip and keeps the
  // spool; one past its end, or of a spool never filled, is empty; a close
  // with no descriptor lets go of nothing.
  it('reads and emits windows of a spool', async () => {
    const h = host({})
    const none = new Uint8Array()
    await h.serve({ op: 'spool', fd: 3 }, ENC.encode('held'))
    const read = await h.serve({ op: 'read', fd: 9, spool: 3, skip: 1, size: 2 }, none)
    expect(read).toEqual({ reply: {}, data: ENC.encode('el') })
    expect(await h.serve({ op: 'read', fd: 9, spool: 3, skip: 9, size: 2 }, none)).toEqual({
      reply: {},
    })
    expect(await h.serve({ op: 'read', fd: 9, spool: 7, size: 2 }, none)).toEqual({ reply: {} })
    const window = await h.serve({ op: 'emit', fd: 3, skip: 2, size: 2 }, none)
    expect(await materialize(window.output ?? null)).toEqual(ENC.encode('ld'))
    const unheld = await h.serve({ op: 'emit', fd: 7, skip: 0, size: 2 }, none)
    expect(unheld.output).toBeNull()
    expect(await h.serve({ op: 'close' }, none)).toEqual({ reply: {} })
    expect(await h.serve({ op: 'walls' }, none)).toEqual({ reply: { walls: [] } })
  })

  // Each op the mount refuses answers the failure's words and errno, which the
  // stream words as the program does; a failure that is not the file's own
  // propagates. A stat of a file with no time answers none.
  it('answers what the mount refuses with its failure', async () => {
    const calls: string[] = []
    const dispatch = async (
      op: string,
      p: PathSpec,
      args: readonly unknown[] = [],
    ): Promise<[unknown, IOResult]> => {
      await Promise.resolve()
      calls.push(`${op} ${p.virtual}`)
      if (p.virtual === '/broken') throw new Error('not a file failure')
      if (p.virtual.startsWith('/ro')) throw Object.assign(new Error(p.virtual), { code: 'EACCES' })
      if (op === 'stat') return [new FileStat({ name: 'f', type: FileType.FILE }), new IOResult()]
      if (op === 'write' || op === 'append') await materialize(args[0] as ByteSource)
      return [null, new IOResult()]
    }
    const ctx = {
      stdin: null,
      flags: {},
      cwd: PathSpec.fromStrPath('/'),
      vfs: new Files(dispatch, null, null, { logOps: false }),
    } as unknown as Context
    const h = new StreamHost([], () => parts(), ctx)
    const none = new Uint8Array()
    const denied = { error: 'Permission denied', errno: 'EACCES' }
    for (const op of ['unlink', 'mkdir', 'stat', 'rmdir']) {
      expect((await h.serve({ op, path: '/ro' }, none)).reply).toEqual(denied)
    }
    expect((await h.serve({ op: 'chmod', path: '/ro', mode: 416 }, none)).reply).toEqual(denied)
    expect((await h.serve({ op: 'rename', path: '/ro', to: '/g' }, none)).reply).toEqual(denied)
    expect((await h.serve({ op: 'write', path: '/ro', whole: true }, none)).reply).toEqual(denied)
    await h.serve({ op: 'spool', fd: 5 }, ENC.encode('abc'))
    const window = { op: 'write', path: '/ro', create: true, spool: 5, size: 2 }
    expect((await h.serve(window, none)).reply).toEqual(denied)
    expect(
      (await h.serve({ op: 'write', path: '/ro2', append: true }, ENC.encode('x'))).reply,
    ).toEqual({})
    expect((await h.serve({ op: 'flush' }, none)).reply).toEqual({ ...denied, path: '/ro2' })
    await h.serve({ op: 'write', path: '/ro3', append: true }, ENC.encode('x'))
    const emptying = await h.serve({ op: 'write', path: '/out' }, ENC.encode('y'))
    expect(emptying.reply).toEqual({ ...denied, path: '/ro3' })
    expect((await h.serve({ op: 'rename', path: '/f', to: '/g' }, none)).reply).toEqual({})
    expect(calls).toContain('rename /f')
    expect((await h.serve({ op: 'copy', path: '/f', to: '/f' }, none)).reply).toEqual({})
    expect((await h.serve({ op: 'stat', path: '/f' }, none)).reply).toEqual({
      kind: 'file',
      mode: 0o644,
      mtime: null,
    })
    await expect(h.serve({ op: 'stat', path: '/broken' }, none)).rejects.toThrow(
      'not a file failure',
    )
    await h.close()
  })

  // A failure that is not the file's own is the host's bug and propagates out
  // of every op that writes, sets or moves, never worded as a file's.
  it.each([
    [{ op: 'write', path: '/broken', whole: true }],
    [{ op: 'write', path: '/broken', create: true, spool: 1, size: 1 }],
    [{ op: 'write', path: '/broken', append: true }],
    [{ op: 'chmod', path: '/broken', mode: 416 }],
    [{ op: 'rename', path: '/broken', to: '/g' }],
  ])('lets a failure that is not the file own out of %j', async (request) => {
    const dispatch = (op: string, p: PathSpec): Promise<[unknown, IOResult]> =>
      p.virtual === '/broken' && op !== 'stat'
        ? Promise.reject(new Error('not a file failure'))
        : Promise.resolve([null, new IOResult()])
    const ctx = {
      stdin: null,
      flags: {},
      cwd: PathSpec.fromStrPath('/'),
      vfs: new Files(dispatch, null, null, { logOps: false }),
    } as unknown as Context
    const h = new StreamHost([], () => parts(), ctx)
    await h.serve({ op: 'spool', fd: 1 }, ENC.encode('x'))
    await expect(
      h.serve(request, ENC.encode('x')).then(() => h.serve({ op: 'flush' }, new Uint8Array())),
    ).rejects.toThrow('not a file failure')
  })

  // A kept copy over a file whose stat fails otherwise than missing reports
  // that failure; a store's copy failing otherwise than unsupported does too;
  // a source with no mode keeps none, and a store that cannot set one is let
  // be. A readlink of nothing is a miss, and a path op with no path acts on
  // the cwd.
  it('keeps a copy through what the store answers', async () => {
    const calls: string[] = []
    const dispatch = async (
      op: string,
      p: PathSpec,
      args: readonly unknown[] = [],
    ): Promise<[unknown, IOResult]> => {
      await Promise.resolve()
      calls.push(`${op} ${p.virtual}`)
      if (op === 'write') await materialize(args[0] as ByteSource)
      if (op === 'stat' && p.virtual === '/locked') {
        throw Object.assign(new Error(p.virtual), { code: 'EACCES' })
      }
      if (op === 'stat' && (p.virtual === '/new' || p.virtual === '/none'))
        return [null, new IOResult()]
      if (op === 'stat') return [new FileStat({ name: 'f', type: FileType.FILE }), new IOResult()]
      if (op === 'copy' && p.virtual === '/failing') {
        throw Object.assign(new Error(p.virtual), { code: 'EACCES' })
      }
      if (op === 'setattr') throw enotsup('ram', op, p)
      return [null, new IOResult()]
    }
    const ctx = {
      stdin: null,
      flags: {},
      cwd: PathSpec.fromStrPath('/'),
      vfs: new Files(dispatch, null, null, { logOps: false }),
    } as unknown as Context
    const h = new StreamHost([], () => parts(), ctx)
    const none = new Uint8Array()
    const locked = await h.serve({ op: 'copy', path: '/f', to: '/locked' }, none)
    expect(locked.reply).toEqual({ error: 'Permission denied', errno: 'EACCES' })
    const failing = await h.serve({ op: 'copy', path: '/failing', to: '/new' }, none)
    expect(failing.reply.errno).toBe('EACCES')
    expect((await h.serve({ op: 'copy', path: '/f', to: '/new' }, none)).reply).toEqual({})
    expect(calls).toContain('copy /f')
    const gone = await h.serve({ op: 'readlink', path: '/none' }, none)
    expect(gone.reply).toEqual({ error: 'No such file or directory', errno: 'ENOENT' })
    calls.length = 0
    for (const op of ['unlink', 'mkdir', 'rmdir']) await h.serve({ op }, none)
    expect(calls).toEqual(['unlink /', 'mkdir /', 'rmdir /'])
    await h.serve({ op: 'write', path: '/pending', atomic: true }, ENC.encode('x'))
    await h.close()
  })

  // GNU split refuses an output that is one of its inputs before it empties
  // it; csplit is refused alike.
  it('refuses a split output that is its input', async () => {
    const dispatch = (): Promise<[unknown, IOResult]> => Promise.resolve([null, new IOResult()])
    const ctx = {
      stdin: null,
      flags: {},
      cwd: PathSpec.fromStrPath('/'),
      vfs: new Files(dispatch, null, null, { logOps: false }),
    } as unknown as Context
    const h = new StreamHost([spec('/a.txt')], () => parts(), ctx, true, 'split')
    const served = await h.serve({ op: 'write', path: '/a.txt', create: true }, new Uint8Array())
    const line = "split: '/a.txt' would overwrite input; aborting\n"
    expect(served.reply).toEqual({ error: line, line })
  })
})

// Outputs from GNU coreutils 9.7, sed 4.9, mawk 1.3.4, tar 1.35, Info-ZIP
// Zip 3.0 and UnZip 6.00, and util-linux hexdump (debian:stable-slim), each
// line in a fresh directory with stderr merged into stdout: a stream's
// diagnostics land among its output where the program writes them, ahead of
// what its block-buffered standard output still holds. Mirrors
// test_stream_host.py's GNU_STDERR_ORDER.
it.each<[string, string, string, number]>([
  [
    "printf 'a\\n' > a; printf 'b\\n' > b; sed p a missing b 2>&1; echo rc=$?",
    "sed: can't read missing: No such file or directory\na\na\nb\nb\nrc=2\n",
    '',
    0,
  ],
  [
    "printf 'a\\n' > a; printf 'b\\n' > b; sed -n p a missing b 2>&1; echo rc=$?",
    "sed: can't read missing: No such file or directory\na\nb\nrc=2\n",
    '',
    0,
  ],
  [
    "printf 'a\\n' > a; printf 'b\\n' > b; sed -s -n '$p' a missing b 2>&1; echo rc=$?",
    "sed: can't read missing: No such file or directory\na\nb\nrc=2\n",
    '',
    0,
  ],
  [
    "printf 'a\\n' > a; printf 'b\\n' > b; sed -i p a missing b 2>&1; echo rc=$?; cat a b",
    "sed: can't read missing: No such file or directory\nrc=2\na\na\nb\nb\n",
    '',
    0,
  ],
  [
    "printf 'a\\n' > a; od -c a missing a 2>&1; echo rc=$?",
    'od: missing: No such file or directory\n0000000   a  \\n   a  \\n\n0000004\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > a; od -c missing a 2>&1; echo rc=$?",
    'od: missing: No such file or directory\n0000000   a  \\n\n0000002\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > a; hexdump -C a missing a 2>&1; echo rc=$?",
    'hexdump: missing: No such file or directory\n00000000  61 0a 61 0a                                       |a.a.|\n00000004\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > a; hexdump -C missing a 2>&1; echo rc=$?",
    'hexdump: missing: No such file or directory\n00000000  61 0a                                             |a.|\n00000002\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'ab\\nac\\nb\\n' > s; look a s missing 2>&1; echo rc=$?",
    "look: bad usage\nTry 'look --help' for more information.\nrc=1\n",
    '',
    0,
  ],
  [
    "printf 'ab\\nac\\nb\\n' > s; look a missing 2>&1; echo rc=$?",
    'look: missing: No such file or directory\nrc=1\n',
    '',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > s; csplit s 2 9 2>&1; echo rc=$?",
    "csplit: '9': line number out of range\n2\n4\nrc=1\n",
    '',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > s; csplit s 2 /x/ 2>&1; echo rc=$?",
    "csplit: '/x/': match not found\n2\n4\nrc=1\n",
    '',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > s; csplit -k s 2 9 2>&1; echo rc=$?; ls",
    "csplit: '9': line number out of range\n2\n4\nrc=1\ns\nxx00\nxx01\n",
    '',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > s; split --verbose -l 1 s missing 2>&1; echo rc=$?",
    "creating file 'missingaa'\ncreating file 'missingab'\ncreating file 'missingac'\nrc=0\n",
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; tar -cvf x.tar d missing 2>&1; echo rc=$?',
    'd/\nd/f\ntar: missing: Cannot stat: No such file or directory\ntar: Exiting with failure status due to previous errors\nrc=2\n',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; tar -cvf x.tar missing d 2>&1; echo rc=$?',
    'tar: missing: Cannot stat: No such file or directory\nd/\nd/f\ntar: Exiting with failure status due to previous errors\nrc=2\n',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; printf b > g; tar -cvf x.tar d missing g 2>&1; echo rc=$?',
    'd/\nd/f\ntar: missing: Cannot stat: No such file or directory\ng\ntar: Exiting with failure status due to previous errors\nrc=2\n',
    '',
    0,
  ],
  [
    "mkdir d; printf a > d/f; tar -cf x.tar d; tar -tvf x.tar d missing 2>&1 | sed 's/ .* / /'; echo rc=$?",
    'drwxr-xr-x d/\n-rw-r--r-- d/f\ntar: archive\ntar: errors\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; tar -cf x.tar d; tar -tf x.tar missing d 2>&1; echo rc=$?',
    'd/\nd/f\ntar: missing: Not found in archive\ntar: Exiting with failure status due to previous errors\nrc=2\n',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; tar -cf x.tar d; rm -r d; tar -xvf x.tar d missing 2>&1; echo rc=$?',
    'd/\nd/f\ntar: missing: Not found in archive\ntar: Exiting with failure status due to previous errors\nrc=2\n',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; tar -cf x.tar d; tar -cvf y.tar d missing; tar -tf y.tar 2>&1; echo rc=$?',
    'd/\nd/f\nd/\nd/f\nrc=0\n',
    'tar: missing: Cannot stat: No such file or directory\ntar: Exiting with failure status due to previous errors\n',
    0,
  ],
  [
    'mkdir d; printf a > d/f; tar -cf x.tar d; tar -Oxf x.tar missing d/f 2>&1; echo; echo rc=$?',
    'atar: missing: Not found in archive\ntar: Exiting with failure status due to previous errors\n\nrc=0\n',
    '',
    0,
  ],
  [
    'printf a > f; printf b > g; zip -q a.zip f g; unzip -p a.zip f missing g 2>&1; echo; echo rc=$?',
    'abcaution: filename not matched:  missing\n\nrc=0\n',
    '',
    0,
  ],
  [
    'printf a > f; printf b > g; zip -q a.zip f g; unzip -o a.zip f missing g 2>&1; echo rc=$?',
    'Archive:  a.zip\n extracting: f                       \n extracting: g                       \ncaution: filename not matched:  missing\nrc=11\n',
    '',
    0,
  ],
  [
    "printf a > f; printf b > g; zip -q a.zip f g; unzip -l a.zip f missing 2>&1 | sed 's/[0-9][0-9]-[0-9][0-9]-[0-9]* [0-9:]*/DATE/'; echo rc=$?",
    'Archive:  a.zip\n  Length      Date    Time    Name\n---------  ---------- -----   ----\n        1  20DATE   f\n---------                     -------\n        1                     1 file\nrc=0\n',
    '',
    0,
  ],
  [
    'printf a > f; printf b > g; zip -q a.zip f g; unzip -Z1 a.zip f missing 2>&1; echo rc=$?',
    'f\ncaution: filename not matched:  missing\nrc=0\n',
    '',
    0,
  ],
  [
    'printf a > f; zip a.zip f missing 2>&1; echo rc=$?',
    '\tzip warning: name not matched: missing\n  adding: f (stored 0%)\nrc=0\n',
    '',
    0,
  ],
  [
    'printf a > f; zip a.zip missing f 2>&1; echo rc=$?',
    '\tzip warning: name not matched: missing\n  adding: f (stored 0%)\nrc=0\n',
    '',
    0,
  ],
  [
    'printf a > f; printf b > g; zip a.zip f missing g 2>&1; echo rc=$?',
    '\tzip warning: name not matched: missing\n  adding: f (stored 0%)\n  adding: g (stored 0%)\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; cat f missing f 2>&1; echo rc=$?",
    'a\ncat: missing: No such file or directory\na\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; head f missing f 2>&1; echo rc=$?",
    "==> f <==\na\nhead: cannot open 'missing' for reading: No such file or directory\n\n==> f <==\na\nrc=1\n",
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; tail f missing f 2>&1; echo rc=$?",
    "==> f <==\na\ntail: cannot open 'missing' for reading: No such file or directory\n\n==> f <==\na\nrc=1\n",
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; wc f missing f 2>&1; echo rc=$?",
    '1 1 2 f\nwc: missing: No such file or directory\n1 1 2 f\n2 2 4 total\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; grep a f missing f 2>&1; echo rc=$?",
    'f:a\ngrep: missing: No such file or directory\nf:a\nrc=2\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; ls f missing 2>&1; echo rc=$?",
    "ls: cannot access 'missing': No such file or directory\nf\nrc=2\n",
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; md5sum f missing f 2>&1; echo rc=$?",
    '60b725f10c9c85c70d97880dfe8191b3  f\nmd5sum: missing: No such file or directory\n60b725f10c9c85c70d97880dfe8191b3  f\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; sort f missing 2>&1; echo rc=$?",
    'sort: cannot read: missing: No such file or directory\nrc=2\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; nl f missing f 2>&1; echo rc=$?",
    '     1\ta\nnl: missing: No such file or directory\n     2\ta\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; cut -c1 f missing f 2>&1; echo rc=$?",
    'a\ncut: missing: No such file or directory\na\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; tr a b < f; cat missing 2>&1; echo rc=$?",
    'b\ncat: missing: No such file or directory\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; stat -c %n f missing f 2>&1; echo rc=$?",
    "f\nstat: cannot statx 'missing': No such file or directory\nf\nrc=1\n",
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; du -b f missing f 2>&1; echo rc=$?",
    "2\tf\ndu: cannot access 'missing': No such file or directory\nrc=1\n",
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; awk '{print}' f missing f 2>&1; echo rc=$?",
    'awk: cannot open "missing" (No such file or directory)\na\nrc=2\n',
    '',
    0,
  ],
  ["printf 'a\\n' > f; xxd f missing 2>&1; echo rc=$?", 'rc=0\n', '', 0],
  [
    "printf 'a\\n' > f; find f missing f 2>&1; echo rc=$?",
    "f\nfind: 'missing': No such file or directory\nf\nrc=1\n",
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; base64 f missing 2>&1; echo rc=$?",
    "base64: extra operand 'missing'\nTry 'base64 --help' for more information.\nrc=1\n",
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; rev f missing f 2>&1; echo rc=$?",
    'rev: cannot open missing: No such file or directory\na\na\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; jq . f missing 2>&1; echo rc=$?",
    'jq: parse error: Invalid numeric literal at line 2, column 0\nrc=5\n',
    '',
    0,
  ],
  [
    "mkdir d; printf 'a\\n' > d/f; for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32 33 34 35 36 37 38 39 40 41 42 43 44 45 46 47 48 49 50 51 52 53 54 55 56 57 58 59 60 61 62 63 64 65 66 67 68 69 70 71 72 73 74 75 76 77 78 79 80 81 82 83 84 85 86 87 88 89 90 91 92 93 94 95 96 97 98 99 100; do printf '%050d\\n' $i; done > big; sed p big missing big 2>&1 | grep -n missing; echo rc=$?",
    "161:00000000000000000000000000000000sed: can't read missing: No such file or directory\nrc=0\n",
    '',
    0,
  ],
  [
    "mkdir d; for i in $(seq 1 200); do printf '%050d\\n' $i; done > big; od -c big missing 2>&1 | grep -n missing",
    '630:od: missing: No such file or directory\n',
    '',
    0,
  ],
  [
    "mkdir d; for i in $(seq 1 200); do printf '%050d\\n' $i; done > big; cat big missing big 2>&1 | grep -n missing",
    '201:cat: missing: No such file or directory\n',
    '',
    0,
  ],
  [
    "mkdir d; for i in $(seq 1 200); do printf '%050d\\n' $i; done > big; head -n 200 big missing big 2>&1 | grep -n missing",
    "202:head: cannot open 'missing' for reading: No such file or directory\n",
    '',
    0,
  ],
  [
    "mkdir d; for i in $(seq 1 200); do printf '%050d\\n' $i; done > big; grep 0 big missing big 2>&1 | grep -n missing",
    '201:grep: missing: No such file or directory\n',
    '',
    0,
  ],
  [
    'seq 1 5 > s; csplit s 2 3 9 2>&1; echo rc=$?',
    "csplit: '9': line number out of range\n2\n2\n6\nrc=1\n",
    '',
    0,
  ],
  ['seq 1 5 > s; csplit s 2 4 2>&1; echo rc=$?', '2\n4\n4\nrc=0\n', '', 0],
  [
    'seq 1 5 > s; csplit s 2 /9/ 2>&1; echo rc=$?',
    "csplit: '/9/': match not found\n2\n8\nrc=1\n",
    '',
    0,
  ],
  [
    'seq 1 5 > s; csplit s /3/ /9/ 2>&1; echo rc=$?',
    "csplit: '/9/': match not found\n4\n6\nrc=1\n",
    '',
    0,
  ],
  [
    "seq 1 5 > s; csplit s 2 '{9}' 2>&1; echo rc=$?",
    "csplit: '2': line number out of range on repetition 2\n2\n4\n4\nrc=1\n",
    '',
    0,
  ],
  [
    "seq 1 5 > s; csplit -k s 2 '{9}' 2>&1; echo rc=$?; ls",
    "csplit: '2': line number out of range on repetition 2\n2\n4\n4\nrc=1\ns\nxx00\nxx01\nxx02\n",
    '',
    0,
  ],
  [
    'seq 1 5 > s; csplit s 4 2 2>&1; echo rc=$?',
    "csplit: line number '2' is smaller than preceding line number, 4\nrc=1\n",
    '',
    0,
  ],
  [
    'seq 1 5 > s; csplit s 3 3 2>&1; echo rc=$?',
    "csplit: warning: line number '3' is the same as preceding line number\n4\n0\n6\nrc=0\n",
    '',
    0,
  ],
  [
    'seq 1 5 > s; csplit -s s 2 9 2>&1; echo rc=$?',
    "csplit: '9': line number out of range\nrc=1\n",
    '',
    0,
  ],
  [
    'seq 1 5 > s; csplit s 0 2>&1; echo rc=$?',
    'csplit: 0: line number must be greater than zero\nrc=1\n',
    '',
    0,
  ],
  [
    'seq 1 5 > s; csplit s 2 3 4 9 2>&1; echo rc=$?',
    "csplit: '9': line number out of range\n2\n2\n2\n4\nrc=1\n",
    '',
    0,
  ],
  [
    'seq 1 5 > s; csplit s /2/ /3/ /9/ 2>&1; echo rc=$?',
    "csplit: '/9/': match not found\n2\n2\n6\nrc=1\n",
    '',
    0,
  ],
  [
    'seq 1 5 > s; csplit s %2% /9/ 2>&1; echo rc=$?',
    "csplit: '/9/': match not found\n8\nrc=1\n",
    '',
    0,
  ],
])('lands merged stderr where the program writes it: %s', async (line, stdout, stderr, status) => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('cd /data')
    const io = await ws.shell(line)
    const dec = new TextDecoder()
    expect([dec.decode(io.stdout), dec.decode(io.stderr), io.exitCode]).toEqual([
      stdout,
      stderr,
      status,
    ])
  } finally {
    await ws.close()
  }
})
