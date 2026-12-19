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

import type { FsCondition } from '../../../errors/index.ts'
import { failureText } from '../../wasm/transport.ts'
import type { ErrnoCodes, FSHost } from './types.ts'

export class PyodideUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'PyodideUnavailableError'
  }
}

/**
 * A run bound to a workspace with no worker to run it in. The guest reaches
 * the mounts only through the worker's synchronous bridge, so without one
 * every file of every mount would have to be copied in before each run.
 *
 * Args:
 *   cause: what stopped the worker from starting, absent when the host
 *     has neither shared memory nor a service worker to reach it through.
 */
export function noWorker(cause?: unknown): PyodideUnavailableError {
  if (cause === undefined) {
    return new PyodideUnavailableError(
      'pyodide reaches the workspace only from its worker, which needs SharedArrayBuffer (a cross-origin isolated page) or a page that pyodide-sw.js controls',
    )
  }
  return new PyodideUnavailableError(`pyodide could not start its worker: ${failureText(cause)}`, {
    cause,
  })
}

/**
 * A run stopped because the worker passed its `maxMemory`. The worker is
 * gone with the run, so the next run starts a fresh one.
 *
 * Args:
 *   limit: the setting as configured, which the message names.
 */
export class PyodideMemoryError extends Error {
  constructor(limit: string) {
    super(`MemoryError: the run passed max_memory (${limit})`)
    this.name = 'PyodideMemoryError'
  }
}

// Condition -> the name the interpreter's own errno table knows it by.
// Identity except for mirage's own conditions: the interpreter calls
// "attribute not set" ENODATA and a lost conditional write ESTALE.
const CONDITION_KEY: Record<FsCondition, keyof ErrnoCodes> = {
  EBADF: 'EBADF',
  ENOENT: 'ENOENT',
  ENOTDIR: 'ENOTDIR',
  EISDIR: 'EISDIR',
  EEXIST: 'EEXIST',
  EACCES: 'EACCES',
  EPERM: 'EPERM',
  ENOTEMPTY: 'ENOTEMPTY',
  EXDEV: 'EXDEV',
  ENOTSUP: 'ENOTSUP',
  ELOOP: 'ELOOP',
  EINVAL: 'EINVAL',
  EIO: 'EIO',
  EBUSY: 'EBUSY',
  EROFS: 'EROFS',
  EFBIG: 'EFBIG',
  EDQUOT: 'EDQUOT',
  EPIPE: 'EPIPE',
  ENXIO: 'ENXIO',
  NO_XATTR: 'ENODATA',
  STALE_WRITE: 'ESTALE',
}

/**
 * Build the error a guest syscall should fail with.
 *
 * Both halves come from the running interpreter: the constructor so the
 * kernel recognizes it as an errno rather than a crash, and the number
 * so it is musl's and not a literal that happens to be right on Linux.
 * A name this build's table does not define answers EIO rather than
 * ErrnoError(undefined).
 *
 * Args:
 *   host: the Emscripten FS namespace supplying `ErrnoError`.
 *   codes: that interpreter's errno table (`pyodide.ERRNO_CODES`).
 *   code: name of the condition to report.
 */
export function errnoError(host: FSHost, codes: ErrnoCodes, code: FsCondition): Error {
  return new host.ErrnoError(codes[CONDITION_KEY[code]] ?? codes.EIO)
}
