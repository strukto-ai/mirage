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

import { describe, it, expect } from 'vitest'
import { stallTimeout } from './timeout.ts'

const TARGET = 'https://api.test/v1/thing'

describe('stallTimeout', () => {
  // A body that drips one byte after each gap, and errors with the request's
  // abort reason the way a real fetch body does.
  function drip(gapsMs: readonly number[]): typeof fetch {
    return (_input, init) => {
      const signal = init?.signal
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          signal?.addEventListener('abort', () => {
            controller.error(signal.reason)
          })
          for (const gap of gapsMs) {
            await new Promise((done) => setTimeout(done, gap))
            if (signal?.aborted === true) return
            controller.enqueue(new Uint8Array([120]))
          }
          controller.close()
        },
      })
      return Promise.resolve(new Response(body))
    }
  }

  it('lets a body that keeps flowing outlive the bound', async () => {
    const response = await stallTimeout(0.05, drip([20, 20, 20, 20, 20]))(TARGET)
    expect(await response.text()).toBe('xxxxx')
  })

  it('fails a body that stops flowing at the bound', async () => {
    const response = await stallTimeout(0.05, drip([0, 500]))(TARGET)
    await expect(response.text()).rejects.toMatchObject({ name: 'TimeoutError' })
  })

  it('hands back a 204 that Chrome gives an empty body', async () => {
    const response = await stallTimeout(0.05, () => {
      const reply = new Response(null, { status: 204 })
      Object.defineProperty(reply, 'body', { value: new ReadableStream() })
      return Promise.resolve(reply)
    })(TARGET)
    expect(response.status).toBe(204)
  })
})
