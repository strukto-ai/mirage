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
import { OnDemandModule } from './on_demand.ts'
import { StreamModule, compiledModule } from './stream_module.ts'

const DECODE = { mode: 'decode', ignore_garbage: false }

afterEach(() => {
  vi.restoreAllMocks()
})

function onDemand(): OnDemandModule {
  return new OnDemandModule(() => Promise.resolve({ default: compiledModule() }))
}

describe('OnDemandModule', () => {
  it('opens no stream for a wait that aborted, and one for a wait that did not', async () => {
    let arrive = (): void => undefined
    const instance = new Promise<void>((resolve) => {
      arrive = resolve
    })
    const ready = vi.spyOn(StreamModule.prototype, 'ready').mockReturnValue(instance)
    const open = vi.spyOn(StreamModule.prototype, 'open')
    const module = onDemand()
    const controller = new AbortController()
    const stopped = module.open('base64', DECODE, controller.signal)
    const kept = module.open('base64', DECODE)
    await vi.waitFor(() => {
      expect(ready).toHaveBeenCalledTimes(2)
    })
    controller.abort('stop')
    await expect(stopped).rejects.toMatchObject({ name: 'AbortError', cause: 'stop' })
    expect(open).not.toHaveBeenCalled()
    arrive()
    const stream = await kept
    expect(open).toHaveBeenCalledTimes(1)
    stream.close()
  })

  it('opens no stream when the abort lands as the instance does', async () => {
    const controller = new AbortController()
    const instance = Promise.resolve()
    vi.spyOn(StreamModule.prototype, 'ready').mockImplementation(() => {
      void instance.then(() => {
        controller.abort('stop')
      })
      return instance
    })
    const open = vi.spyOn(StreamModule.prototype, 'open')
    const stopped = onDemand().open('base64', DECODE, controller.signal)
    await expect(stopped).rejects.toMatchObject({ name: 'AbortError', cause: 'stop' })
    expect(open).not.toHaveBeenCalled()
  })
})
