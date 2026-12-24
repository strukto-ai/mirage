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

import { AsyncLocalStorage, createHook } from 'node:async_hooks'

/**
 * Node's names for work that ends when a thread, the disk, the network or a
 * process says so. `RANDOMBYTESREQUEST` is left out: Node uses it for
 * `crypto.randomUUID` and `getRandomValues` too, which answer at once.
 */
const REAL_WAITS: ReadonlySet<string> = new Set([
  'BLOBREADER',
  'CIPHERREQUEST',
  'DERIVEBITSREQUEST',
  'FSREQCALLBACK',
  'FSREQPROMISE',
  'GETADDRINFOREQWRAP',
  'GETNAMEINFOREQWRAP',
  'HASHREQUEST',
  'HTTPCLIENTREQUEST',
  'KEYGENREQUEST',
  'KEYPAIRGENREQUEST',
  'MESSAGEPORT',
  'PBKDF2REQUEST',
  'PIPECONNECTWRAP',
  'PROCESSWRAP',
  'QUERYWRAP',
  'SCRYPTREQUEST',
  'SIGNREQUEST',
  'TCPCONNECTWRAP',
  'TLSWRAP',
  'UDPWRAP',
  'WORKER',
  'ZLIB',
])

/** Notes the real waits that begin inside `during`, for the driver to refuse. */
export class RealWaits {
  private readonly inside = new AsyncLocalStorage<true>()
  private first: string | null = null
  private refused = false

  async during<T>(work: () => Promise<T>): Promise<T> {
    const hook = createHook({
      init: (_id, kind) => {
        if (this.first !== null || !REAL_WAITS.has(kind) || this.inside.getStore() !== true) return
        this.first = `${kind}\n${new Error('it began').stack ?? ''}`
      },
    })
    hook.enable()
    try {
      return await this.inside.run(true, work)
    } finally {
      hook.disable()
    }
  }

  /** Throws once, for the first real wait, so that the cleanups after it still run. */
  refuse(): void {
    if (this.first === null || this.refused) return
    this.refused = true
    throw new Error(`a real wait, which the virtual clock cannot order: ${this.first}`)
  }
}
