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
import { commandScope } from '../../cache/index/scope.ts'
import { MemoryBudget, runWithMemory } from '../../io/memory.ts'
import { bindCaller, currentCaller } from '../../context/session_context.ts'
import { FileChangeKind, ReadPolicy } from '../../types.ts'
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

  it('lets a body a read has had go first when memory runs low', async () => {
    const bodies = new ListingBodies()
    let stored = 0
    await commandScope(() =>
      runWithMemory(new MemoryBudget(8000, () => stored), () => {
        const keep = bodies.collector()
        keep('a', new Uint8Array(1000))
        keep('b', new Uint8Array(1000))
        expect(bodies.find('b')?.byteLength).toBe(1000)
        stored = 4000
        expect([bodies.has('a'), bodies.has('b')]).toEqual([true, false])
        return Promise.resolve()
      }),
    )
  })

  it('expires listed bodies from arrival, independent of hits', async () => {
    vi.useFakeTimers({ now: 0 })
    const bodies = new ListingBodies()
    bodies.govern({ policy: ReadPolicy.BOUNDED, ttl: 60 })
    await commandScope(() => {
      const keep = bodies.collector()
      vi.setSystemTime(10_000)
      keep('x', new Uint8Array([1]))
      // Half a minute at most, however long the mount keeps an answer.
      vi.setSystemTime(39_000)
      expect(bodies.find('x')).toEqual(new Uint8Array([1]))
      vi.setSystemTime(40_000)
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

  it.each([
    [1 << 20, 10],
    [8000, 2],
    [0, 0],
  ])('keeps a share of the memory left: of %d bytes, %d answers', async (limit, kept) => {
    for (const answer of ['1'.repeat(1000), `"${'漢'.repeat(332)}"`]) {
      const asked: number[] = []
      const answers = governed()
      const numbers = [...Array(10).keys()]
      await commandScope(() =>
        runWithMemory(new MemoryBudget(limit, () => 0), async () => {
          for (const number of [...numbers, ...numbers.reverse()]) {
            const got = await answers.ask([number], () => {
              asked.push(number)
              return Promise.resolve(answer)
            })
            expect(got).toBe(JSON.parse(answer))
          }
        }),
      )
      expect(asked).toHaveLength(20 - kept)
    }
  })

  it.each(['b', 'too large'])('lets old answers go when memory runs low: %s', async (then) => {
    const asked: string[] = []
    const answers = governed()
    let stored = 0
    const ask = (name: string): Promise<unknown> =>
      answers.ask([name], () => {
        asked.push(name)
        return Promise.resolve('1'.repeat(name === 'too large' ? 1001 : 1000))
      })
    await commandScope(() =>
      runWithMemory(new MemoryBudget(8000, () => stored), async () => {
        await ask('a')
        await ask('b')
        stored = 4000
        await ask(then)
        stored = 0
        await ask('b')
        await ask('a')
      }),
    )
    expect(asked.filter((name) => name !== 'too large')).toEqual(['a', 'b', 'a'])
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

  it.each(['{', '{"ok": false}'])('does not keep %s, an answer that is a failure', async (bad) => {
    const replies = [bad, '{"ok": true}']
    const answers = governed()
    const send = (): Promise<unknown> => Promise.resolve(replies.shift())
    const check = (answer: unknown): void => {
      if (!(answer as { ok: boolean }).ok) throw new Error('not ok')
    }
    await commandScope(async () => {
      await expect(answers.ask(['q'], send, check)).rejects.toThrow()
      expect(await answers.ask(['q'], send, check)).toEqual({ ok: true })
      expect(await answers.ask(['q'], send, check)).toEqual({ ok: true })
    })
  })

  /** A service whose every answer waits to be let go, or to be failed. */
  class Slow {
    readonly waiting: { answer: (text: string) => void; fail: (err: Error) => void }[] = []
    readonly send = (): Promise<string> =>
      new Promise((answer, fail) => this.waiting.push({ answer, fail }))
  }

  const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

  it.each(['answered', 'failed', 'stopped'])(
    'has a question asked twice at once wait for one answer (%s)',
    async (ends) => {
      const api = new Slow()
      const answers = governed()
      await commandScope(async () => {
        const [first, second] = [1, 2].map(() => answers.ask(['q'], api.send)) as [
          Promise<unknown>,
          Promise<unknown>,
        ]
        await settled()
        expect(api.waiting).toHaveLength(1)
        if (ends === 'answered') {
          api.waiting[0]?.answer('[1]')
          const both = await Promise.all([first, second])
          expect(both).toEqual([[1], [1]])
          expect(both[0]).not.toBe(both[1])
        } else if (ends === 'failed') {
          api.waiting[0]?.fail(new Error('no answer'))
          await expect(first).rejects.toThrow('no answer')
          await expect(second).rejects.toThrow('no answer')
        } else {
          // The one still waiting asks for itself.
          api.waiting[0]?.fail(new DOMException('stopped', 'AbortError'))
          await expect(first).rejects.toThrow('stopped')
          await settled()
          api.waiting[1]?.answer('[2]')
          expect(await second).toEqual([2])
        }
        // A failure is not kept.
        const third = answers.ask(['q'], api.send)
        await settled()
        expect(api.waiting).toHaveLength(ends === 'answered' ? 1 : 2)
        if (ends === 'failed') api.waiting[1]?.answer('[2]')
        expect(await third).toEqual([ends === 'answered' ? 1 : 2])
      })
    },
  )

  it.each(['a change', 'a live call'])(
    'has an answer on its way give way to a later one after %s',
    async (why) => {
      const api = new Slow()
      const answers = governed()
      await commandScope(async () => {
        const early = answers.ask(['q'], api.send)
        await settled()
        if (why === 'a change') answers.changed('any/path', FileChangeKind.UPDATE)
        const live = {
          ...currentCaller(),
          listingRead: { direct: why === 'a live call', reused: false },
        }
        const late = bindCaller(live, () => answers.ask(['q'], api.send))
        await settled()
        expect(api.waiting).toHaveLength(2)
        api.waiting[1]?.answer('"late"')
        expect(await late).toBe('late')
        api.waiting[0]?.answer('"early"')
        expect(await early).toBe('early')
        expect(await answers.ask(['q'], api.send)).toBe('late')
      })
    },
  )

  it.each([false, true])(
    'has a change drop what was answered before it (fails: %s)',
    async (fails) => {
      const api = new Api()
      const answers = governed()
      await commandScope(async () => {
        expect(await answers.ask(['q'], api.send)).toBe(1)
        const change = answers.change(() =>
          fails ? Promise.reject(new Error('timed out')) : Promise.resolve('done'),
        )
        if (fails) await expect(change).rejects.toThrow('timed out')
        else expect(await change).toBe('done')
        expect(await answers.ask(['q'], api.send)).toBe(2)
      })
    },
  )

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
      found.collector()('a', true)
      found.collector()('b', false)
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

  it('counts a path no longer than its mount lets it', async () => {
    vi.useFakeTimers({ now: 0 })
    const found = new FoundPaths()
    found.govern({ policy: ReadPolicy.BOUNDED, ttl: 0.5 })
    await commandScope(() => {
      found.collector()('a', true)
      vi.setSystemTime(400)
      expect([found.look('a'), found.folder('a')]).toEqual([true, true])
      vi.setSystemTime(500)
      expect([found.look('a'), found.folder('a')]).toEqual([null, false])
      return Promise.resolve()
    })
  })

  it('drops an answer a change overtook', async () => {
    const found = foundPaths()
    await commandScope(() => {
      const keep = found.collector()
      found.changed('a/b', FileChangeKind.DELETE)
      keep('a', true)
      keep('b', false)
      expect([found.folder('a'), found.look('b')]).toEqual([false, null])
      return Promise.resolve()
    })
  })

  it('has a path written make the folders above it, and unmake none', async () => {
    const found = foundPaths()
    await commandScope(() => {
      found.collector()('a', true)
      for (const path of ['a/b', 'a/b/c', 'a/b/c/d', 'z']) found.collector()(path, false)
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

  it('has a file written end what was known of its own path', async () => {
    const found = foundPaths()
    await commandScope(() => {
      for (const folder of ['a', 'a/b']) found.collector()(folder, true)
      // A folder made and a file written are reported alike.
      found.made('a/b')
      found.changed('a/b', FileChangeKind.CREATE)
      expect(['a', 'a/b'].map((path) => found.folder(path))).toEqual([true, true])
      found.changed('a/b', FileChangeKind.CREATE)
      expect(['a', 'a/b'].map((path) => found.folder(path))).toEqual([true, false])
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
      for (const folder of folders) found.collector()(folder, true)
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
      found.collector()('a', false)
      note()
      await changed
      return found.look('a')
    })
    const writes = commandScope(async () => {
      await noted
      found.collector()('b', true)
      found.changed('a/x', FileChangeKind.CREATE)
      change()
      return found.folder('b')
    })
    expect(await Promise.all([looks, writes])).toEqual([null, true])
  })
})
