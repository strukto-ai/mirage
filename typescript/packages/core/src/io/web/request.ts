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

import { createAsyncContext } from '../../utils/async_context.ts'

/** One incoming request a host answers, compared by identity. */
export type IncomingRequest = Readonly<Record<never, never>>

const requests = createAsyncContext<IncomingRequest>()

/**
 * Run `answer` as one incoming request. An edge runtime cancels a socket's
 * I/O once the request that opened it is answered, so a client holding one
 * opens it again for the next request; a host that never binds a request
 * keeps its sockets for as long as it likes.
 */
export function inRequest<T>(answer: () => Promise<T>): Promise<T> {
  return Promise.resolve(requests.run({}, answer))
}

/** The request being answered now, or null on a host that binds none. */
export function currentRequest(): IncomingRequest | null {
  return requests.getStore() ?? null
}

/**
 * `answer` run inside the request being answered, or as a request of its
 * own when none is bound, as when a worker calls a workspace itself rather
 * than through the Cloudflare app. A call never outlives the request that makes
 * it, so a socket it opens is not left for a later one.
 */
export function withinRequest<T>(answer: () => Promise<T>): Promise<T> {
  return currentRequest() === null ? inRequest(answer) : answer()
}

/**
 * The open clients of one service: one that every call outside a request
 * shares, as on Node, and one for each incoming request, let go with it, since
 * an edge runtime cancels a socket with the request that opened it.
 */
export class RequestClients<T> {
  private shared: Promise<T> | null = null
  private perRequest = new WeakMap<IncomingRequest, Promise<T>>()

  /**
   * The client of the request being answered, opened on first use and again
   * once the last one failed to open or `open` called the `drop` it is given.
   */
  get(open: (drop: () => void) => Promise<T>): Promise<T> {
    const request = currentRequest()
    const current = this.slot(request)
    if (current !== null) return current
    const drop = (): void => {
      if (this.slot(request) !== pending) return
      if (request === null) this.shared = null
      else this.perRequest.delete(request)
    }
    const pending = open(drop)
    if (request === null) this.shared = pending
    else this.perRequest.set(request, pending)
    pending.catch(drop)
    return pending
  }

  /**
   * Let every client go and answer this request's, or the shared one outside a
   * request, for the caller to close: closing another request's from here is
   * I/O an edge runtime refuses.
   */
  take(): Promise<T> | null {
    const current = this.slot(currentRequest())
    this.shared = null
    this.perRequest = new WeakMap()
    return current
  }

  private slot(request: IncomingRequest | null): Promise<T> | null {
    return request === null ? this.shared : (this.perRequest.get(request) ?? null)
  }
}
