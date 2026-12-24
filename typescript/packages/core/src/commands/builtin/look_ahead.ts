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

import type { FileStat, PathSpec } from '../../types.ts'
import { closeQuietly } from '../../io/stream.ts'
import { runFirst } from '../../io/yield_budget.ts'

// How many files a walk names ahead of the one being read: a batch, and the
// half of one still being read when the next goes. And how many it may pass in
// finding them: a file a search has answered for needs no read.
const NAMED_AHEAD = 96
const PASSED_AHEAD = 4 * NAMED_AHEAD

/** What a walk may do with the files it has yet to read. Mirrors Python's `NextReads`. */
export interface NextReads {
  /** Whether the command still wants files read ahead. */
  readonly open: () => boolean
  /**
   * Name a file the walk reads next. False when it is not read ahead: the
   * search has its bytes, or its answer.
   */
  readonly name: (path: PathSpec, stat: FileStat | null) => boolean
  /** The command is at the next of the files named, and past the one before. */
  readonly reached: () => void
  /** Whether the walk may go on: not past a file that a limit may stop it at. */
  readonly room: () => boolean
  /**
   * Take a step of the walk, whose calls to the mount `ended` cancels. Python
   * cancels the walk's task. A promise has no cancel, so here each call needs
   * the signal, and `tests/sim/held_calls.test.ts` holds each one to check it.
   */
  readonly step: <R>(step: () => Promise<R>) => Promise<R>
  /** The command has ended, and what the walk still asks the mount for is refused. */
  readonly ended: () => void
}

interface Held<T> {
  readonly item: T
  readonly said: () => void
  readonly reads: boolean
  readonly named: boolean
}

/**
 * What a walk finds, in its order, with the next files it reads named before
 * the command reaches them, so they are read together. The walk alone decides
 * which files those are. Whatever it says on the way waits for the item it
 * came before. A walk that waits for a listing goes on while the command reads
 * what it has found.
 *
 * However the walk ends, the command hears of it once, after what the walk
 * found before. When the command ends first, the walk asks for nothing more,
 * the call it waits for is cancelled where the store supports it, and nothing
 * outlives the command. Mirrors Python's `look_ahead`.
 *
 * @param walk what the command searches, in order.
 * @param next where the files are named; null hands each item straight on.
 * @param file the file an item reads whole, null for one that reads none.
 * @param said takes what the walk has said since it was last asked, to be said
 *   when the command gets there.
 */
export async function* lookAhead<T>(
  walk: AsyncGenerator<T>,
  next: NextReads | null,
  file: (item: T) => readonly [PathSpec, FileStat | null] | null,
  said: () => () => void,
): AsyncGenerator<T> {
  const held: Held<T>[] = []
  const end: { reached: boolean; failure: { error: unknown } | null } = {
    reached: false,
    failure: null,
  }
  let named = 0
  const pull = async (): Promise<void> => {
    try {
      const step = await (next === null ? walk.next() : next.step(() => walk.next()))
      // The command ended while the walk was on its way here.
      if (end.reached) return
      end.reached = step.done === true
      if (step.done === true) return
      const read = next === null ? null : file(step.value)
      const ahead = read !== null && next?.name(...read) === true
      if (ahead) named += 1
      held.push({ item: step.value, said: said(), reads: read !== null, named: ahead })
    } catch (error) {
      end.reached = true
      end.failure = { error }
    }
  }
  const goesOn = (): boolean =>
    !end.reached &&
    named < NAMED_AHEAD &&
    held.length < PASSED_AHEAD &&
    next !== null &&
    next.open() &&
    next.room()
  let filling: Promise<void> | null = null
  let arrived = (): void => undefined
  const fill = async (): Promise<void> => {
    try {
      do {
        await pull()
        arrived()
      } while (goesOn())
    } catch (error) {
      end.reached = true
      end.failure = { error }
    } finally {
      filling = null
      arrived()
    }
  }
  try {
    for (;;) {
      if (filling === null && goesOn()) {
        filling = fill()
        await Promise.race([filling, runFirst()])
      } else if (filling === null && held.length === 0) await pull()
      if (held.length === 0 && filling !== null) {
        // The walk has nothing yet: wait for what it finds next, and for the
        // files it finds along with it.
        await new Promise<void>((resolve) => (arrived = resolve))
        await Promise.race([filling, runFirst()])
      }
      const found = held.shift()
      if (found === undefined) {
        if (end.reached) break
        continue
      }
      if (found.named) named -= 1
      if (found.reads) next?.reached()
      found.said()
      yield found.item
    }
    said()()
    if (end.failure !== null) throw end.failure.error
  } finally {
    end.reached = true
    next?.ended()
    await closeQuietly(walk)
    await filling
  }
}
