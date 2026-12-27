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
import { serviceWorker } from '../../../tests/runtime/python/pyodide/fixtures/service_worker.ts'
import { enoent } from '../../errors/fs.ts'
import type { VfsRequest } from '../python/pyodide/types.ts'
import {
  answerOverBridge,
  bridged,
  failureText,
  FORMAT,
  PARAM,
  requestOverBridge,
  respond,
} from './transport.ts'

const PAGE = 'https://app.test/index.html'
const ID = '00000000-0000-4000-8000-000000000001'

interface Held {
  status: number
  body: ArrayBuffer
  format: string | null
}

// A synchronous request answered from what the test already took from the
// service worker; a real one blocks until the service worker answers.
function xhrAnswering(held: Held): unknown {
  return class {
    status = 0
    response: ArrayBuffer | null = null
    responseType = ''
    open(_method: string, url: string, async: boolean): void {
      expect(url).toBe(`${PAGE}?${PARAM}=wait&id=${ID}`)
      expect(async).toBe(false)
    }
    send(): void {
      this.status = held.status
      this.response = held.body
    }
    getResponseHeader(name: string): string | null {
      return name === FORMAT ? held.format : null
    }
  }
}

/** One call carried the way a worker without shared memory makes it. */
async function bridgedCall(operation: () => Promise<unknown>): Promise<unknown> {
  const sw = serviceWorker()
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => sw.fetch(new Request(url, init)))
  vi.spyOn(crypto, 'randomUUID').mockReturnValue(ID)
  await answerOverBridge(PAGE, ID, operation)
  const waited = await sw.fetch(new Request(`${PAGE}?${PARAM}=wait&id=${ID}`))
  if (waited === null) throw new Error('the service worker let the wait through')
  vi.stubGlobal(
    'XMLHttpRequest',
    xhrAnswering({
      status: waited.status,
      body: await waited.arrayBuffer(),
      format: waited.headers.get(FORMAT),
    }),
  )
  const posted: VfsRequest[] = []
  const value = requestOverBridge(
    (message) => posted.push(message),
    { op: 'files' as const, path: '/a', method: 'stat' as const, args: ['/a'] },
    PAGE,
  )
  expect(posted).toEqual([
    { op: 'files', path: '/a', method: 'stat', args: ['/a'], kind: 'vfs', id: ID },
  ])
  return value
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('the shared memory bridge', () => {
  const capacity = 64 * 1024
  const header = 16

  it('takes worker signals across a split UTF-8 character and reuses a full buffer', async () => {
    const buffer = new SharedArrayBuffer(header + capacity)
    const cells = new Int32Array(buffer, 0, 4)
    const chunks: Uint8Array[] = []
    const woken: number[] = []
    const signal = Atomics.notify
    vi.spyOn(Atomics, 'notify').mockImplementation(() => {
      chunks.push(new Uint8Array(buffer, header, cells[2]).slice())
      queueMicrotask(() => {
        Atomics.store(cells, 0, 0)
        woken.push(signal(cells, 0))
      })
      return 0
    })
    const text = 'x'.repeat(capacity - 2) + '🌐'
    await respond(buffer, () => Promise.resolve(text))
    expect(cells[3]).toBe(0)
    expect(chunks.map((chunk) => chunk.length)).toEqual([capacity, 4])
    const joined = new Uint8Array(Atomics.load(cells, 1))
    for (const [index, chunk] of chunks.entries()) joined.set(chunk, index * capacity)
    expect(new TextDecoder().decode(joined)).toBe(JSON.stringify(text))
    const bytes = new Uint8Array(capacity).fill(255)
    await respond(buffer, () => Promise.resolve(bytes))
    expect(cells[3]).toBe(1)
    expect(chunks).toHaveLength(3)
    expect(chunks[2]).toEqual(bytes)
    if ('waitAsync' in Atomics) expect(woken).toEqual([1, 1, 1])
  })

  it('stops sending chunks when the worker interrupts a transfer', async () => {
    const buffer = new SharedArrayBuffer(header + capacity)
    const cells = new Int32Array(buffer, 0, 4)
    const signal = Atomics.notify
    const sent = vi.spyOn(Atomics, 'notify').mockImplementation(() => {
      queueMicrotask(() => {
        Atomics.store(cells, 0, -1)
        signal(cells, 0)
      })
      return 0
    })
    await respond(buffer, () => Promise.resolve(new Uint8Array(capacity + 1)))
    expect(sent).toHaveBeenCalledOnce()
    expect(cells[0]).toBe(-1)
  })

  it('polls on a timer when asynchronous atomic waits are unavailable', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('Atomics', Object.create(Atomics, { waitAsync: { value: undefined } }))
    const buffer = new SharedArrayBuffer(header + capacity)
    const cells = new Int32Array(buffer, 0, 4)
    const sent = vi.spyOn(Atomics, 'notify').mockImplementation(() => {
      setTimeout(() => Atomics.store(cells, 0, 0), 0)
      return 0
    })
    const pending = respond(buffer, () => Promise.resolve(new Uint8Array(capacity + 1)))
    await vi.runAllTimersAsync()
    await pending
    expect(sent).toHaveBeenCalledTimes(2)
    expect(cells[2]).toBe(1)
    expect(cells[0]).toBe(0)
  })
})

