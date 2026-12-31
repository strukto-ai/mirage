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

import { concat } from '../../stdlib/bytes.ts'
import {
  Channel,
  type ConsoleChunk,
  type OwnedStream,
  type ReadResult,
  type StreamOwner,
} from './types.ts'
import { END_OF_CONSOLE } from './constants.ts'
import type { BytePipe } from '../../io/pipe.ts'
import { RAMConsoleStore } from './ram.ts'
import type { ConsoleStore } from './store.ts'
import { decodeText, encodeText } from '../bytes.ts'

/**
 * What is around a pipe or a capture a child shell writes into: the
 * streams the child was handed that are not of its making (`3>&1` on a
 * group around the pipeline), which it writes past the pipe: who owns
 * them, and the console where they go on. Mirrors Python's Outside.
 */
export interface Outside {
  readonly console: JobConsole
  readonly owners: ReadonlySet<StreamOwner>
}

/**
 * Everything one job has printed, readable from any position.
 *
 * A job writes here as it runs, and any number of readers consume at
 * their own pace. A reader's whole state is one number, so readers cost
 * nothing, may join late, and may disappear without the console
 * noticing.
 */
export class JobConsole {
  private readonly backing: ConsoleStore
  private finishedFlag: boolean
  private boundProcess: string | null = null
  // Whether what this console takes on stderr goes where its stdout goes
  // (`2>&1`): a redirect level's, set when its descriptors are opened; a
  // job's own console keeps them apart. The session's `exec` stdout and
  // stderr bindings as the level began running, which the join holds under
  // (`joined`).
  joinsErrors = false
  execStreams: readonly [string | null, string | null] = [null, null]
  outside: Outside | null = null

  /**
   * Whether a program writing here now writes its stderr where its stdout
   * goes: the level joined the two, and no `exec` it ran since pointed either
   * elsewhere (`{ exec 2>f; prog; } 2>&1`). A binding made before the level
   * stays under it (`exec >log; prog 2>&1`). Mirrors Python's `joined`.
   *
   * @param execStdout the session's `exec` stdout binding.
   * @param execStderr its `exec` stderr binding.
   */
  joined(execStdout: string | null, execStderr: string | null): boolean {
    return (
      this.joinsErrors && this.execStreams[0] === execStdout && this.execStreams[1] === execStderr
    )
  }

  /** The id of the process whose output this is, as text. */
  get process(): string | null {
    return this.boundProcess
  }

  /**
   * Whether the reader of what a writer puts on `channel` has left, however
   * many commands hand it on (`xargs`, `nohup`). Mirrors Python's unread.
   */
  unread(channel: Channel): boolean {
    return this.pipeFor(channel)?.closedReader === true
  }

  /**
   * The pipe that reads what this console takes on `channel`, which a writer
   * drains to keep pace with its reader; null when no pipe reads it.
   */
  pipeFor(_channel: Channel): BytePipe | null {
    return null
  }

  /** Associate this job's output with its one managed process, by its id as text. */
  bindProcess(process: string): void {
    if (this.boundProcess !== null && this.boundProcess !== process)
      throw new Error('console already belongs to another process')
    this.boundProcess = process
  }

  /**
   * @param store where chunks live. Defaults to memory, which is the
   *   right home whenever the job and its readers share a process.
   * @param finished whether the job has already ended, set when
   *   rebuilding a finished console from a snapshot.
   */
  constructor(store: ConsoleStore | null = null, finished = false) {
    this.backing = store ?? new RAMConsoleStore()
    this.finishedFlag = finished
  }

  /**
   * Where this console's chunks live. A job's console is the one its job
   * store names, which every workspace on that store reads and ends.
   */
  get store(): ConsoleStore {
    return this.backing
  }

  /** Whether this process has seen the job end. */
  get finished(): boolean {
    return this.finishedFlag
  }

  /**
   * Append output produced by the job.
   *
   * Ignored once the job has ended, so a runner still unwinding after a
   * kill cannot append past the ending chunk and strand readers that
   * already stopped following. Ignored too once the store is closed: the
   * console was discarded, and a Redis store written after close would
   * open a client that nothing quits.
   */
  async emit(channel: Channel, data: Uint8Array): Promise<void> {
    if (this.finishedFlag || this.backing.closed) return
    await this.backing.append(channel, data)
  }

  /**
   * Append output written to a stream a level owns: past this console when
   * the stream is of the shell outside, else on its channel.
   */
  async emitTo(stream: OwnedStream, data: Uint8Array): Promise<void> {
    if (this.outside?.owners.has(stream.owner) === true)
      await this.outside.console.emitTo(stream, data)
    else await this.emit(stream.channel, data)
  }

  /**
   * Record how the job ended and release every waiting reader.
   *
   * Idempotent, so a job killed while it was already exiting does not
   * get two endings.
   */
  async finish(outcome: string): Promise<void> {
    if (this.finishedFlag) return
    this.finishedFlag = true
    if (this.backing.closed) return
    await this.backing.append(Channel.CONTROL, encodeText(outcome))
  }

  /** Read chunks at or after a cursor. */
  readFrom(seq: number, limit?: number): Promise<ReadResult> {
    return this.backing.readFrom(seq, limit)
  }

  /** Yield chunks as they arrive, ending when the job does. */
  async *follow(seq = 0): AsyncGenerator<ConsoleChunk> {
    let cursor = seq
    for (;;) {
      const [chunks, next] = await this.backing.readFrom(cursor)
      cursor = next
      for (const chunk of chunks) {
        yield chunk
        if (chunk.channel === Channel.CONTROL) return
      }
      await this.backing.wait(cursor)
      // A discarded console will never produce an ending chunk, and
      // releasing once would only send this loop back to waiting.
      if (this.backing.closed) return
    }
  }

  /**
   * Resolve once the job has ended.
   *
   * Resolves on a closed store too, so a console discarded while someone
   * was joining on it does not strand them, and once `signal` aborts, so
   * an abandoned join stops reading.
   *
   * @param signal ends the wait early
   */
  async waitFinished(signal?: AbortSignal): Promise<void> {
    let cursor = 0
    while (signal?.aborted !== true) {
      const [chunks, next] = await this.backing.readFrom(cursor)
      cursor = next
      if (chunks.some((c) => c.channel === Channel.CONTROL)) return
      await this.backing.wait(cursor, signal)
      if (this.backing.closed) return
    }
  }

  /**
   * How the job ended, or null while no ending is stored.
   *
   * Reads only the last chunk, wherever the store keeps it: a read past
   * the end answers the console's length, and the ending is always the
   * last chunk. This is how a workspace learns how another one's job
   * ended.
   */
  async outcome(): Promise<string | null> {
    const [, end] = await this.backing.readFrom(END_OF_CONSOLE)
    if (end === 0) return null
    const [chunks] = await this.backing.readFrom(end - 1, 1)
    const last = chunks[chunks.length - 1]
    if (last?.channel !== Channel.CONTROL) return null
    return decodeText(last.data)
  }

  /**
   * Join everything the job has printed so far.
   *
   * With no channel, joins stdout and stderr in the order they were
   * produced and omits the CONTROL chunk, which is status not output.
   */
  async snapshot(channel: Channel | null = null): Promise<Uint8Array> {
    const [chunks] = await this.backing.readFrom(0)
    if (channel === null) {
      return concat(chunks.filter((c) => c.channel !== Channel.CONTROL).map((c) => c.data))
    }
    return concat(chunks.filter((c) => c.channel === channel).map((c) => c.data))
  }

  /** Release the underlying store. */
  close(): Promise<void> {
    return this.backing.close()
  }
}
