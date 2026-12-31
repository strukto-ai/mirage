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

import type { IOResult } from '../../io/types.ts'
import { concat, startsWith } from '../../stdlib/bytes.ts'
import { EXIT_OUTCOME, KILLED_OUTCOME } from './constants.ts'
import { Channel } from './types.ts'

/** Outcome text for a job that ran to completion. */
export function exitOutcome(exitCode: number): string {
  return `${EXIT_OUTCOME}:${exitCode.toString()}`
}

/**
 * Outcome text for a job stopped by `signal`, answering 128 plus it, or the
 * status its program exited with after handling it.
 */
export function killedOutcome(exitCode: number, signal: number): string {
  return `${KILLED_OUTCOME}:${exitCode.toString()}:${signal.toString()}`
}

/**
 * `stdout`'s chunks, each after the stderr `io` gained while it was read, or
 * handed over as `stderrPieces`, so a command's errors keep their place among
 * its output (`cat a missing b 2>&1`). What `io` held when the stream started
 * waits for what comes next, or for after the stream: one command that returns
 * both at once keeps no order between them. What went out is cut off
 * `io.stderr` once the stream ends. A piece stays on `stderrPieces` until
 * then, so a `postCommand` policy hears it. Mirrors Python's interleaved.
 */
export async function* interleaved(
  stdout: AsyncIterable<Uint8Array>,
  io: IOResult,
): AsyncGenerator<[Channel, Uint8Array]> {
  const held = io.stderr
  const start = held instanceof Uint8Array ? held.byteLength : 0
  let sent: Uint8Array = new Uint8Array(0)
  const pieces: Uint8Array[] = []
  let told = 0
  io.stderrPieces = pieces
  // What `io` gained, then what it was handed, since the last chunk: a piece
  // sends what it held first, as that came before it.
  function* said(): Generator<[Channel, Uint8Array]> {
    const err = io.stderr
    const least = told < pieces.length ? 0 : start
    if (
      err instanceof Uint8Array &&
      err.byteLength > Math.max(sent.byteLength, least) &&
      startsWith(err, sent)
    ) {
      const grown = err.subarray(sent.byteLength)
      sent = err
      yield [Channel.STDERR, grown]
    }
    for (const piece of pieces.slice(told)) {
      told += 1
      yield [Channel.STDERR, piece]
    }
  }
  try {
    for await (const chunk of stdout) {
      yield* said()
      yield [Channel.STDOUT, chunk]
    }
    yield* said()
  } finally {
    io.stderrPieces = null
    const err = io.stderr
    if (sent.byteLength > 0 && err instanceof Uint8Array && startsWith(err, sent)) {
      const rest = err.subarray(sent.byteLength)
      io.stderr = rest.byteLength > 0 ? rest : null
    }
    if (told < pieces.length) {
      const rest = pieces.slice(told)
      const left = io.stderr
      io.stderr = concat(left instanceof Uint8Array ? [left, ...rest] : rest)
    }
  }
}