describe('the service worker bridge', () => {
  it('carries a value and raw bytes from the host to the worker', async () => {
    expect(await bridgedCall(() => Promise.resolve({ size: 3, isDir: false }))).toEqual({
      size: 3,
      isDir: false,
    })
    expect(await bridgedCall(() => Promise.resolve(new Uint8Array([0, 255, 7])))).toEqual(
      new Uint8Array([0, 255, 7]),
    )
    expect(await bridgedCall(() => Promise.resolve(undefined))).toBeUndefined()
  })

  it('raises the host failure in the worker with its errno', async () => {
    const call = bridgedCall(() => Promise.reject(enoent('/a')))
    await expect(call).rejects.toThrow(expect.objectContaining({ code: 'ENOENT' }))
  })

  it('fails the call when no service worker answers it', () => {
    vi.stubGlobal(
      'XMLHttpRequest',
      xhrAnswering({ status: 404, body: new ArrayBuffer(0), format: null }),
    )
    vi.spyOn(crypto, 'randomUUID').mockReturnValue(ID)
    const stat = { op: 'files' as const, path: '/a', method: 'stat' as const, args: ['/a'] }
    expect(() => requestOverBridge(() => undefined, stat, PAGE)).toThrow(
      "the guest worker's file bridge answered 404",
    )
  })

  it('tells a page its service worker answers from one whose server ignores the parameter', async () => {
    const sw = serviceWorker()
    vi.stubGlobal('fetch', (url: string) => sw.fetch(new Request(url)))
    expect(await bridged(PAGE)).toBe(true)
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('<!doctype html>')))
    expect(await bridged(PAGE)).toBe(false)
  })
})

describe('failureText', () => {
  it("prints an Error's message", () => {
    expect(failureText(new RangeError('boom'))).toBe('boom')
  })

  it('names a plain object instead of printing [object Object]', () => {
    const exit = { name: 'ExitStatus', message: 'Program terminated with exit(1)', status: 1 }
    expect(failureText(exit)).toBe('ExitStatus: Program terminated with exit(1)')
    expect(failureText({ message: 'no name' })).toBe('no name')
  })

  it('lists the keys of an object with neither a name nor a message', () => {
    expect(failureText({ status: 7, signal: 'SIGKILL' })).toBe(
      'an object with keys: status, signal',
    )
    expect(failureText({})).toBe('an object with keys: (none)')
  })

  it('prints a primitive as it is', () => {
    expect(failureText('unwind')).toBe('unwind')
    expect(failureText(null)).toBe('null')
  })
})
