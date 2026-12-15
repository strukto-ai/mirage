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

import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RecordNamespaceStore } from '@struktoai/mirage-core/workspace/mount/namespace/store'
import { CAS_MAX_RETRIES, generationOf } from '@struktoai/mirage-core/workspace/record/types'
import { DiskRecordClient, reclaimStaleLock } from './disk.ts'

vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof fs>()
  return {
    ...real,
    open: vi.fn(real.open),
    rename: vi.fn(real.rename),
    stat: vi.fn(real.stat),
    unlink: vi.fn(real.unlink),
  }
})

const real = await vi.importActual<typeof fs>('node:fs/promises')

afterEach(() => {
  vi.mocked(fs.open).mockImplementation(real.open)
  vi.mocked(fs.rename).mockImplementation(real.rename)
  vi.mocked(fs.stat).mockImplementation(real.stat)
  vi.mocked(fs.unlink).mockImplementation(real.unlink)
})

type LateStep = 'unlink' | 'open'
const LATE_STEPS: [string, LateStep][] = [
  ['together', 'unlink'],
  ['after', 'open'],
]

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

// Hold the first two stats of `lock` until both have run, then delay the
// later waiter's `lateStep`: its unlink of the lock (both reclaim at
// once) or its open of the reclaim guard (it reclaims after the earlier
// waiter has taken a new lock).
function raceTwoReclaimers(lock: string, lateStep: LateStep): void {
  let stats = 0
  let lateCalls = 0
  let bothSawIt: () => void = () => undefined
  const together = new Promise<void>((resolve) => {
    bothSawIt = resolve
  })
  vi.mocked(fs.stat).mockImplementation((async (p: string, opts?: { bigint?: boolean }) => {
    const result = await real.stat(p, opts)
    if (p === lock && stats < 2) {
      stats += 1
      if (stats === 2) bothSawIt()
      await together
    }
    return result
  }) as typeof fs.stat)
  if (lateStep === 'unlink') {
    vi.mocked(fs.unlink).mockImplementation(async (p) => {
      if (p === lock && lateCalls++ === 1) await pause(200)
      await real.unlink(p)
    })
  } else {
    vi.mocked(fs.open).mockImplementation((async (...args: Parameters<typeof fs.open>) => {
      if (args[0] === `${lock}.reclaim` && lateCalls++ === 1) await pause(200)
      return real.open(...args)
    }) as typeof fs.open)
  }
}

function staleLock(client: DiskRecordClient, name: string, suffix = '.lock'): string {
  const lock = `${client.path(name)}${suffix}`
  writeFileSync(lock, '424242')
  const old = (Date.now() - 100_000) / 1000
  utimesSync(lock, old, old)
  return lock
}

