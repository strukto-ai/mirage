import { afterEach, expect, it, vi } from 'vitest'
import { ByteSlice, ByteSpool, setSpoolFactory } from './spool.ts'
import { materialize } from './types.ts'
import { MemoryExhausted } from './errors.ts'
import { MemoryBudget, runWithMemory } from './memory.ts'
import { concat } from '../stdlib/bytes.ts'
import { IO_BUFFER_SIZE } from './constants.ts'

afterEach(() => {
  setSpoolFactory(null)
})

it('batches spilled writes at the requested buffer size', async () => {
  const writes: [number, Uint8Array][] = []
  let stored: Uint8Array = new Uint8Array()
  setSpoolFactory(() =>
    Promise.resolve({
      write: (at, part) => {
        writes.push([at, part])
        stored = placed(stored, at, part)
        return Promise.resolve()
      },
      read: (at, size) => Promise.resolve(stored.slice(at, at + size)),
      close: () => Promise.resolve(),
    }),
  )
  const spool = new ByteSpool(0, 8)
  try {
    await spool.append(new TextEncoder().encode('abcd'))
    expect(writes).toEqual([])
    await spool.append(new TextEncoder().encode('efgh'))
    expect(writes).toEqual([[0, new TextEncoder().encode('abcdefgh')]])
    await spool.append(new TextEncoder().encode('ij'))
    expect(await spool.read(0, 10)).toEqual(new TextEncoder().encode('abcdefghij'))
    expect(writes.at(-1)).toEqual([8, new TextEncoder().encode('ij')])
    const batch = new TextEncoder().encode('klmnopqr')
    await spool.append(batch)
    expect(writes.at(-1)?.[1]).toBe(batch)
    expect(new TextDecoder().decode(await spool.read(8, 10))).toBe('ijklmnopqr')
  } finally {
    await spool.close()
  }
})

it.each([-1, 0])('requires a positive spool buffer size, got %s', (size) => {
  expect(() => new ByteSpool(0, size)).toThrow('buffer size')
})

// Byte for byte. Deep equality walks a typed array an element at a time: a
// quarter of a second for one of these on a fast machine and about four on
// a slow runner, where a case met the 5 s limit.
function same(got: Uint8Array, want: Uint8Array): boolean {
  return got.length === want.length && got.every((byte, i) => byte === want[i])
}

function placed(stored: Uint8Array, at: number, part: Uint8Array): Uint8Array {
  const out = new Uint8Array(Math.max(stored.length, at + part.length))
  out.set(stored)
  out.set(part, at)
  return out
}

it.each([0, 13, 2000000])('spills, replays and reads windows with budget %s', async (limit) => {
  let closed = 0
  let stored: Uint8Array = new Uint8Array()
  setSpoolFactory(() =>
    Promise.resolve({
      write: (at, part) => {
        stored = placed(stored, at, part)
        return Promise.resolve()
      },
      read: (offset, size) => Promise.resolve(stored.slice(offset, offset + size)),
      close: () => {
        closed++
        return Promise.resolve()
      },
    }),
  )
  const expected = Uint8Array.from({ length: 358400 }, (_, i) => i % 256)
  const spool = new ByteSpool(limit)
  try {
    for (let start = 0; start < expected.length; start += 777)
      await spool.append(expected.slice(start, start + 777))
    expect(spool.size).toBe(expected.length)
    expect(await spool.read(262141, 11)).toEqual(expected.slice(262141, 262152))
    expect(await spool.read(0, 9)).toEqual(expected.slice(0, 9))
    expect(same(await spool.read(16383, 40000), expected.slice(16383, 56383))).toBe(true)
    expect(same(await materialize(spool.stream()), expected)).toBe(true)
    expect(await materialize(spool.stream(70000, 5000))).toEqual(expected.slice(70000, 75000))
    expect(await spool.read(expected.length, 8)).toEqual(new Uint8Array())
  } finally {
    await spool.close()
  }
  await expect(spool.read(0, 1)).rejects.toThrow('closed')
  await spool.close()
  expect(closed).toBe(limit < expected.length ? 1 : 0)
})

function later(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 1))
}

