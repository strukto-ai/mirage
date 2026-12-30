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

import { chunks } from '../../io/cooperative.ts'
import { SPOOL_MEMORY_LIMIT } from '../../io/constants.ts'
import { closeQuietly, OutputStream } from '../../io/stream.ts'
import { IOResult, materialize, type ByteSource } from '../../io/types.ts'
import { FileDescription } from '../../shell/descriptors.ts'
import type { DispatchFn } from '../../runtime/types.ts'
import { enoent } from '../../errors/fs.ts'
import { FileStat, FileType, MountMode, PathSpec } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { SessionState } from '../session/session.ts'
import { Workspace } from '../workspace/workspace.ts'
import { createFile, FileWriters, openedStat, writeDescription } from './create.ts'

const SCOPE = new PathSpec({ virtual: '/data/f', directory: '/data/', vfsPath: '' })

class FakeDispatch {
  readonly calls: [string, Record<string, unknown>][] = []

  constructor(private readonly exists: boolean) {}

  readonly fn: DispatchFn = async (op, _path, _args, kwargs) => {
    this.calls.push([op, kwargs ?? {}])
    await Promise.resolve()
    if (op === 'stat' && !this.exists) {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    }
    return [null, new IOResult()]
  }

  ops(): string[] {
    return this.calls.map(([op]) => op)
  }
}

function sessionWithUmask(umask: number): SessionState {
  const session = new SessionState({ sessionId: 's' })
  session.umask = umask
  return session
}

// Both `echo x > f` and `exec > f` route here, so the mode a fresh file
// gets is decided once: 0666 masked by the session's umask, and left
// alone under the default mask because a fresh file already reads 644.
describe('createFile', () => {
  it('never probes or sets a mode under the default umask', async () => {
    const d = new FakeDispatch(false)
    await createFile(d.fn, new SessionState({ sessionId: 's' }), SCOPE, new Uint8Array(0))
    expect(d.ops()).toEqual(['write'])
  })

  it('gives a created file the masked mode', async () => {
    const d = new FakeDispatch(false)
    await createFile(d.fn, sessionWithUmask(0o077), SCOPE, new Uint8Array(0))
    expect(d.ops()).toEqual(['stat', 'write', 'setattr'])
    expect(d.calls[2]?.[1].mode).toBe(0o600)
  })

  it('leaves an existing file its mode', async () => {
    const d = new FakeDispatch(true)
    await createFile(d.fn, sessionWithUmask(0o077), SCOPE, new Uint8Array(0))
    expect(d.ops()).toEqual(['stat', 'write'])
  })
})

async function* aBlockThenAByte(): AsyncGenerator<Uint8Array> {
  await Promise.resolve()
  yield new Uint8Array(SPOOL_MEMORY_LIMIT)
  yield new Uint8Array(1)
}

