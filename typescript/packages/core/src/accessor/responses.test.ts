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

import { afterEach, describe, expect, it, vi } from 'vitest'
import { commandScope } from '../cache/index/scope.ts'
import { bindCaller, currentCaller } from '../context/session_context.ts'
import { FileChangeKind, ReadPolicy } from '../types.ts'
import { CommandAnswers, FoundPaths, ListingBodies, ResponseCache } from './responses.ts'

function service(): () => Promise<number> {
  let asked = 0
  return () => Promise.resolve(++asked)
}

describe('ResponseCache', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('keeps an ungoverned answer until cleared', async () => {
    const answer = service()
    const cache = new ResponseCache<string, number>()
    expect(await cache.get('q', answer)).toBe(1)
    expect(await cache.get('q', answer)).toBe(1)
    cache.clear()
    expect(await cache.get('q', answer)).toBe(2)
  })

  it('keeps nothing on a fresh mount', async () => {
    const answer = service()
    const cache = new ResponseCache<string, number>()
    cache.govern({ policy: ReadPolicy.FRESH, ttl: 600 })
    expect(await cache.get('q', answer)).toBe(1)
    expect(await cache.get('q', answer)).toBe(2)
  })

  it("keeps an answer within a bounded mount's bound", async () => {
    vi.useFakeTimers({ now: 100_000 })
    const answer = service()
    const cache = new ResponseCache<string, number>()
    cache.govern({ policy: ReadPolicy.BOUNDED, ttl: 30 })
    expect(await cache.get('q', answer)).toBe(1)
    vi.setSystemTime(129_000)
    expect(await cache.get('q', answer)).toBe(1)
    vi.setSystemTime(130_000)
    expect(await cache.get('q', answer)).toBe(2)
  })

  it('keeps the strictest bound', async () => {
    // The client's own bound when it is shorter, and the shorter of two
    // mounts' bounds for a client several mounts govern.
    vi.useFakeTimers({ now: 0 })
    const answer = service()
    const cache = new ResponseCache<string, number>(5)
    cache.govern({ policy: ReadPolicy.BOUNDED, ttl: 600 })
    cache.govern({ policy: ReadPolicy.BOUNDED, ttl: 60 })
    expect(await cache.get('q', answer)).toBe(1)
    vi.setSystemTime(5_000)
    expect(await cache.get('q', answer)).toBe(2)
  })

  // Twin of test_an_answer_is_kept_from_when_it_arrives.
  it('keeps an answer for its bound from when it arrives', async () => {
    // A fetch slower than the bound is kept for the bound once it lands,
    // as the file cache keeps a read from when it lands.
    vi.useFakeTimers({ now: 0 })
    const answer = service()
    const slow = () => {
      vi.setSystemTime(Date.now() + 5_000)
      return answer()
    }
    const cache = new ResponseCache<string, number>(1)
    expect(await cache.get('q', slow)).toBe(1)
    vi.setSystemTime(5_500)
    expect(await cache.get('q', slow)).toBe(1)
    vi.setSystemTime(6_000)
    expect(await cache.get('q', slow)).toBe(2)
  })

  it('drops what it kept when a stricter mount governs it', async () => {
    // Kept under a 600 s bound, an answer would outlive a 30 s one.
    const answer = service()
    const cache = new ResponseCache<string, number>()
    cache.govern({ policy: ReadPolicy.BOUNDED, ttl: 600 })
    expect(await cache.get('q', answer)).toBe(1)
    cache.govern({ policy: ReadPolicy.BOUNDED, ttl: 30 })
    expect(await cache.get('q', answer)).toBe(2)
  })

  it('does not keep an answer that raced a clear', async () => {
    // The clear may be for the very write the answer predates.
    const cache = new ResponseCache<string, string>()
    let release = (): void => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const asking = cache.get('q', async () => {
      await held
      return 'before'
    })
    cache.clear()
    release()
    expect(await asking).toBe('before')
    expect(await cache.get('q', () => Promise.resolve('after'))).toBe('after')
  })
})