describe('DiskRecordClient lock reclaim and release', () => {
  let root: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mirage-record-'))
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('retries a temporary name collision and keeps the existing file intact', async () => {
    const client = new DiskRecordClient(root, '')
    let other = ''
    vi.mocked(fs.open).mockImplementation(async (...args) => {
      const name = String(args[0])
      if (!other && name.endsWith('.tmp')) {
        other = name
        writeFileSync(other, 'other')
      }
      return real.open(...args)
    })
    expect(await client.casPut('k', { generation: 1 }, 0)).toBe(true)
    expect(await client.get('k')).toEqual([{ generation: 1 }, ''])
    expect(readFileSync(other, 'utf8')).toBe('other')
    expect(readdirSync(root)).toHaveLength(2)
  })

  it('leaves the record intact and unlocks it after repeated temporary collisions', async () => {
    const client = new DiskRecordClient(root, '')
    await client.put('k', { generation: 1 })
    let attempts = 0
    vi.mocked(fs.open).mockImplementation(async (...args) => {
      if (String(args[0]).endsWith('.tmp')) {
        expect(++attempts).toBeLessThanOrEqual(9)
        throw Object.assign(new Error('file exists'), { code: 'EEXIST' })
      }
      return real.open(...args)
    })
    await expect(client.casPut('k', { generation: 2 }, 1)).rejects.toMatchObject({ code: 'EEXIST' })
    expect(attempts).toBe(9)
    expect(await client.get('k')).toEqual([{ generation: 1 }, ''])
    expect(readdirSync(root)).toEqual(['k.json'])
  })

  it('keeps the record and removes the temp file when rename fails', async () => {
    const client = new DiskRecordClient(root, '')
    await client.put('k', { generation: 1 })
    vi.mocked(fs.rename).mockRejectedValueOnce(new Error('rename failed'))
    await expect(client.casPut('k', { generation: 2 }, 1)).rejects.toThrow('rename failed')
    expect(await client.get('k')).toEqual([{ generation: 1 }, ''])
    expect(readdirSync(root)).toEqual(['k.json'])
  })

  it.each(LATE_STEPS)(
    'gives two claims over one stale lock one winner (%s)',
    async (_, lateStep) => {
      const client = new DiskRecordClient(root, '')
      await client.put('ws', { generation: 0, owner: null })
      raceTwoReclaimers(staleLock(client, 'ws'), lateStep)
      const read = client.get.bind(client)
      vi.spyOn(client, 'get').mockImplementation(async (name) => {
        const found = await read(name)
        await pause(300)
        return found
      })
      const won = await Promise.all([
        client.casPut('ws', { generation: 1, owner: 'alice' }, 0),
        client.casPut('ws', { generation: 1, owner: 'bob' }, 0),
      ])
      expect(won.sort()).toEqual([false, true])
      expect(readdirSync(root)).toEqual(['ws.json'])
    },
  )

  // The holder released the lock as this writer looked (its stat finds
  // none), and another writer took it before this one's claim: this one
  // waits for the new holder without writing past it. Concurrent writers
  // reach this only when their timing lines up.
  it('waits out a lock taken again after it went', async () => {
    const client = new DiskRecordClient(root, '')
    await client.put('k', { generation: 0 })
    const lock = `${client.path('k')}.lock`
    writeFileSync(lock, '9999999')
    let stats = 0
    vi.mocked(fs.stat).mockImplementation((async (p: string, opts?: { bigint?: boolean }) => {
      if (p === lock && stats++ === 0) {
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' })
      }
      return real.stat(p, opts)
    }) as typeof fs.stat)
    let settled = false
    const claim = client.casPut('k', { generation: 1 }, 0).finally(() => {
      settled = true
    })
    await pause(50)
    expect(settled).toBe(false)
    expect(JSON.parse(readFileSync(client.path('k'), 'utf8'))).toEqual({ generation: 0 })
    expect(readdirSync(root).sort()).toEqual(['k.json', 'k.json.lock'])
    rmSync(lock)
    expect(await claim).toBe(true)
    expect(JSON.parse(readFileSync(client.path('k'), 'utf8'))).toEqual({ generation: 1 })
  })

  it('lets the next claim win over a stale guard', async () => {
    const client = new DiskRecordClient(root, '')
    staleLock(client, 'k')
    staleLock(client, 'k', '.lock.reclaim')
    expect(await client.casPut('k', { generation: 1 }, 0)).toBe(true)
    expect(readdirSync(root)).toEqual(['k.json'])
  })

  // Another waiter is reclaiming the stale lock: its guard is fresh, so
  // this one leaves both alone and waits its turn. Concurrent writers
  // reach this only when their timing lines up.
  it('waits while another waiter reclaims the lock', async () => {
    const client = new DiskRecordClient(root, '')
    const lock = staleLock(client, 'k')
    writeFileSync(`${lock}.reclaim`, '424242')
    let settled = false
    const claim = client.casPut('k', { generation: 1 }, 0).finally(() => {
      settled = true
    })
    await pause(50)
    expect(settled).toBe(false)
    expect(readdirSync(root).sort()).toEqual(['k.json.lock', 'k.json.lock.reclaim'])
    rmSync(lock)
    rmSync(`${lock}.reclaim`)
    expect(await claim).toBe(true)
    expect(readdirSync(root)).toEqual(['k.json'])
  })

  // A held lock is a write in progress, not a conflict: two claims that
  // each try CAS_MAX_RETRIES times both land while every write is slow.
  it('lets a slow write cost a concurrent claim no retry', async () => {
    const client = new DiskRecordClient(root, '')
    vi.mocked(fs.rename).mockImplementation(async (src, dst) => {
      await pause(20)
      await real.rename(src, dst)
    })
    const claim = async (who: string): Promise<void> => {
      for (let i = 0; i < CAS_MAX_RETRIES; i++) {
        const [stored] = await client.get('ws')
        const expected = generationOf(stored)
        const fields = { ...stored, [who]: true, generation: expected + 1 }
        if (await client.casPut('ws', fields, expected)) return
      }
      throw new Error(`${who} kept conflicting`)
    }
    await Promise.all([claim('a'), claim('b')])
    expect((await client.get('ws'))[0]).toEqual({ a: true, b: true, generation: 2 })
  })

  // A holder stalled past the stale window loses its lock to a waiter that
  // reclaims it and writes; the holder then resolves false instead of
  // renaming its older record over the newer one.
  it('writes nothing for a holder whose lock was reclaimed', async () => {
    const client = new DiskRecordClient(root, '')
    await client.put('k', { generation: 0 })
    const lock = `${client.path('k')}.lock`
    const record = client as unknown as {
      writeRecord: (...args: unknown[]) => Promise<boolean>
    }
    const write = record.writeRecord.bind(client)
    let stalled = false
    vi.spyOn(record, 'writeRecord').mockImplementation(async (...args) => {
      if (!stalled) {
        stalled = true
        const old = (Date.now() - 100_000) / 1000
        utimesSync(lock, old, old)
        expect(await client.casPut('k', { generation: 1, by: 'waiter' }, 0)).toBe(true)
      }
      return write(...args)
    })
    expect(await client.casPut('k', { generation: 1, by: 'holder' }, 0)).toBe(false)
    expect(JSON.parse(readFileSync(client.path('k'), 'utf8'))).toEqual({
      generation: 1,
      by: 'waiter',
    })
    expect(readdirSync(root)).toEqual(['k.json'])
  })

  // A waiter for the lock reclaims a stale one and takes it on its next
  // turn. Over a live lock it gets there only when the holder lets go
  // between its two looks.
  it('takes over a stale lock when asked for the lock', async () => {
    const client = new DiskRecordClient(root, '')
    const lock = staleLock(client, 'k')
    const fh = await client.lock('k')
    expect(readFileSync(lock, 'utf8')).toBe(String(process.pid))
    await client.unlock('k', fh)
    expect(readdirSync(root)).toEqual([])
  })

  it('lets the claim win when its guard is reclaimed mid-reclaim', async () => {
    const client = new DiskRecordClient(root, '')
    const lock = staleLock(client, 'k')
    let stats = 0
    vi.mocked(fs.stat).mockImplementation((async (p: string, opts?: { bigint?: boolean }) => {
      if (p === lock && stats++ === 1) await real.unlink(`${lock}.reclaim`)
      return real.stat(p, opts)
    }) as typeof fs.stat)
    expect(await client.casPut('k', { generation: 1 }, 0)).toBe(true)
    expect(readdirSync(root)).toEqual(['k.json'])
  })

  it('leaves the lock when a reclaimer loses the guard it freed', async () => {
    const client = new DiskRecordClient(root, '')
    const lock = staleLock(client, 'k')
    const guard = staleLock(client, 'k', '.lock.reclaim')
    let opens = 0
    vi.mocked(fs.open).mockImplementation((async (...args: Parameters<typeof fs.open>) => {
      if (args[0] === guard && opens++ === 1) {
        throw Object.assign(new Error(`EEXIST: ${guard}`), { code: 'EEXIST' })
      }
      return real.open(...args)
    }) as typeof fs.open)
    expect(await reclaimStaleLock(lock)).toBe(false)
    expect(readdirSync(root)).toEqual(['k.json.lock'])
  })

  it('closes the lock before unlinking it on release', async () => {
    const client = new DiskRecordClient(root, '')
    const fh = await client.lock('k')
    const lock = `${client.path('k')}.lock`
    const steps: string[] = []
    const close = fh.close.bind(fh)
    fh.close = async () => {
      steps.push('close')
      await close()
    }
    vi.mocked(fs.unlink).mockImplementation(async (p) => {
      if (p === lock) steps.push('unlink')
      await real.unlink(p)
    })
    await client.unlock('k', fh)
    expect(steps).toEqual(['close', 'unlink'])
  })

  it.each([
    ['before its ownership check', false, false],
    ['and was re-taken', false, true],
    ['after its ownership check', true, false],
  ])('releases a lock that vanished %s', async (_, afterCheck, retaken) => {
    const client = new DiskRecordClient(root, '')
    const fh = await client.lock('k')
    const lock = `${client.path('k')}.lock`
    if (afterCheck) {
      vi.mocked(fs.stat).mockImplementation((async (p: string, opts?: { bigint?: boolean }) => {
        const found = await real.stat(p, opts)
        if (p === lock) await real.unlink(p)
        return found
      }) as typeof fs.stat)
    } else {
      rmSync(lock)
    }
    const theirs = retaken ? await client.lock('k') : null
    await client.unlock('k', fh)
    expect(readdirSync(root)).toEqual(retaken ? ['k.json.lock'] : [])
    if (theirs !== null) {
      await client.unlock('k', theirs)
      expect(readdirSync(root)).toEqual([])
    }
  })

  it('puts a record on disk before renaming it in', async () => {
    const steps: ([string, bigint, bigint] | ['close'])[] = []
    vi.mocked(fs.open).mockImplementation((async (...args: Parameters<typeof fs.open>) => {
      const fh = await real.open(...args)
      const sync = fh.sync.bind(fh)
      const close = fh.close.bind(fh)
      fh.sync = async () => {
        const held = await fh.stat({ bigint: true })
        steps.push(['sync', held.size, held.ino])
        await sync()
      }
      fh.close = async () => {
        steps.push(['close'])
        await close()
      }
      return fh
    }) as typeof fs.open)
    vi.mocked(fs.rename).mockImplementation(async (src, dst) => {
      const moved = await real.stat(src, { bigint: true })
      steps.push(['rename', moved.size, moved.ino])
      await real.rename(src, dst)
    })
    const client = new DiskRecordClient(root, '')
    await client.put('k', { generation: 0 })
    const body = BigInt(JSON.stringify({ generation: 0 }).length)
    const record = (await real.stat(client.path('k'), { bigint: true })).ino
    expect(steps).toEqual([['sync', body, record], ['close'], ['rename', body, record]])
  })
})