it('answers concurrent reads of a spilled spool each from its own window', async () => {
  let stored: Uint8Array = new Uint8Array()
  setSpoolFactory(() =>
    Promise.resolve({
      write: async (at, part) => {
        await later()
        stored = placed(stored, at, part)
      },
      read: async (offset, size) => {
        await later()
        return stored.slice(offset, offset + size)
      },
      close: () => Promise.resolve(),
    }),
  )
  const expected = Uint8Array.from({ length: 600_001 }, (_, i) => (i * 7) % 256)
  const spool = new ByteSpool(0)
  try {
    await spool.append(expected)
    await spool.append(expected.slice(0, 1))
    const windows: [number, number][] = [
      [600_000, 2],
      [1, 1],
      [300_000, 4095],
      [550_000, 100],
      [10, 20],
    ]
    const whole = concat([expected, expected.slice(0, 1)])
    const reads = await Promise.all(windows.map(([offset, size]) => spool.read(offset, size)))
    expect(reads).toEqual(windows.map(([offset, size]) => whole.slice(offset, offset + size)))
    expect(stored.byteLength).toBe(whole.byteLength)
  } finally {
    await spool.close()
  }
})

function text(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes)
}

it("spills into the running workspace's own scratch storage, and into no other's", async () => {
  const kept = new Map<string, Uint8Array>()
  const run = (name: string): Promise<string> => {
    const budget = new MemoryBudget(8, () => 0)
    budget.scratch = () =>
      Promise.resolve({
        write: (at, part) => {
          kept.set(name, placed(kept.get(name) ?? new Uint8Array(), at, part))
          return Promise.resolve()
        },
        read: (at, size) =>
          Promise.resolve((kept.get(name) ?? new Uint8Array()).slice(at, at + size)),
        close: () => Promise.resolve(),
      })
    return runWithMemory(budget, async () => {
      const spool = new ByteSpool(4, 1)
      for (const part of [name, ' past ', 'its memory'])
        await spool.append(new TextEncoder().encode(part))
      const all = text(await spool.read(0, spool.size))
      await spool.close()
      return all
    })
  }
  expect(await Promise.all([run('one'), run('two')])).toEqual([
    'one past its memory',
    'two past its memory',
  ])
  expect([...kept].map(([name, bytes]) => [name, text(bytes)])).toEqual([
    ['one', 'one past its memory'],
    ['two', 'two past its memory'],
  ])
  expect(new ByteSpool().memoryOnly).toBe(true)
})

it('closes its source when spilling fails', async () => {
  let closed = false
  setSpoolFactory(() => Promise.reject(new Error('scratch full')))
  async function* source() {
    await Promise.resolve()
    try {
      yield new Uint8Array([1])
      throw new Error('must not pull again')
    } finally {
      closed = true
    }
  }
  const spool = new ByteSpool(0)
  try {
    await expect(spool.fill(source())).rejects.toThrow('scratch full')
  } finally {
    await spool.close()
  }
  expect(closed).toBe(true)
})

it.each([new Error('scratch full'), undefined])(
  'fails every call after losing a write to %s',
  async (failure) => {
    const write = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    setSpoolFactory(() =>
      Promise.resolve({
        write,
        read: (_offset, size) => Promise.resolve(new Uint8Array(size)),
        close: () => Promise.resolve(),
      }),
    )
    const spool = new ByteSpool(0)
    try {
      await spool.append(new Uint8Array(300000))
      write.mockRejectedValueOnce(failure)
      await expect(spool.append(new Uint8Array(300000))).rejects.toBe(failure)
      await expect(spool.append(new Uint8Array(1))).rejects.toMatchObject({ code: 'EIO' })
      await expect(spool.read(0, 4)).rejects.toMatchObject({ code: 'EIO' })
    } finally {
      await spool.close()
    }
  },
)

it('writes the bytes of a flush that failed again in place', async () => {
  let stored: Uint8Array = new Uint8Array()
  let fail = true
  setSpoolFactory(() =>
    Promise.resolve({
      write: (at, part) => {
        if (!fail) {
          stored = placed(stored, at, part)
          return Promise.resolve()
        }
        fail = false
        stored = placed(stored, at, part.subarray(0, 1))
        return Promise.reject(new Error('scratch full'))
      },
      read: (offset, size) => Promise.resolve(stored.slice(offset, offset + size)),
      close: () => Promise.resolve(),
    }),
  )
  const spool = new ByteSpool(0)
  try {
    await spool.append(new TextEncoder().encode('abc'))
    await expect(spool.read(0, 3)).rejects.toThrow('scratch full')
    expect(new TextDecoder().decode(await spool.read(0, 3))).toBe('abc')
    expect(stored.byteLength).toBe(3)
  } finally {
    await spool.close()
  }
})

