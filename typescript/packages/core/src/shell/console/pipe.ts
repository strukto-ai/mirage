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

import { SharedInput, pipeReaderOf } from '../../io/async_line_iterator.ts'
import { checkMemory } from '../../io/memory.ts'
import { BytePipe, CAPACITY, readsPipe } from '../../io/pipe.ts'
import type { ByteSource } from '../../io/types.ts'
import { JobConsole, type Outside } from './job_console.ts'
import { Channel, type OwnedStream } from './types.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.shell.console.pipe')

/** Carry the input pipe through a transparent rechunking reader. */
export function inheritPipeReader(stdin: ByteSource, reader: AsyncIterable<Uint8Array>): void {
  const pipe = pipeReaderOf(stdin)
  if (pipe !== null) readsPipe(reader, pipe)
}

/** Mark a live EOF consumer until it exits, even on shared stdin. */
export function markPipeReaderDraining(stdin: ByteSource | null): (() => void) | undefined {
  const pipe = pipeReaderOf(stdin)
  if (pipe === null || pipe.closedReader) return undefined
  pipe.drainsToEof = true
  return () => {
    pipe.drainsToEof = false
  }
}

/**
 * Route a shell's piped channels through the shared bounded byte pipe.
 * Stderr that is not piped goes on to `errors` as it is written, as a
 * pipeline stage's goes to the shell's own fd 2, or is kept here, checked
 * against the workspace's memory, when there is none. `ordered` is the last
 * stage's, whose stdout reaches the shell's own fd (`errors`) as bash writes
 * it there directly: stderr waits until the stdout written before it has
 * been handed on, so the two keep their order where they meet (`{ a | b; }
 * 2>&1`), never until a reader downstream asks for more; and once that fd's
 * reader has left, a write of stdout is refused, as bash's is. `outside`
 * is the streams a writer here was handed from around the pipe, and where
 * they go on. Mirrors Python's `PipeConsole`.
 */
export class PipeConsole extends JobConsole {
  private readonly pipe: BytePipe
  private muted = false
  private held = 0

  constructor(
    private readonly pipeStderr = false,
    bufferBytes = CAPACITY,
    gate: (() => Promise<void> | null) | null = null,
    private errors?: JobConsole,
    private readonly ordered = false,
    outside: Outside | null = null,
  ) {
    super()
    this.outside = outside
    this.pipe = new BytePipe(bufferBytes, false, gate, true)
    this.pipe.passedOn = ordered
    if (ordered && errors !== undefined) {
      this.pipe.unread = () => errors.unread(Channel.STDOUT)
      this.pipe.onward = errors.pipeFor(Channel.STDOUT)
    }
  }

  override async emitTo(stream: OwnedStream, data: Uint8Array): Promise<void> {
    // Behind the stdout written before it, as stderr goes.
    if (this.ordered && this.outside?.owners.has(stream.owner) === true) await this.pipe.handed()
    await super.emitTo(stream, data)
  }

  override async emit(channel: Channel, data: Uint8Array): Promise<void> {
    if (
      channel === Channel.STDERR &&
      !this.pipeStderr &&
      this.ordered &&
      this.errors !== undefined
    ) {
      // The wait can see the pipeline fail and go quiet, so where the stderr
      // goes is decided after it.
      await this.pipe.handed()
    }
    if (channel === Channel.STDERR && !this.pipeStderr && this.errors !== undefined) {
      if (!this.finished && !this.store.closed) await this.errors.emit(channel, data)
    } else if (channel !== Channel.STDOUT && !this.pipeStderr) {
      if (channel === Channel.STDERR) {
        this.held += data.byteLength
        checkMemory(this.held)
      }
      await super.emit(channel, data)
    } else if (!this.muted) {
      await this.pipe.write(data).catch((error: unknown) => {
        if (!this.muted) throw error
        logger.debug?.(`console pipe: a muted write is dropped: ${String(error)}`)
      })
    }
  }

  /** Keep stderr here from now on, for a pipeline that is failing: what its stages say after it fails goes with it, as before. */
  quiet(): void {
    this.errors = undefined
    this.outside = null
  }

  override pipeFor(channel: Channel): BytePipe | null {
    return channel === Channel.STDOUT || this.pipeStderr ? this.pipe : null
  }

  async drain(): Promise<void> {
    await this.pipe.drain()
  }

  get closedReader(): boolean {
    return this.pipe.closedReader
  }

  settled(): Promise<void> {
    return this.pipe.settled
  }

  readerGone(): Promise<void> {
    return this.pipe.readerGone()
  }

  end(error?: unknown): void {
    this.pipe.end(error)
  }

  /**
   * End the reader's stream here and drop what is piped after, unrefused: a
   * stopped JS run goes on past its abort, where a stopped process writes
   * nothing more, and a refused write would end it as a broken pipe instead.
   */
  mute(): void {
    this.muted = true
    this.pipe.end()
  }

  closeReader(): void {
    this.pipe.closeReader()
  }

  release(): void {
    this.pipe.release()
  }

  stream(): AsyncGenerator<Uint8Array> {
    const reader = this.pipe.stream(true)
    readsPipe(reader, this.pipe)
    return reader
  }

  /**
   * Name the inputs this pipe's writer reads, so the writer goes on past a
   * reader that left unless they may wait (`BytePipe.runsOn`), up to what
   * comes into them after that (`BytePipe.runOn`): its stdin, which may wait
   * on anything unless it is none, bytes or another shell pipe, and the
   * `<( )` open where it runs, which it may read by path (`substitutions`,
   * from `EvaluationContext.substitutionPipes`). Mirrors Python's `reads`.
   */
  reads(stdin: ByteSource | null, substitutions: readonly BytePipe[]): void {
    this.pipe.feeders.push(...substitutions)
    const given = stdin instanceof SharedInput ? stdin.lines.input : stdin
    if (given === null || given instanceof Uint8Array) return
    const feeder = pipeReaderOf(stdin)
    if (feeder === null) {
      this.pipe.fedUnsteadily = true
      return
    }
    this.pipe.feeders.push(feeder)
    feeder.feeds = this.pipe
    feeder.readLast = this.ordered
  }
}