it('releases the lock and handle when writing the owner fails', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'mirage-record-'))
  try {
    const client = new DiskRecordClient(root, '')
    const lock = `${client.path('record')}.lock`
    const handle = await fs.open(lock, 'wx')
    vi.spyOn(handle, 'write').mockRejectedValueOnce(new Error('write failed'))
    vi.mocked(fs.open).mockResolvedValueOnce(handle)
    await expect(client.lock('record')).rejects.toThrow('write failed')
    await expect(fs.stat(lock)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(handle.stat()).rejects.toMatchObject({ code: 'EBADF' })
    await client.unlock('record', await client.lock('record'))
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

async function casIncrement(store: RecordNamespaceStore, worker: string, rounds: number) {
  for (let round = 0; round < rounds; round++) {
    let landed = false
    for (let attempt = 0; attempt < 200; attempt++) {
      const record = (await store.load()).get('hot') ?? { session_id: 'hot', env: {} }
      const env = { ...(record.env as Record<string, string> | undefined) }
      env[worker] = String(parseInt(env[worker] ?? '0', 10) + 1)
      const expected = (record.generation as number | undefined) ?? 0
      const fields = { ...record, env, generation: expected + 1 }
      if (await store.casSet('hot', fields, expected)) {
        landed = true
        break
      }
      await new Promise((r) => setTimeout(r, 0))
    }
    if (!landed) throw new Error('cas retry budget exhausted')
  }
}

describe('RecordNamespaceStore over DiskRecordClient', () => {
  let root: string
  let client: DiskRecordClient
  let store: RecordNamespaceStore
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mir-disk-'))
    client = new DiskRecordClient(root, 'sessions/')
    store = new RecordNamespaceStore(client)
  })
  afterEach(async () => {
    await store.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('round-trips set and load', async () => {
    await store.set('s1', { session_id: 's1', cwd: '/a', env: {} })
    await store.set('s2', { session_id: 's2', mount_modes: { '/data': 'read' } })
    const entries = await store.load()
    expect(entries.get('s1')?.cwd).toBe('/a')
    expect(entries.get('s2')?.mount_modes).toEqual({ '/data': 'read' })
  })

  it('does not create the record directory for an empty batch', async () => {
    await client.putMany(new Map())
    expect(readdirSync(root)).toEqual([])
  })

  it('omits records removed between listing and reading a batch', async () => {
    await client.putMany(
      new Map([
        ['kept', { mode: 0o600 }],
        ['removed', { mode: 0o644 }],
      ]),
    )
    const list = client.listNames.bind(client)
    vi.spyOn(client, 'listNames').mockImplementationOnce(async () => {
      const names = await list()
      await real.unlink(client.path('removed'))
      return names
    })
    expect(await client.getAll()).toEqual(new Map([['kept', [{ mode: 0o600 }, '']]]))
  })

  it('deletes, replaces all, and clears', async () => {
    await store.set('a', { session_id: 'a' })
    await store.set('b', { session_id: 'b' })
    await store.delete(['a', 'missing'])
    expect([...(await store.load()).keys()]).toEqual(['b'])
    await store.replaceAll(new Map([['c', { session_id: 'c' }]]))
    expect([...(await store.load()).keys()]).toEqual(['c'])
    await store.clear()
    expect((await store.load()).size).toBe(0)
  })

  it('cas creates only once', async () => {
    const first = { session_id: 's', generation: 1 }
    expect(await store.casSet('s', first, 0)).toBe(true)
    expect(await store.casSet('s', { session_id: 's', generation: 1 }, 0)).toBe(false)
    const stored = JSON.parse(readFileSync(join(root, 'sessions', 's.json')).toString()) as unknown
    expect(stored).toEqual(first)
  })

  it('cas rejects a stale generation', async () => {
    await store.set('s', { session_id: 's', generation: 2 })
    expect(await store.casSet('s', { session_id: 's', generation: 2 }, 1)).toBe(false)
    expect(await store.casSet('s', { session_id: 's', cwd: '/x', generation: 3 }, 2)).toBe(true)
    expect((await store.load()).get('s')?.cwd).toBe('/x')
  })

  it('counts a legacy record without the field as generation zero', async () => {
    await store.set('s', { session_id: 's' })
    expect(await store.casSet('s', { session_id: 's', generation: 1 }, 0)).toBe(true)
  })

  it('waits out a live lock', async () => {
    await store.set('s', { session_id: 's', generation: 1 })
    const lock = join(root, 'sessions', 's.json.lock')
    writeFileSync(lock, '9999999')
    let settled = false
    const claim = store.casSet('s', { session_id: 's', generation: 2 }, 1).finally(() => {
      settled = true
    })
    await pause(50)
    expect(settled).toBe(false)
    rmSync(lock)
    expect(await claim).toBe(true)
  })

  it('reclaims a stale lock', async () => {
    await store.set('s', { session_id: 's', generation: 1 })
    const lock = join(root, 'sessions', 's.json.lock')
    writeFileSync(lock, '424242')
    const old = (Date.now() - 100_000) / 1000
    utimesSync(lock, old, old)
    expect(await store.casSet('s', { session_id: 's', generation: 2 }, 1)).toBe(true)
    expect(readdirSync(join(root, 'sessions'))).toEqual(['s.json'])
  })

  it('quotes ids with slashes into one file, matching Python', async () => {
    await store.set('a/b', { session_id: 'a/b' })
    expect([...(await store.load()).keys()]).toEqual(['a/b'])
    expect(readdirSync(join(root, 'sessions'))).toEqual(['a%2Fb.json'])
  })

  it('leaves no tmp or lock files behind', async () => {
    await store.set('s', { session_id: 's' })
    expect(await store.casSet('s', { session_id: 's', generation: 1 }, 0)).toBe(true)
    expect(await store.casSet('s', { session_id: 's', generation: 1 }, 0)).toBe(false)
    const leftovers = readdirSync(join(root, 'sessions')).filter((n) => !n.endsWith('.json'))
    expect(leftovers).toEqual([])
  })

  it('loses nothing across concurrent CAS writers', async () => {
    const workers = ['w0', 'w1', 'w2', 'w3', 'w4']
    await Promise.all(workers.map((w) => casIncrement(store, w, 5)))
    const record = (await store.load()).get('hot')
    expect(record?.generation).toBe(25)
    for (const w of workers) {
      expect((record?.env as Record<string, string>)[w]).toBe('5')
    }
  })
})
