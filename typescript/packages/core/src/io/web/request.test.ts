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
import { currentRequest, inRequest, RequestClients, withinRequest } from './request.ts'

describe('withinRequest', () => {
  it('binds a request of its own when none is bound', async () => {
    expect(currentRequest()).toBeNull()
    const first = await withinRequest(() => Promise.resolve(currentRequest()))
    const second = await withinRequest(() => Promise.resolve(currentRequest()))
    expect(first).not.toBeNull()
    expect(second).not.toBeNull()
    expect(first).not.toBe(second)
    expect(currentRequest()).toBeNull()
  })

  it('keeps the request already being answered', async () => {
    await inRequest(async () => {
      const outer = currentRequest()
      expect(await withinRequest(() => Promise.resolve(currentRequest()))).toBe(outer)
    })
  })
})

describe('RequestClients', () => {
  it('shares one client outside a request and keeps one per request', async () => {
    const clients = new RequestClients<number>()
    let opened = 0
    const open = (): Promise<number> => Promise.resolve((opened += 1))
    const twice = async (): Promise<number[]> => [await clients.get(open), await clients.get(open)]
    expect(await twice()).toEqual([1, 1])
    expect(await inRequest(twice)).toEqual([2, 2])
    expect(await inRequest(twice)).toEqual([3, 3])
    expect(await twice()).toEqual([1, 1])
  })

  it('opens again once a client failed to open or was dropped', async () => {
    const clients = new RequestClients<string>()
    await expect(clients.get(() => Promise.reject(new Error('refused')))).rejects.toThrow('refused')
    let lost = (): void => undefined
    const first = await clients.get((drop) => {
      lost = drop
      return Promise.resolve('first')
    })
    expect(first).toBe('first')
    lost()
    expect(await clients.get(() => Promise.resolve('second'))).toBe('second')
    // The first client's late failure leaves the one that replaced it.
    lost()
    expect(await clients.get(() => Promise.resolve('third'))).toBe('second')
  })

  it('takes the client to close and forgets the rest', async () => {
    const clients = new RequestClients<string>()
    expect(clients.take()).toBeNull()
    await clients.get(() => Promise.resolve('shared'))
    await inRequest(async () => {
      await clients.get(() => Promise.resolve('own'))
      expect(await clients.take()).toBe('own')
    })
    expect(clients.take()).toBeNull()
  })
})
