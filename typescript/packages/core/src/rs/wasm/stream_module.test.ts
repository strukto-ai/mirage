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

import type { util } from 'zod'
import { describe, expect, it, vi } from 'vitest'
import { StreamRefusal } from '../errors.ts'
import { OpenStream } from '../stream.ts'
import type * as Streams from '../stream.ts'
import { StreamModule, compiledModule } from './stream_module.ts'
import type * as Binding from './stream_module.ts'

const DECODE = { mode: 'decode', ignore_garbage: false }

// The instance a stream runs on.
function instance(stream: unknown): unknown {
  return (stream as { exports: unknown }).exports
}

async function open(
  module: StreamModule,
  kind: string,
  config: Readonly<Record<string, util.JSONType>>,
): Promise<OpenStream> {
  await module.ready()
  return new OpenStream(kind, config, false, module)
}

function memory(stream: unknown): WebAssembly.Memory {
  return (instance(stream) as { memory: WebAssembly.Memory }).memory
}

describe('stream lifetime', () => {
  it('detaches a retained closed wrapper and keeps a concurrent stream usable', async () => {
    const module = new StreamModule(compiledModule())
    const closed = await open(module, 'base64', DECODE)
    const live = await open(module, 'base64', DECODE)
    const grown = instance(closed)
    memory(closed).grow(513)
    closed.close()
    closed.close()
    expect(closed.live).toBe(false)
    expect(() => closed.finish()).toThrow('stream is closed')
    const same = await open(module, 'base64', DECODE)
    expect(instance(same)).toBe(grown)
    same.close()
    expect(new TextDecoder().decode(live.feed(new TextEncoder().encode('aGk=')))).toBe('hi')
    expect(live.finish().length).toBe(0)
    live.close()
    const fresh = await open(module, 'base64', DECODE)
    expect(instance(fresh)).not.toBe(grown)
    fresh.close()
  })

  it('respects each module recycling threshold after asynchronous readiness', async () => {
    for (const recycle of [1, 128 * 1024 * 1024]) {
      const module = new StreamModule(compiledModule(), recycle)
      const stream = new OpenStream('base64', DECODE, false, module)
      const original = instance(stream)
      memory(stream).grow(513)
      stream.close()
      await module.ready()
      const next = new OpenStream('base64', DECODE, false, module)
      expect(instance(next) === original).toBe(recycle > 64 * 1024 * 1024)
      next.close()
    }
  })

  it('allocates one instance on demand on a synchronous host', async () => {
    const module = new StreamModule(compiledModule())
    const make = vi.spyOn(WebAssembly, 'instantiate')
    try {
      await Promise.all([module.ready(), module.ready()])
      const stream = await open(module, 'base64', DECODE)
      expect(make).toHaveBeenCalledTimes(1)
      memory(stream).grow(513)
      stream.close()
      expect(make).toHaveBeenCalledTimes(1)
      const fresh = await open(module, 'base64', DECODE)
      expect(make).toHaveBeenCalledTimes(2)
      fresh.close()
    } finally {
      make.mockRestore()
    }
  })

  it('detaches a trapped wrapper and replaces the poisoned instance', async () => {
    const module = new StreamModule(compiledModule())
    const stream = await open(module, 'base64', DECODE)
    const sibling = await open(module, 'base64', DECODE)
    const poisoned = instance(stream) as {
      mirage_rs_args(len: number): number
    }
    expect(() => poisoned.mirage_rs_args(0xffffffff)).toThrow(WebAssembly.RuntimeError)
    expect(() => {
      sibling.close()
    }).toThrow(WebAssembly.RuntimeError)
    expect(sibling.live).toBe(false)
    const fresh = await open(module, 'base64', DECODE)
    expect(() => stream.feed(new Uint8Array())).toThrow(WebAssembly.RuntimeError)
    expect(stream.live).toBe(false)
    stream.close()
    expect(instance(fresh)).not.toBe(poisoned)
    expect(new TextDecoder().decode(fresh.feed(new TextEncoder().encode('aGk=')))).toBe('hi')
    fresh.close()
  })

  it('replaces an instance that stopped as a stream opened', async () => {
    const module = new StreamModule(compiledModule())
    const beside = await open(module, 'base64', DECODE)
    const poisoned = instance(beside) as { mirage_rs_args(len: number): number }
    expect(() => poisoned.mirage_rs_args(0xffffffff)).toThrow(WebAssembly.RuntimeError)
    expect(() => new OpenStream('base64', DECODE, false, module)).toThrow(WebAssembly.RuntimeError)
    const fresh = new OpenStream('base64', DECODE, false, module)
    expect(instance(fresh)).not.toBe(poisoned)
    expect(new TextDecoder().decode(fresh.feed(new TextEncoder().encode('aGk=')))).toBe('hi')
    fresh.close()
  })

  // Where the stack runs out moves with how deep the dive starts: in a call, or
  // in what follows one that ran out.
  it('replaces an instance the stack ran out in', async () => {
    for (let depth = 0; depth < 50; depth++) {
      const module = new StreamModule(compiledModule())
      const beside = await open(module, 'base64', DECODE)
      // Out of stack, then a stream opened from each frame on the way back
      // until one opens: the first few run out of it, most in the module.
      const dive = (): boolean => {
        let opened = false
        try {
          opened = dive()
        } catch (err) {
          if (!(err instanceof RangeError)) throw err
        }
        if (opened) return true
        try {
          new OpenStream('base64', DECODE, false, module).close()
          return true
        } catch (err) {
          if (err instanceof RangeError) return false
          throw err
        }
      }
      const from = (above: number): boolean => (above === 0 ? dive() : from(above - 1))
      expect(from(depth)).toBe(true)
      const fresh = new OpenStream('base64', DECODE, false, module)
      expect(new TextDecoder().decode(fresh.feed(new TextEncoder().encode('aGk=')))).toBe('hi')
      fresh.close()
      beside.close()
    }
  })

  it('gives back what a refused stream grew, once nothing is open', async () => {
    const module = new StreamModule(compiledModule(), 4 * 1024 * 1024)
    const beside = await open(module, 'base64', DECODE)
    const grown = instance(beside)
    const refused = (): OpenStream =>
      new OpenStream('base64', { mode: 'x'.repeat(8 * 1024 * 1024) }, false, module)
    expect(refused).toThrow(StreamRefusal)
    const same = new OpenStream('base64', DECODE, false, module)
    expect(instance(same)).toBe(grown)
    same.close()
    beside.close()
    expect(refused).toThrow(StreamRefusal)
    const fresh = new OpenStream('base64', DECODE, false, module)
    expect(memory(fresh).buffer.byteLength).toBeLessThan(4 * 1024 * 1024)
    fresh.close()
  })
})

