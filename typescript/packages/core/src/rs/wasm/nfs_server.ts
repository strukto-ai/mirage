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

import { StreamRefusal } from '../errors.ts'
import { compiledModule } from './stream_module.ts'

/** The raw ABI mirage-rs-wasm exports for its NFS server. */
interface NFSExports {
  readonly memory: WebAssembly.Memory
  mirage_rs_args(len: number): number
  mirage_rs_error(handle: number): number
  mirage_rs_error_len(handle: number): number
  mirage_rs_nfs_open(configLen: number): number
  mirage_rs_nfs_buffer(handle: number, len: number): number
  mirage_rs_nfs_feed(handle: number, conn: number, len: number): number
  mirage_rs_nfs_requests(handle: number): number
  mirage_rs_nfs_complete(handle: number, id: number, replyLen: number, dataLen: number): number
  mirage_rs_nfs_output(handle: number): number
  mirage_rs_nfs_output_len(handle: number): number
  mirage_rs_nfs_error(handle: number): number
  mirage_rs_nfs_error_len(handle: number): number
  mirage_rs_nfs_disconnect(handle: number, conn: number): void
  mirage_rs_nfs_close(handle: number): void
}

const decoder = new TextDecoder()

/**
 * mirage-rs's NFSv3 server, bytes in and bytes out, on a wasm instance of its
 * own, so a long-lived server never holds the one streams share. Mirrors
 * Python's mirage._rs.NFSServer.
 */
export class NFSServer {
  private constructor(
    private readonly exports: NFSExports,
    private readonly handle: number,
  ) {}

  static async open(config: Uint8Array): Promise<NFSServer> {
    const instance = await WebAssembly.instantiate(compiledModule(), {})
    const exports = instance.exports as unknown as NFSExports
    const args = exports.mirage_rs_args(config.length)
    new Uint8Array(exports.memory.buffer, args, config.length).set(config)
    const handle = exports.mirage_rs_nfs_open(config.length)
    if (handle === 0) {
      const ptr = exports.mirage_rs_error(0)
      const message = decoder.decode(
        new Uint8Array(exports.memory.buffer, ptr, exports.mirage_rs_error_len(0)),
      )
      throw new StreamRefusal(message, new Uint8Array())
    }
    return new NFSServer(exports, handle)
  }

  feed(conn: number, data: Uint8Array): Uint8Array {
    this.put([data])
    if (this.exports.mirage_rs_nfs_feed(this.handle, conn, data.length) !== 0) throw this.refusal()
    return this.output()
  }

  requests(): Uint8Array {
    this.exports.mirage_rs_nfs_requests(this.handle)
    return this.output()
  }

  complete(id: number, reply: Uint8Array, data: Uint8Array): [number | null, Uint8Array] {
    this.put([reply, data])
    const conn = this.exports.mirage_rs_nfs_complete(this.handle, id, reply.length, data.length)
    if (conn === -2) throw this.refusal()
    return [conn === -1 ? null : conn, this.output()]
  }

  close(conn: number): void {
    this.exports.mirage_rs_nfs_disconnect(this.handle, conn)
  }

  /** Free the server, which Python's frees as its last reference goes. */
  dispose(): void {
    this.exports.mirage_rs_nfs_close(this.handle)
  }

  private put(parts: Uint8Array[]): void {
    const len = parts.reduce((sum, part) => sum + part.length, 0)
    const ptr = this.exports.mirage_rs_nfs_buffer(this.handle, len)
    const view = new Uint8Array(this.exports.memory.buffer, ptr, len)
    let at = 0
    for (const part of parts) {
      view.set(part, at)
      at += part.length
    }
  }

  private output(): Uint8Array {
    const ptr = this.exports.mirage_rs_nfs_output(this.handle)
    const len = this.exports.mirage_rs_nfs_output_len(this.handle)
    return new Uint8Array(this.exports.memory.buffer, ptr, len).slice()
  }

  private refusal(): StreamRefusal {
    const ptr = this.exports.mirage_rs_nfs_error(this.handle)
    const len = this.exports.mirage_rs_nfs_error_len(this.handle)
    return new StreamRefusal(
      decoder.decode(new Uint8Array(this.exports.memory.buffer, ptr, len)),
      new Uint8Array(),
    )
  }
}
