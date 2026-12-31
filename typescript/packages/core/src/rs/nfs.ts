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

import type { JsonValue } from '../types.ts'
import { NFSServer } from './wasm/nfs_server.ts'

/** A file operation a call waits on, for the host to run on its mount core. */
export interface NFSRequest {
  readonly id: number
  readonly op: 'getattr' | 'readdir' | 'read' | 'readlink'
  readonly path: string
  readonly offset?: number
  readonly size?: number
  readonly after?: string
  readonly limit?: number
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/**
 * The mirage-rs NFSv3 server, which does no I/O of its own: the host feeds
 * it each connection's bytes, runs the file operations `requests` names,
 * and hands each result back through `complete`. Mirrors Python's NFSEngine.
 */
export class NFSEngine {
  private constructor(private readonly server: NFSServer) {}

  /**
   * Open a server: `exportPath` is the path a client mounts, `generation` is
   * stamped into every file handle (one from another generation is stale),
   * and `port` is the port the host listens on.
   */
  static async open(exportPath: string, generation: number, port: number): Promise<NFSEngine> {
    const config = { export: exportPath, generation, port }
    return new NFSEngine(await NFSServer.open(encoder.encode(JSON.stringify(config))))
  }

  /** Take what connection `conn` sent; returns the replies it answers at once. */
  feed(conn: number, data: Uint8Array): Uint8Array {
    return this.server.feed(conn, data)
  }

  /** The file operations calls wait on, each with its `id`. */
  requests(): NFSRequest[] {
    return JSON.parse(decoder.decode(this.server.requests())) as NFSRequest[]
  }

  /**
   * Hand back one request's result: `{error: 'ENOENT'}`, or what it asked for
   * (`attrs`, `entries`, `target`), and the bytes a read returned. Returns the
   * call's connection (null once it has closed) and its reply once it has one.
   */
  complete(
    id: number,
    reply: Record<string, JsonValue>,
    data: Uint8Array = new Uint8Array(),
  ): [number | null, Uint8Array] {
    return this.server.complete(id, encoder.encode(JSON.stringify(reply)), data)
  }

  /** Forget connection `conn` and the calls it has out. */
  close(conn: number): void {
    this.server.close(conn)
  }

  /** Free the server. */
  dispose(): void {
    this.server.dispose()
  }
}