describe('ListingBodies', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('keeps independent copies within one command and respects invalidation', async () => {
    const bodies = new ListingBodies()
    bodies.collector()('x', new Uint8Array([1]))
    expect(bodies.find('x')).toBeUndefined()
    await commandScope(() => {
      const bytes = new Uint8Array([2])
      bodies.collector()('x', bytes)
      bytes.fill(0)
      expect(bodies.find('x')).toEqual(new Uint8Array([2]))
      bodies.find('x')?.fill(0)
      expect(bodies.find('x')).toEqual(new Uint8Array([2]))
      return Promise.resolve()
    })
    await commandScope(() => {
      expect(bodies.find('x')).toBeUndefined()
      const keep = bodies.collector()
      bodies.clear()
      keep('x', new Uint8Array([3]))
      expect(bodies.find('x')).toBeUndefined()
      bodies.govern({ policy: ReadPolicy.FRESH, ttl: 600 })
      bodies.collector()('x', new Uint8Array([4]))
      expect(bodies.find('x')).toBeUndefined()
      return Promise.resolve()
    })
  })

  it('shares file and byte bounds across listings', async () => {
    const bodies = new ListingBodies()
    await commandScope(() => {
      const keep = bodies.collector()
      keep('a', new Uint8Array(1 << 20))
      bodies.collector()('b', new Uint8Array([1]))
      expect(bodies.find('b')).toBeUndefined()
      keep('a', new Uint8Array((1 << 20) + 1))
      expect(bodies.find('a')).toBeUndefined()
      for (let i = 0; i < 4096; i++) keep(String(i), new Uint8Array())
      bodies.collector()('b', new Uint8Array([1]))
      expect(bodies.find('4095')).toEqual(new Uint8Array())
      expect(bodies.find('b')).toBeUndefined()
      return Promise.resolve()
    })
    await commandScope(() => {
      bodies.collector()('b', new Uint8Array([1]))
      expect(bodies.find('b')).toEqual(new Uint8Array([1]))
      return Promise.resolve()
    })
  })

  it('gives a listed body the place of those a read has had', async () => {
    const bodies = new ListingBodies()
    const half = new Uint8Array(1 << 19)
    await commandScope(() => {
      const keep = bodies.collector()
      keep('a', half)
      keep('b', half)
      keep('c', new Uint8Array([1]))
      expect(bodies.find('c')).toBeUndefined()
      expect(bodies.find('b')?.byteLength).toBe(half.byteLength)
      expect(bodies.find('a')?.byteLength).toBe(half.byteLength)
      keep('c', new Uint8Array([1]))
      expect(bodies.find('b')).toBeUndefined()
      expect(bodies.find('a')?.byteLength).toBe(half.byteLength)
      expect(bodies.find('c')).toEqual(new Uint8Array([1]))
      return Promise.resolve()
    })
  })

  it('expires listed bodies from arrival, independent of hits', async () => {
    vi.useFakeTimers({ now: 0 })
    const bodies = new ListingBodies()
    bodies.govern({ policy: ReadPolicy.BOUNDED, ttl: 60 })
    await commandScope(() => {
      const keep = bodies.collector()
      vi.setSystemTime(10_000)
      keep('x', new Uint8Array([1]))
      vi.setSystemTime(69_000)
      expect(bodies.find('x')).toEqual(new Uint8Array([1]))
      vi.setSystemTime(70_000)
      expect(bodies.find('x')).toBeUndefined()
      return Promise.resolve()
    })
  })
})

/** A service answering each request with how many it has had. */
class Api {
  readonly asked: string[] = []
  readonly send = (read: 'json' | 'text'): Promise<unknown> => {
    this.asked.push(read)
    return Promise.resolve(read === 'json' ? this.asked.length : String(this.asked.length))
  }
}

function governed(): CommandAnswers {
  const answers = new CommandAnswers()
  answers.govern({ policy: ReadPolicy.BOUNDED, ttl: 600 })
  return answers
}

