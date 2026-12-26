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

import {
  Channel,
  type JobConsole,
  JobOutput,
  JobSide,
  type OwnedStream,
  type StreamOwner,
} from '../../shell/console/index.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.execution.job.waits')

/**
 * A stream a child's descriptor writes: whose it is, null for its own stdout
 * or stderr as it was given them, and which. Mirrors Python's Held.
 */
export type Held = readonly [StreamOwner | null, Channel]

/**
 * What a child holds open of a capture: the streams its descriptors wrote
 * into the capture as it started, until its shell points every descriptor
 * elsewhere (`exec 2>/dev/null`), as bash's capture ends once each writer has
 * closed the pipe. Mirrors Python's Hold.
 */
export class Hold {
  readonly released: Promise<void>
  private release: () => void = () => undefined

  /** @param streams those streams. */
  constructor(readonly streams: readonly Held[]) {
    this.released = new Promise((resolve) => {
      this.release = resolve
    })
  }

  /**
   * Let go of the capture once none of the shell's descriptors writes a
   * stream that led into it.
   *
   * @param held the streams the shell's descriptors write now.
   */
  settle(held: readonly Held[]): void {
    for (const [owner, channel] of this.streams)
      if (held.some((stream) => stream[0] === owner && stream[1] === channel)) return
    this.release()
  }
}

/**
 * The background jobs and process substitutions started inside a capture
 * (`$( )`, a pipe stage), which the capture waits for before it ends: bash
 * reads the pipe until every writer has closed it, and a child holds it
 * open for as long as one of its streams leads into it.
 */
export class JobWaits {
  readonly ends: (() => Promise<void>)[] = []

  /**
   * @param output where the capture's jobs write, at its edge.
   * @param rest where the jobs of the shell the capture was made for write.
   * @param outer the capture that shell runs in.
   * @param channels what the capture reads there: stdout, and stderr too
   *   for a stage piped with `|&`.
   * @param gone resolves once the capture's reader has gone, as a pipe
   *   stage's does when the stage after it ends; null for a reader that
   *   reads to the end.
   */
  constructor(
    readonly output: JobOutput,
    private readonly rest: JobConsole,
    private readonly outer: JobWaits | null = null,
    private readonly channels: ReadonlySet<Channel> = new Set([Channel.STDOUT]),
    private readonly gone: (() => Promise<void>) | null = null,
  ) {}

  /**
   * The capture a job writing `stream` where `from` leads writes into: this
   * one, or one it runs in (`outer`) for a stream this one does not read,
   * stderr or a stream of the shell outside (`Outside`); null when it is
   * neither. A redirect on the way (`JobRoute`) may send it elsewhere; a
   * stream that no level on the way owns is counted, as it may be the
   * capture's.
   */
  reached(from: JobConsole, stream: Channel | OwnedStream): JobWaits | null {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    let waits: JobWaits | null = this
    let at = from
    let left = new Set([stream])
    while (waits !== null && left.size > 0) {
      while (at !== waits.output) {
        if (!(at instanceof JobOutput)) return waits
        left = at.passes(left)
        at = at.target
      }
      left = waits.output.passes(left)
      const { outside } = waits.output.target
      for (const reaching of left)
        if (
          typeof reaching === 'string'
            ? waits.channels.has(reaching)
            : outside?.owners.has(reaching.owner) !== true
        )
          return waits
      at = waits.rest
      waits = waits.outer
    }
    return null
  }

  /**
   * Count a child the capture has to outlast, until it ends or lets go of
   * the capture (`Hold`).
   *
   * @param ended resolves once the child has ended.
   * @param streams the streams the child's descriptors write into the
   *   capture as it starts.
   * @param job the child is a background job (`BytePipe.jobs`).
   */
  add(ended: () => Promise<void>, streams: readonly Held[], job = false): Hold {
    const hold = new Hold(streams)
    if (job) {
      const { target } = this.output
      // A substitution's jobs write beside what it runs, into the pipe that
      // takes both.
      const written = target instanceof JobSide ? target.terminal : target
      const pipe = written.pipeFor(Channel.STDOUT)
      if (pipe !== null) pipe.jobs = true
    }
    this.ends.push(() => {
      const finished = ended()
      // A wait that fails before the child lets go fails the join; one that
      // fails after is no longer the capture's.
      void hold.released.then(() =>
        finished.catch((error: unknown) => {
          logger.debug?.(`waiting for a child that let go failed ${String(error)}`)
        }),
      )
      return Promise.race([finished, hold.released])
    })
    return hold
  }

  /**
   * Return once every child writing into the capture has ended; what the
   * capture's other children write from then on goes to `rest`. Once its
   * reader has gone nobody waits for the end of what it reads, as bash's
   * pipeline does not wait for a job a stage left behind, so this returns
   * then and leaves the children writing where they did: a write past a
   * reader gone fails.
   */
  async join(): Promise<void> {
    const gone = this.gone === null ? null : this.gone().then(() => true)
    // A child added while this waits is still reached: the loop reads the
    // list as it grows.
    for (const ended of this.ends) {
      if (gone === null) await ended()
      else if (await Promise.race([ended().then(() => false), gone])) return
    }
    this.output.target = this.rest
  }
}