describe('writeDescription', () => {
  it('leaves the offset after what landed when a later write fails', async () => {
    const dispatch: DispatchFn = async (op, _path, args, kwargs, report) => {
      if (kwargs?.admit_only === true) return [null, new IOResult()]
      await Promise.resolve()
      if (op === 'stat') {
        return [new FileStat({ name: 'f', size: 1 << 30, type: FileType.FILE }), new IOResult()]
      }
      if (op === 'pwrite') {
        const [parts, offset] = args as [AsyncIterable<Uint8Array>, number]
        expect(offset).toBe(3)
        await materialize(parts)
        if (report !== undefined) report.bytes = SPOOL_MEMORY_LIMIT - 7
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
      }
      return [null, new IOResult()]
    }
    const file = new FileDescription(SCOPE)
    file.opened = true
    file.offset = 3
    await expect(
      writeDescription(dispatch, new SessionState({ sessionId: 's' }), file, aBlockThenAByte()),
    ).rejects.toThrow('ENOSPC')
    expect(file.offset).toBe(3 + SPOOL_MEMORY_LIMIT - 7)
  })

  it.each([
    [0, ['stat', 'write']],
    [5, ['stat', 'pwrite']],
  ])('lands a first write into a file of %i bytes as %j', async (size, ops) => {
    const calls: string[] = []
    const dispatch: DispatchFn = async (op, _path, args, kwargs) => {
      if (kwargs?.admit_only === true) return [null, new IOResult()]
      calls.push(op)
      if (op === 'stat') {
        return [new FileStat({ name: 'f', size, type: FileType.FILE }), new IOResult()]
      }
      if (op === 'write' || op === 'pwrite') await materialize((args as [ByteSource])[0])
      return [null, new IOResult()]
    }
    const file = new FileDescription(SCOPE)
    file.opened = true
    await writeDescription(dispatch, new SessionState({ sessionId: 's' }), file, aBlockThenAByte())
    expect(calls).toEqual(ops)
    expect(file.offset).toBe(SPOOL_MEMORY_LIMIT + 1)
  })

  it('sends a second first write meanwhile through the windows', async () => {
    const ops: string[] = []
    let release = (): void => undefined
    const released = new Promise<void>((resolve) => (release = resolve))
    const dispatch: DispatchFn = async (op, _path, args, kwargs) => {
      if (kwargs?.admit_only === true) return [null, new IOResult()]
      ops.push(op)
      if (op === 'stat') {
        return [new FileStat({ name: 'f', size: 0, type: FileType.FILE }), new IOResult()]
      }
      if (op === 'write') await released
      if (op === 'write' || op === 'pwrite') await materialize((args as [ByteSource])[0])
      return [null, new IOResult()]
    }
    const first = new FileDescription(SCOPE)
    first.opened = true
    const second = new FileDescription(SCOPE)
    second.opened = true
    const session = new SessionState({ sessionId: 's' })
    const writing = writeDescription(dispatch, session, first, aBlockThenAByte())
    while (!ops.includes('write')) await Promise.resolve()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('second write waited on the first'))
      }, 5000)
    })
    try {
      await Promise.race([
        writeDescription(dispatch, session, second, new Uint8Array([0x61, 0x62])),
        timeout,
      ])
    } finally {
      clearTimeout(timer)
      release()
    }
    await writing
    expect(ops).toEqual(['stat', 'write', 'pwrite'])
    expect([first.offset, second.offset]).toEqual([SPOOL_MEMORY_LIMIT + 1, 2])
  })

  it('leaves the offset at what landed when a first write fails', async () => {
    let landed = 0
    const dispatch: DispatchFn = async (op, _path, args, kwargs) => {
      if (kwargs?.admit_only === true) return [null, new IOResult()]
      if (op === 'stat') {
        return [new FileStat({ name: 'f', size: landed, type: FileType.FILE }), new IOResult()]
      }
      if (op === 'write') {
        for await (const part of chunks((args as [ByteSource])[0])) {
          landed += part.byteLength
          throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
        }
      }
      return [null, new IOResult()]
    }
    const file = new FileDescription(SCOPE)
    file.opened = true
    await expect(
      writeDescription(dispatch, new SessionState({ sessionId: 's' }), file, aBlockThenAByte()),
    ).rejects.toThrow('ENOSPC')
    expect(landed).toBeGreaterThan(0)
    expect(file.offset).toBe(landed)
  })
})

async function* endless(): AsyncGenerator<Uint8Array> {
  for (;;) {
    await Promise.resolve()
    yield new Uint8Array([0x61])
  }
}

/** A store that refuses every write and append without reading it. */
const refusingDispatch: DispatchFn = async (op, _path, args, kwargs) => {
  if ((op === 'write' || op === 'append') && kwargs?.admit_only !== true) {
    await closeQuietly((args as [ByteSource])[0])
    throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
  }
  return [null, new IOResult()]
}

describe('a write refused unread', () => {
  it.each([false, true])('closes what feeds it (append: %s)', async (append) => {
    let closed = 0
    const input = new OutputStream(endless(), () => {
      closed += 1
      return Promise.resolve()
    })
    const file = new FileDescription(SCOPE, append)
    await expect(
      writeDescription(refusingDispatch, new SessionState({ sessionId: 's' }), file, input),
    ).rejects.toThrow('EACCES')
    expect(closed).toBe(1)
  })
})