describe('CommandAnswers', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('asks its service each question once for a command', async () => {
    const api = new Api()
    const answers = governed()
    await commandScope(async () => {
      expect(await answers.ask(['a', { x: 1 }], api.send)).toBe(1)
      expect(await answers.ask(['a', { x: 1 }], api.send)).toBe(1)
      expect(await answers.ask(['b'], api.send)).toBe(2)
      // A command run inside it asks for itself.
      await commandScope(async () => {
        expect(await answers.ask(['b'], api.send)).toBe(3)
      })
      expect(await answers.ask(['b'], api.send)).toBe(2)
    })
    await commandScope(async () => {
      expect(await answers.ask(['b'], api.send)).toBe(4)
    })
    expect(api.asked).toEqual(['text', 'text', 'text', 'text'])
  })

  it.each(['a cli', 'no command', 'a fresh mount'])('sends every request for %s', async (who) => {
    const api = new Api()
    const answers = new CommandAnswers()
    if (who !== 'a cli') {
      const policy = who === 'a fresh mount' ? ReadPolicy.FRESH : ReadPolicy.BOUNDED
      answers.govern({ policy, ttl: 600 })
    }
    const twice = async (): Promise<void> => {
      expect(await answers.ask(['q'], api.send)).toBe(1)
      expect(await answers.ask(['q'], api.send)).toBe(2)
    }
    await (who === 'no command' ? twice() : commandScope(twice))
    expect(api.asked).toEqual(['json', 'json'])
  })

  it('asks again for a live call, and keeps its answer', async () => {
    const api = new Api()
    const answers = governed()
    await commandScope(async () => {
      expect(await answers.ask(['q'], api.send)).toBe(1)
      const live = { ...currentCaller(), listingRead: { direct: true, reused: false } }
      await bindCaller(live, async () => {
        expect(await answers.ask(['q'], api.send)).toBe(2)
      })
      expect(await answers.ask(['q'], api.send)).toBe(2)
    })
  })

  it('serves an answer half a minute, and drops it on a change', async () => {
    vi.useFakeTimers({ now: 0 })
    const api = new Api()
    const answers = governed()
    await commandScope(async () => {
      await answers.ask(['q'], api.send)
      vi.setSystemTime(29_000)
      expect(await answers.ask(['q'], api.send)).toBe(1)
      vi.setSystemTime(30_000)
      expect(await answers.ask(['q'], api.send)).toBe(2)
      answers.changed('any/path', FileChangeKind.UPDATE)
      expect(await answers.ask(['q'], api.send)).toBe(3)
    })
  })

  it('lets old answers give way to new ones', async () => {
    const page = JSON.stringify('x'.repeat(3 << 20))
    const answers = governed()
    const asked: string[] = []
    await commandScope(async () => {
      for (const name of ['a', 'b', 'c', 'c', 'b', 'a']) {
        await answers.ask([name], () => {
          asked.push(name)
          return Promise.resolve(page)
        })
      }
    })
    expect(asked).toEqual(['a', 'b', 'c', 'a'])
  })
})

describe('FoundPaths', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  function foundPaths(): FoundPaths {
    const found = new FoundPaths()
    found.govern({ policy: ReadPolicy.BOUNDED, ttl: 600 })
    return found
  }

  it('counts a look for a second, and knows a folder for longer', async () => {
    vi.useFakeTimers({ now: 0 })
    const found = foundPaths()
    await commandScope(() => {
      found.note('a', true)
      found.note('b', false)
      expect([found.look('a'), found.look('b')]).toEqual([true, false])
      expect([found.look('c'), found.folder('b')]).toEqual([null, false])
      vi.setSystemTime(1_000)
      expect([found.look('a'), found.look('b')]).toEqual([null, null])
      expect(found.folder('a')).toBe(true)
      vi.setSystemTime(30_000)
      expect(found.folder('a')).toBe(false)
      return Promise.resolve()
    })
  })

  it('has a path written make the folders above it, and unmake none', async () => {
    const found = foundPaths()
    await commandScope(() => {
      found.note('a', true)
      for (const path of ['a/b', 'a/b/c', 'a/b/c/d', 'z']) found.note(path, false)
      found.changed('a/b/c', FileChangeKind.CREATE)
      expect(found.folder('a')).toBe(true)
      expect(['a/b', 'a/b/c', 'a/b/c/d', 'z'].map((path) => found.look(path))).toEqual([
        null,
        null,
        null,
        false,
      ])
      return Promise.resolve()
    })
  })

  it.each([
    ['a/b', ['z']],
    ['', []],
    [null, []],
  ])('has the removal of %s take the folders around it', async (path, left) => {
    const found = foundPaths()
    await commandScope(() => {
      const folders = ['a', 'a/b', 'a/b/c', 'z']
      for (const folder of folders) found.note(folder, true)
      found.changed(path, FileChangeKind.DELETE)
      expect(folders.filter((folder) => found.folder(folder))).toEqual(left)
      return Promise.resolve()
    })
  })

  it("drops what the others found when a command's change lands", async () => {
    const found = foundPaths()
    let note = (): void => undefined
    let change = (): void => undefined
    const noted = new Promise<void>((resolve) => (note = resolve))
    const changed = new Promise<void>((resolve) => (change = resolve))
    const looks = commandScope(async () => {
      found.note('a', false)
      note()
      await changed
      return found.look('a')
    })
    const writes = commandScope(async () => {
      await noted
      found.note('b', true)
      found.changed('a/x', FileChangeKind.CREATE)
      change()
      return found.folder('b')
    })
    expect(await Promise.all([looks, writes])).toEqual([null, true])
  })
})
