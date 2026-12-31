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
import { OpenStream } from '../stream.ts'

/**
 * Closes the streams of collected owners: a class instance here drops no
 * handle of its own, where Python's native stream closes as its last
 * reference goes.
 */
export const abandoned = new FinalizationRegistry<OpenStream>((stream) => {
  stream.close()
})

/**
 * A movable synchronous stream for an object a cache keeps, such as a compiled
 * matcher: it opens again on the live instance once the one it was on retired,
 * and closes when its owner is collected. A retired stream is unregistered, so
 * it never holds its instance's memory.
 */
export class MovableStream {
  private stream: OpenStream

  constructor(
    private readonly kind: string,
    private readonly config: Readonly<Record<string, util.JSONType>>,
  ) {
    this.stream = this.open()
  }

  /** Close the stream now rather than when its owner is collected. */
  close(): void {
    abandoned.unregister(this)
    this.stream.close()
  }

  /** The stream, opened again first when its instance retired. */
  get live(): OpenStream {
    if (!this.stream.live) {
      abandoned.unregister(this)
      this.stream = this.open()
    }
    return this.stream
  }

  private open(): OpenStream {
    const stream = new OpenStream(this.kind, this.config, true)
    abandoned.register(this, stream, this)
    return stream
  }
}