describe('openedStat', () => {
  it('asks the name the file has until kept', async () => {
    // Mirrors test_an_opened_stat_asks_the_name_the_file_has_until_kept.
    // Opening asks nothing. Each ask stats the name the file has now, which a
    // rename moves. Once kept, every ask gets what was kept, and the file has
    // no name to be read by.
    const asked: string[] = []
    const dispatch: DispatchFn = (op, path) => {
      asked.push(`${op} ${path.virtual}`)
      const stat = new FileStat({ name: 'f', type: FileType.FILE, size: asked.length })
      return Promise.resolve<[unknown, IOResult]>([stat, new IOResult()])
    }
    const fstat = openedStat(dispatch, SCOPE, null)
    expect(asked).toEqual([])
    const first = await fstat()
    fstat.where = PathSpec.fromStrPath('/data/g')
    const named = fstat.named()
    const second = await fstat()
    fstat.keep(second)
    fstat.keep(null)
    const third = await fstat()
    expect(asked).toEqual(['stat /data/f', 'stat /data/g'])
    expect([first?.size, second?.size, third?.size]).toEqual([1, 2, 2])
    expect(named?.virtual).toBe('/data/g')
    expect(fstat.named()).toBeNull()
  })

  it('names the file its links lead to', () => {
    // Mirrors test_an_opened_stat_names_the_file_its_links_lead_to.
    const dispatch: DispatchFn = () => Promise.resolve<[unknown, IOResult]>([null, new IOResult()])
    const link = PathSpec.fromStrPath('/data/link')
    const fstat = openedStat(dispatch, link, (path) => path.replace('/data/link', '/data/real'))
    expect(fstat.where.virtual).toBe('/data/real')
  })

  it('answers null where nothing does', async () => {
    // Mirrors test_an_opened_stat_answers_none_where_nothing_does.
    const dispatch: DispatchFn = () =>
      Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
    const fstat = openedStat(dispatch, SCOPE, null)
    expect(await fstat()).toBeNull()
  })

  function measured(
    found: FileStat,
    warm = false,
    now: FileStat | null = null,
  ): [DispatchFn, string[]] {
    const asked: string[] = []
    const dispatch: DispatchFn = (op, _path, _args, kwargs) => {
      let answer: unknown = found
      if (kwargs?.warm === true) {
        asked.push('warm')
        answer = warm ? true : null
      } else if (kwargs?.fresh === true) {
        asked.push('fresh')
        answer = now ?? found
      } else {
        asked.push(op)
      }
      return Promise.resolve<[unknown, IOResult]>([answer, new IOResult()])
    }
    return [dispatch, asked]
  }

  it('vouches for a length the backend still gives', async () => {
    // Mirrors test_an_opened_stat_vouches_for_a_length_the_backend_still_gives.
    const [dispatch, asked] = measured(
      new FileStat({ name: 'f', type: FileType.FILE, size: 5, mode: 0o644 }),
    )
    expect(await openedStat(dispatch, SCOPE, null).size()).toBe(5)
    expect(asked).toEqual(['stat', 'warm', 'fresh'])
  })

  it.each([
    [
      'a named pipe a disk stats as a file',
      new FileStat({ name: 'p', type: FileType.FILE, size: 0, mode: 0o644 }),
      false,
      null,
    ],
    [
      'a file the cache holds',
      new FileStat({ name: 'f', type: FileType.FILE, size: 5 }),
      true,
      null,
    ],
    [
      'a listed size older than the file',
      new FileStat({ name: 'f', type: FileType.FILE, size: 5 }),
      false,
      new FileStat({ name: 'f', type: FileType.FILE, size: 8 }),
    ],
    ['a directory', new FileStat({ name: 'd', type: FileType.DIRECTORY }), false, null],
    ['a file of no known size', new FileStat({ name: 'f', type: FileType.FILE }), false, null],
  ])('vouches for no length of %s', async (_what, found, warm, now) => {
    // Mirrors test_an_opened_stat_vouches_for_no_length_it_cannot_trust.
    const [dispatch] = measured(found, warm, now)
    expect(await openedStat(dispatch, SCOPE, null).size()).toBeNull()
  })

  it('vouches for no length once kept', async () => {
    // Mirrors test_an_opened_stat_vouches_for_no_length_once_kept.
    const found = new FileStat({ name: 'f', type: FileType.FILE, size: 5 })
    const [dispatch, asked] = measured(found)
    const fstat = openedStat(dispatch, SCOPE, null)
    fstat.keep(found)
    expect(await fstat.size()).toBeNull()
    expect(asked).toEqual([])
  })
})

it('sends a write that waited past the end straight to its file', async () => {
  // A write still waiting for its turn as the level lets its files go does not
  // claim one: nothing would let that go again.
  const dispatch = new FakeDispatch(true)
  const file = new FileDescription(SCOPE, true)
  const files = new FileWriters(dispatch.fn, new SessionState({ sessionId: 't' }))
  let release = (): void => undefined
  file.writing = new Promise((resolve) => (release = resolve))
  const late = files.write(file, new TextEncoder().encode('late\n'))
  await files.finish()
  release()
  await late
  expect(file.emit).toBeNull()
  expect(files.busy).toBe(false)
  expect(dispatch.calls.map(([op]) => op)).toEqual(['append'])
})