it('keeps cached bytes at their offset when a refill fails', async () => {
  let stored: Uint8Array = new Uint8Array()
  let fail = false
  setSpoolFactory(() =>
    Promise.resolve({
      write: (at, part) => {
        stored = placed(stored, at, part)
        return Promise.resolve()
      },
      read: (at, size) =>
        fail
          ? Promise.reject(new Error('read failed'))
          : Promise.resolve(stored.slice(at, at + size)),
      close: () => Promise.resolve(),
    }),
  )
  const spool = new ByteSpool(0)
  try {
    await spool.append(new Uint8Array(IO_BUFFER_SIZE + 1).fill(1, IO_BUFFER_SIZE))
    expect(await spool.read(0, 1)).toEqual(Uint8Array.of(0))
    fail = true
    await expect(spool.read(IO_BUFFER_SIZE, 1)).rejects.toThrow('read failed')
    expect(await spool.read(0, 1)).toEqual(Uint8Array.of(0))
    fail = false
    expect(await spool.read(IO_BUFFER_SIZE, 1)).toEqual(Uint8Array.of(1))
  } finally {
    await spool.close()
  }
})

it('closes a held spool at its last unhold', async () => {
  const spool = new ByteSpool()
  await spool.append(new TextEncoder().encode('kept'))
  spool.hold()
  spool.hold()
  await spool.close()
  await spool.unhold()
  expect(new TextDecoder().decode(await spool.read(0, 4))).toBe('kept')
  await spool.unhold()
  expect(spool.closed).toBe(true)
})

it('sizes and slices a byte slice as its window', async () => {
  const spool = new ByteSpool()
  try {
    await spool.append(new TextEncoder().encode('0123456789'))
    const window = new ByteSlice(spool, 2, 6)
    const head = window.subarray(0, 2)
    const tail = window.subarray(4)
    expect(window.byteLength).toBe(6)
    expect([head.offset, head.byteLength]).toEqual([2, 2])
    expect([tail.offset, tail.byteLength]).toEqual([6, 2])
    expect(window.subarray(10).byteLength).toBe(0)
    expect(new TextDecoder().decode(await materialize(tail.stream()))).toBe('67')
  } finally {
    await spool.close()
  }
})

it.each([0, 2000000])('overwrites cached and cross-block windows with budget %s', async (limit) => {
  let stored: Uint8Array = new Uint8Array()
  let fail = false
  setSpoolFactory(() =>
    Promise.resolve({
      write: (at, part) => {
        stored = placed(stored, at, fail ? part.subarray(0, 1) : part)
        return fail ? Promise.reject(new Error('scratch full')) : Promise.resolve()
      },
      read: (offset, size) => Promise.resolve(stored.slice(offset, offset + size)),
      close: () => Promise.resolve(),
    }),
  )
  const expected = Uint8Array.from({ length: 358400 }, (_, i) => i % 256)
  const spool = new ByteSpool(limit)
  try {
    await spool.append(expected)
    expect(await spool.read(16380, 20)).toEqual(expected.slice(16380, 16400))
    expected.fill(120, 16380, 16400)
    await spool.write(16380, new Uint8Array(20).fill(120))
    expect(spool.size).toBe(expected.length)
    expect(await spool.read(16380, 20)).toEqual(expected.slice(16380, 16400))
    expect(same(await materialize(spool.stream()), expected)).toBe(true)
    for (const offset of [-1, expected.length])
      await expect(spool.write(offset, Uint8Array.of(1))).rejects.toThrow('within its size')
    await spool.append(Uint8Array.of(1, 2))
    expect(await spool.read(expected.length, 2)).toEqual(Uint8Array.of(1, 2))
    if (limit === 0) {
      fail = true
      await expect(spool.write(0, Uint8Array.of(8, 9))).rejects.toThrow('scratch full')
      await expect(spool.read(0, 3)).rejects.toMatchObject({ code: 'EIO' })
    }
  } finally {
    await spool.close()
  }
})

it.each([4, undefined])(
  'counts what it holds in memory against max_memory when it has nowhere to spill (limit %s)',
  async (limit) => {
    const spool = new ByteSpool(limit)
    const budget = new MemoryBudget(10, () => 0)
    await runWithMemory(budget, async () => {
      await spool.append(new Uint8Array(8))
      await expect(spool.append(new Uint8Array(4))).rejects.toBeInstanceOf(MemoryExhausted)
    })
    await spool.close()
  },
)
