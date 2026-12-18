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

import type { MachinePipe } from './types.ts'

/** The nominal pipe-transport brand (Python's PipeTransportMixin). */
export const PIPE_TRANSPORT: unique symbol = Symbol.for('mirage.pipeTransport')

/**
 * A machine that holds a command's stdin and stdout open, byte for byte:
 * what a `mountType` serves the workspace through.
 */
export interface PipeTransport {
  readonly [PIPE_TRANSPORT]: true
  /**
   * Start a command in the machine with its stdin and stdout held open, its
   * environment and working directory set as the machine's exec sets a
   * run's.
   *
   * @param command the shell command.
   * @param env the merged environment; none when unset.
   * @param cwd the working directory, passed through verbatim; null starts
   *   it where the machine starts a command, as a `mountType`'s helper is.
   */
  openPipe(command: string, env?: Record<string, string>, cwd?: string | null): Promise<MachinePipe>
}

/** Whether this machine carries the pipe transport. */
export function isPipeTransport<T extends object>(machine: T): machine is T & PipeTransport {
  return (machine as Partial<PipeTransport>)[PIPE_TRANSPORT] === true
}