it('goes on into its file with a job that outlives the statement', async () => {
  // What the job writes joins the stream the statement has open on the file,
  // and goes straight into the file once the statement has ended.
  const landed: string[] = []
  const dispatch: DispatchFn = async (op, _path, args) => {
    if (op === 'append')
      landed.push(new TextDecoder().decode(await materialize((args as [ByteSource])[0])))
    return [null, new IOResult()]
  }
  const encode = (text: string): Uint8Array => new TextEncoder().encode(text)
  let joined = (): void => undefined
  let over = (): void => undefined
  const half = new Promise<void>((resolve) => (joined = resolve))
  const ended = new Promise<void>((resolve) => (over = resolve))
  async function* output(): AsyncGenerator<Uint8Array> {
    yield encode('one\n')
    joined()
    await ended
    yield encode('two\n')
  }
  const session = new SessionState({ sessionId: 't' })
  const file = new FileDescription(SCOPE, true)
  const files = new FileWriters(dispatch, session)
  await files.write(file, encode('statement\n'))
  const job = writeDescription(dispatch, session, file, output())
  await half
  await files.finish()
  over()
  await job
  expect(landed).toEqual(['statement\none\n', 'two\n'])
})

it('waits for a commit under way as it keeps what was written', async () => {
  // A command stopped as an op of the line commits its file (`{ echo a; wc -l
  // < f; } > f`) no longer waits for it; the statement it leaves does. Mirrors
  // python's test_a_cancel_waits_for_what_a_commit_has_taken.
  const landed: string[] = []
  let entered = (): void => undefined
  let go = (): void => undefined
  const writing = new Promise<void>((resolve) => (entered = resolve))
  const gate = new Promise<void>((resolve) => (go = resolve))
  const dispatch: DispatchFn = async (op, _path, args) => {
    if (op === 'append') {
      entered()
      await gate
      landed.push(new TextDecoder().decode(await materialize((args as [ByteSource])[0])))
    }
    return [null, new IOResult()]
  }
  const file = new FileDescription(SCOPE, true)
  const files = new FileWriters(dispatch, new SessionState({ sessionId: 't' }))
  files.open(file)
  await files.write(file, new TextEncoder().encode('taken\n'))
  const held = files.hold(file)
  await writing
  const kept = files.keep().then(() => [...landed])
  go()
  expect(await kept).toEqual(['taken\n'])
  await held
})

it.each([enoent('/data/f'), new Error('no answer')])(
  'leaves a descriptor where it was when its store has no size: %s',
  async (unsized) => {
    // A long write that fails, and the look at where it stopped does too: the
    // write's own error is told, and a later one goes on from where it began,
    // not over the start of the file.
    const file = new FileDescription(SCOPE)
    file.offset = 4
    const cut = new Error('cut off')
    let fail = (): void => undefined
    let over = false
    const failed = new Promise<void>((resolve) => (fail = resolve))
    const dispatch: DispatchFn = async (op, _path, args) => {
      if (op === 'append') {
        await (args as [AsyncIterable<Uint8Array>])[0][Symbol.asyncIterator]().next()
        over = true
        fail()
        throw cut
      }
      if (op === 'stat' && over) throw unsized
      return [new FileStat({ name: 'f', size: 4, type: FileType.FILE }), new IOResult()]
    }
    const files = new FileWriters(dispatch, new SessionState({ sessionId: 't' }))
    await files.write(file, new TextEncoder().encode('one\n'))
    await failed
    await files.write(file, new TextEncoder().encode('two\n'))
    await files.finish()
    expect(files.failure).toEqual([file, cut])
    expect(file.offset).toBe(4)
  },
)

// Mirage's own words, for a mount that is full: what a redirect onto the file
// says. The descriptor stays where the store stopped, so what fits still lands.
it.each([
  ['exec 3>&1 > f; head -c 200 /dev/zero; echo rc=$? >&3; echo on >&3', 'rc=1\non\n'],
  [
    'exec 3> f; head -c 200 /dev/zero >&3; echo rc=$?; echo on >&3; echo rc=$?; cat f',
    'rc=1\nrc=0\non\n',
  ],
  [
    'exec 3> f; echo a >&3; head -c 200 /dev/zero >&3; echo rc=$?; echo on >&3; cat f',
    'rc=1\na\non\n',
  ],
  [
    'exec 3>> f; echo a >&3; head -c 200 /dev/zero >&3; echo rc=$?; echo on >&3; cat f',
    'rc=1\na\non\n',
  ],
  ['exec 3<> f; head -c 200 /dev/zero >&3; echo rc=$?; echo on >&3; cat f', 'rc=1\non\n'],
])('fails the statement alone when a file takes no more: %s', async (line, said) => {
  const ws = new Workspace({ '/data': new RAMVFS({ capacity: 100 }) }, { mode: MountMode.WRITE })
  try {
    await ws.shell('cd /data')
    const io = await ws.shell(line)
    expect([io.stdoutText, io.stderrText]).toEqual([said, 'bash: line 1: f: Disk quota exceeded\n'])
  } finally {
    await ws.close()
  }
})

