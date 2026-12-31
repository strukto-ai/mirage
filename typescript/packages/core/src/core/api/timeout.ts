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

import { DEFAULT_TIMEOUT } from './constants.ts'

/**
 * `fetchFn` (the global fetch, read per call, when absent) bounded by how
 * long a request may wait on the server: to connect and answer, then for
 * each chunk of the body the caller asks for. The clock restarts when the
 * headers arrive and on every chunk, and stops while the caller is not
 * reading, once the body ends and when the caller cancels it, so a download
 * that keeps flowing is never cut off. A request that waits longer fails
 * with a `TimeoutError` DOMException. The body is relayed, locking the
 * original only while a read is pending, so a body drained, failed or
 * cancelled is left unlocked; the relay keeps the original's `url` and
 * `redirected`. Python's twin is `stall_timeout`, which aiohttp spells as
 * sock_connect and sock_read.
 */
export function stallTimeout(
  seconds: number = DEFAULT_TIMEOUT,
  fetchFn?: typeof fetch,
): typeof fetch {
  const send: typeof fetch = fetchFn ?? ((input, init) => fetch(input, init))
  return async (input, init) => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const stop = (): void => {
      clearTimeout(timer)
    }
    const arm = (): void => {
      stop()
      timer = setTimeout(
        () => {
          controller.abort(new DOMException(`no progress for ${String(seconds)}s`, 'TimeoutError'))
        },
        Math.min(seconds * 1000, 2 ** 31 - 1),
      )
    }
    const timedOut = (err: unknown): unknown =>
      controller.signal.aborted ? controller.signal.reason : err
    const signal =
      init?.signal == null ? controller.signal : AbortSignal.any([init.signal, controller.signal])
    arm()
    let response: Response
    try {
      response = await send(input, { ...init, signal })
    } catch (err) {
      throw timedOut(err)
    } finally {
      stop()
    }
    const source = response.body
    if (source == null || [204, 205, 304].includes(response.status)) return response
    let reading: ReadableStreamDefaultReader<Uint8Array> | undefined
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(sink) {
          const reader = source.getReader()
          reading = reader
          arm()
          try {
            const result = await reader.read()
            if (result.done) sink.close()
            else sink.enqueue(result.value)
          } catch (err) {
            throw timedOut(err)
          } finally {
            stop()
            reading = undefined
            reader.releaseLock()
          }
        },
        async cancel(reason) {
          stop()
          await (reading ?? source).cancel(reason)
        },
      },
      { highWaterMark: 0 },
    )
    const relayed = new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
    Object.defineProperties(relayed, {
      url: { value: response.url },
      redirected: { value: response.redirected },
    })
    return relayed
  }
}
