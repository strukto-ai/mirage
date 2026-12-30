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

/** Why a decoder refused one input, in its program's words; `progress`
 * holds, for each reason, the input an xz decoder had taken and the output
 * it had made when it said it, which `xz -v` frames the line with, null
 * for a line xz says bare, and stays empty from the other codecs. Mirrors
 * Python's `GzipDataError`. */
export class GzipDataError extends Error {
  readonly reasons: readonly string[]
  readonly fatal: boolean

  constructor(
    reasons: readonly string[],
    fatal: boolean,
    readonly exitCode = 1,
    readonly keepsOutput = false,
    readonly firstHeader = false,
    readonly progress: readonly (readonly [number, number] | null)[] = [],
  ) {
    super(reasons.join('\n'))
    this.name = 'GzipDataError'
    this.reasons = reasons
    this.fatal = fatal
  }

  /** gzip's lines for the failure, the input named `label`. */
  render(label: string): string {
    return this.reasons.map((reason) => `${reason.split('{}').join(label)}\n`).join('')
  }
}

// Raised when symlink resolution exceeds the maximum hop count. Mirrors POSIX
// ELOOP (a loop such as `a -> b -> a` or an unbounded expansion such as
// `a -> a/x`). Command boundaries render this as the GNU strerror text
// "Too many levels of symbolic links".
export class CycleError extends Error {
  readonly path: string
  // The condition's name in the shared vocabulary (errors/classify.ts
  // keys on codes), so a loop stops degrading to EIO at the kernel and
  // guest boundaries, and the path a command line names for it.
  readonly code = 'ELOOP'
  readonly virtualPath: string

  constructor(path: string) {
    super(`too many levels of symbolic links: ${path}`)
    this.name = 'CycleError'
    this.path = path
    this.virtualPath = path
  }
}