// A file an `exec` or a redirect has open takes each write as it is made,
// so the line's own commands, and a reader beside it, find it there.
// Outputs from bash 5.2 (debian:stable-slim); mirrors python's test_a_file_takes_each_write_as_it_is_made.
describe('a file takes each write as it is made', () => {
  it.each<[string, string, string, number]>([
    [
      '( exec > f; for i in 1 2; do echo $i; until [ -e go ]; do sleep .01; done; done ) & until [ -s f ]; do sleep .01; done; cat f; touch go; wait; cat f',
      '1\n1\n2\n',
      '',
      0,
    ],
    [
      '( exec > f; for i in 1 2 3; do echo $i; if [ $i = 2 ]; then touch up; sleep 100; fi; done ) & until [ -e up ]; do sleep .01; done; kill $!; wait 2> /dev/null; cat f',
      '1\n2\n',
      '',
      0,
    ],
    ['exec 3>&1 > f; { echo a; wc -c < f >&3; echo b; }; cat f >&3', '2\na\nb\n', '', 0],
    [
      'exec 3>&1 > f; { echo a; mv f g; echo b; }; cat g >&3; ls f >&3 2> /dev/null || echo gone >&3',
      'a\nb\ngone\n',
      '',
      0,
    ],
    ["exec 3>&1 > f; { echo aa; : > f; echo b; }; tr '\\0' . < f >&3", '...b\n', '', 0],
    [
      'exec 3>&1 > f; { echo a; rm f; echo b; }; ls f >&3 2> /dev/null || echo gone >&3',
      'gone\n',
      '',
      0,
    ],
    ['exec 3>&1 > f; { echo a; echo c >> f; echo b; }; cat f >&3', 'a\nb\n', '', 0],
    ['exec 3>&1 >> f; { echo a; echo c >> f; echo b; }; cat f >&3', 'a\nc\nb\n', '', 0],
    [
      'exec 3>&1 > f 2>&1; { echo a; echo e >&2; tail -n 1 f >&3; echo b; }; cat f >&3',
      'e\na\ne\nb\n',
      '',
      0,
    ],
    ['exec 3> f; { echo a; echo b >&3; wc -c < f >&2; echo c; } >&3; cat f', 'a\nb\nc\n', '4\n', 0],
    [
      'exec 3> f; for i in 1 2; do echo $i; tail -n 1 f >&2; done >&3; cat f',
      '1\n2\n',
      '1\n2\n',
      0,
    ],
    [
      '( exec 3> f; { echo a; until [ -e go ]; do sleep .01; done; } >&3 ) & until [ -s f ]; do sleep .01; done; cat f; touch go; wait',
      'a\n',
      '',
      0,
    ],
    [
      'exec 3>&1 > >(while read l; do echo "$l" > got; done); { echo a; until [ -e got ]; do sleep .01; done; cat got >&3; }',
      'a\n',
      '',
      0,
    ],
    ['{ echo a >&2; cat f; echo b >&2; } 2> f; cat f', 'a\na\nb\n', '', 0],
    [
      '{ echo a >&2; mv f g; echo b >&2; } 2> f; cat g; ls f 2> /dev/null || echo gone',
      'a\nb\ngone\n',
      '',
      0,
    ],
    ['{ echo a; echo e >&2; cat g; echo b; } > f 2> g; cat f g', 'a\ne\nb\ne\n', '', 0],
    ['for i in 1 2; do echo $i >&2; cat f; done 2> f', '1\n1\n2\n', '', 0],
    ['{ echo a >&2; { echo b >&2; } 2>> f; echo c >&2; } 2> f; cat f', 'a\nc\n', '', 0],
    ['{ echo a >&2; exec 2> g; echo b >&2; cat f; } 2> f; cat f g', 'a\na\nb\n', '', 0],
    [
      '{ { until [ -e go ]; do sleep .01; done; echo late >&2; } & echo now >&2; } 2> f; cat f; touch go; wait; cat f',
      'now\nnow\nlate\n',
      '',
      0,
    ],
    [
      '{ echo a >&2; until [ -e go ]; do sleep .01; done; } 2> f & until [ -s f ]; do sleep .01; done; cat f; touch go; wait',
      'a\n',
      '',
      0,
    ],
  ])(
    '%s',
    async (line, stdout, stderr, status) => {
      const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
      try {
        await ws.shell('cd /data')
        const io = await ws.shell(line)
        expect([io.stdoutText, io.stderrText, io.exitCode]).toEqual([stdout, stderr, status])
      } finally {
        await ws.close()
      }
    },
    10_000,
  )
})