describe('adoptModule', () => {
  const bundle = async (): Promise<typeof Binding & typeof Streams> => {
    vi.resetModules()
    vi.doMock('#mirage-rs-wasm', () => ({
      default: () => {
        throw new Error('a worker runs on the module its page hands it')
      },
      AHEAD: false,
    }))
    try {
      return { ...(await import('./stream_module.ts')), ...(await import('../stream.ts')) }
    } finally {
      vi.doUnmock('#mirage-rs-wasm')
      vi.resetModules()
    }
  }
  const decoded = (stream: { feed(c: Uint8Array): Uint8Array; finish(): Uint8Array }): string =>
    new TextDecoder().decode(
      new Uint8Array([...stream.feed(new TextEncoder().encode('aGk=')), ...stream.finish()]),
    )

  it('runs a bundle without the bytes on the module the page compiled', async () => {
    const page = compiledModule()
    const worker = await bundle()
    worker.adoptModule(page)
    expect(worker.compiledModule()).toBe(page)
    const sync = worker.openStreamSync('base64', DECODE)
    const async = await worker.openStream('base64', DECODE)
    try {
      expect(decoded(sync)).toBe('hi')
      expect(decoded(async)).toBe('hi')
    } finally {
      sync.close()
      async.close()
    }
  })

  it('a bundle without the bytes has no module of its own', async () => {
    const worker = await bundle()
    await expect(worker.openStream('base64', DECODE)).rejects.toThrow(
      'a worker runs on the module its page hands it',
    )
  })
})
