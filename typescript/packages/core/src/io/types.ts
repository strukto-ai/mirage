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

import type { FileStat, PathSpec, Producer, PolicyDecision } from '../types.ts'
import { concat } from '../stdlib/bytes.ts'
import { ebadf, fsError } from '../errors/fs.ts'
import { chunks } from './cooperative.ts'
import { checkMemory } from './memory.ts'
import type { BytePipe } from './pipe.ts'

export type ByteSource = Uint8Array | AsyncIterable<Uint8Array>
export type StreamName = 'stdout' | 'stderr'
// What a result said on stderr, newest piece first, each linked to what
// came before it, so another piece links on without copying the rest.
type Said = readonly [Uint8Array, Said | null]
// What fstat answers of the file a redirect opened standard input on, asked
// only by a command that wants it; null when nothing answers there. Mirrors
// Python's FstatFn.
export type FstatFn = () => Promise<FileStat | null>
// What fstat answers for the file a redirect opened, as a descriptor holds
// the file and not its name: the stat of the name the file has now (`where`,
// its links followed, which the dispatcher moves along a rename the line
// makes), read as asked, so what changes the file shows; and once the line
// removes the file or renames another over it, the stat it had just before
// (`keep`, where the first one kept stays). Asking costs a stat and opening
// none, so an input no command asks about adds no op. Mirrors Python's
// OpenedStat.
export type OpenedStat = FstatFn & {
  where: PathSpec
  readonly keep: (found: FileStat | null) => void
  /** The name the file has now, which a command that reads it by name reads
   * it through: the one it was opened by, moved along a rename the line
   * makes; null once it has none (`keep`). */
  readonly named: () => PathSpec | null
  /** The file's length for a command that seeks past what it does not read
   * (`wc -c < f`, `tail < f`), as the store vouches for it at the name the
   * file has now; null to read the file through, and once it has no name
   * (`keep`). */
  readonly size: () => Promise<number | null>
}

export interface OutputEvent {
  stream: StreamName
  data: Uint8Array
}

export type CommandOutput = [ByteSource | null, IOResult]

/**
 * Settlement of a result whose fields fill in as its output drains.
 * `finish` runs every callback each time it is called, so a field changed
 * after the output ended (a failure framed onto stderr) is settled again.
 */
export class OutputState {
  settled = false
  readonly callbacks: (() => void)[] = []

  finish(): void {
    this.settled = true
    for (const callback of this.callbacks) callback()
  }
}

/**
 * Standard input redirected from a character device (`< /dev/null`). It reads
 * as the bytes it holds, like any other stdin, and tells a command that asks
 * whether a file, FIFO or socket is attached that none is: ripgrep asks before
 * it searches stdin rather than the working directory
 * (grep_cli::is_readable_stdin). Its `fstat` is the device's stat, as fstat
 * answers it; null when nothing says which device. Mirrors Python's
 * DeviceInput.
 */
export class DeviceInput extends Uint8Array {
  fstat: FstatFn | null = null
  // The device the redirect opened, its links resolved, which descriptor
  // 0's own link names; null when nothing says which.
  path: string | null = null

  /** The input a redirect opened on a device, whose stat `fstat` answers,
   * at `path`. */
  static opened(fstat: FstatFn, path: string | null = null): DeviceInput {
    const device = new DeviceInput()
    device.fstat = fstat
    device.path = path
    return device
  }
}

/**
 * Standard input redirected from a directory (`< dir`). open(2) lets a
 * directory open for reading and every read of it fails, so each pull rejects
 * with EISDIR on standard input's name, which the command reports as its own
 * read error; and it tells a command that asks what is attached that a
 * directory is, without a read, as GNU diff's fstat learns it, and which one,
 * so an operand naming it is the same file. Mirrors Python's DirectoryInput.
 */
export class DirectoryInput implements AsyncIterableIterator<Uint8Array> {
  // The directory, its links resolved, and its stat as fstat answers it;
  // null when nothing says which.
  constructor(
    readonly path: string | null = null,
    readonly fstat: FstatFn | null = null,
  ) {}

  [Symbol.asyncIterator](): AsyncIterableIterator<Uint8Array> {
    return this
  }

  next(): Promise<IteratorResult<Uint8Array>> {
    return Promise.reject(fsError('-', 'EISDIR'))
  }
}

/**
 * Standard input on a descriptor no read can use: one open for writing only
 * (`0<&1`), or none at all (`<&-`, `closed`). Every pull rejects with EBADF
 * on standard input's name, which the command reports as its own read error,
 * however often it reads. With no descriptor at all the fstat a command takes
 * of what is attached and the close it makes after reading fail too, which it
 * reports in its own words (`cat: closing standard input`); `read` says
 * whether this command pulled, so it has something to close. Mirrors Python's
 * UnreadableInput.
 */
export class UnreadableInput implements AsyncIterableIterator<Uint8Array> {
  read = false

  constructor(readonly closed: boolean) {}

  [Symbol.asyncIterator](): AsyncIterableIterator<Uint8Array> {
    return this
  }

  next(): Promise<IteratorResult<Uint8Array>> {
    this.read = true
    return Promise.reject(ebadf('-', this.closed))
  }
}

/**
 * A descriptor on the regular file a redirect opened, which says where
 * reading stands and moves to the end without reading the rest, as lseek
 * does (SharedInput). Mirrors Python's SeekableInput.
 */
export interface SeekableInput {
  readonly path: string | null
  remaining(): Promise<readonly [number, number] | null>
  seekTo(end: number): Promise<void>
  named(): string | null
}

/**
 * Standard input read from a regular file, cut into pieces on its way to a
 * command, which still answers the file's stat as `fstat` does (`wc < file`
 * sizes its columns by it), and names the file, its links resolved, as
 * descriptor 0's own link does (`path`, null when nothing says which).
 * Mirrors Python's SizedInput.
 */
export class SizedInput implements AsyncIterable<Uint8Array> {
  /** `origin` is the descriptor the pieces are cut from, which a command
   * that seeks reads instead (`tail < f`, `wc -c < f`); null when there is
   * none. */
  constructor(
    private readonly stream: AsyncIterable<Uint8Array>,
    readonly fstat: FstatFn,
    readonly path: string | null = null,
    readonly origin: SeekableInput | null = null,
  ) {}

  [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
    return this.stream[Symbol.asyncIterator]()
  }
}

/**
 * A streamed read of a live pipe (a process substitution's `/dev/fd/N`),
 * which another task is still writing, so its reader takes the bytes as they
 * come. Mirrors Python's PipeStream.
 */
export class PipeStream implements AsyncIterable<Uint8Array> {
  private iterator: AsyncIterator<Uint8Array> | undefined

  /** `path` is the descriptor it was opened at, `end` the pipe itself. */
  constructor(
    private readonly stream: AsyncIterable<Uint8Array>,
    readonly path: PathSpec,
    readonly end: PipeEnd,
  ) {}

  [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
    this.iterator ??= this.stream[Symbol.asyncIterator]()
    return this.iterator
  }

  /** Close the read, for the scope that ends its pipe. Mirrors Python's PipeStream.aclose. */
  async close(): Promise<void> {
    await (this.iterator ?? this.stream[Symbol.asyncIterator]()).return?.()
  }
}

export async function materialize(
  source: ByteSource | null | undefined,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (source === null || source === undefined) return new Uint8Array()
  if (source instanceof Uint8Array) return source
  const parts: Uint8Array[] = []
  let size = 0
  for await (const chunk of chunks(source, signal)) {
    size += chunk.byteLength
    checkMemory(size)
    parts.push(chunk)
  }
  return concat(parts)
}

/**
 * The dispatcher's account of what actually ran, filled in place.
 *
 * A caller that observes ops passes one per dispatch and reads it back
 * whatever happens next: the dispatcher stamps it the moment an op
 * completes, before invalidation, the post gate, or an output cap run,
 * so a failure in any of those cannot erase the fact that the backend
 * already did the work. Riding the result loses that fact on every
 * error, and riding the exception only covers exceptions the dispatcher
 * itself defines; a report object covers a foreign error (a
 * cache-store outage, an invalid policy return) the same way.
 *
 * `completed` says the op ran against its answering store; false until
 * the dispatcher says otherwise, so a refusal at a pre gate or a backend
 * failure leaves nothing to record. `source` names who answered when
 * that was not the owning mount ('ram' for a warm file-cache hit and
 * for a synthetic namespace answer; null means the owning mount).
 * `bytes` is what the answering store moved when the delivered result
 * no longer measures it; null means "the result is the measure".
 * `path` is the path the op ran on once the dispatcher followed its
 * links, which is what a record names; null until the walk is done.
 *
 * Mirrors Python's mirage.io.types.OpReport.
 */
export class OpReport {
  completed = false
  source: string | null = null
  bytes: number | null = null
  path: string | null = null
  /**
   * The backing file a stat resolved to without running (`admit_only`): its
   * store and the key in it, alike for every workspace that mounts that store.
   * Null when no mount answers.
   */
  store: string | null = null

  /** Stamp the report at the moment an op completes. */
  served(source: string | null = null, moved: number | null = null): void {
    this.completed = true
    this.source = source
    this.bytes = moved
  }
}

/**
 * One path a command reports, before its output is rendered.
 *
 * A line spanning mounts renders every mount's records as one output: find's
 * actions run over every match, du's rows derive from every file counted, wc
 * lays every row out with one width and one total. `run` is the start point
 * or operand it belongs to, in operand order, so a nested or repeated start
 * point stays its own traversal (GNU walks each to completion before the
 * next); `size` du's bytes for a file it counted, absent for a directory its
 * walk met, the operand's own included; `values` wc's counts for the row, in
 * GNU's column order.
 */
export interface PathRecord {
  readonly path: PathSpec
  readonly run: number
  readonly size?: number
  readonly values?: readonly number[]
  /** du's time for the entry under --time, as its walk read it. */
  readonly modified?: string
  /** The places, in find's list of actions, of the ones the row reached, in
   * the order it reached them; absent for a row of an expression that prints
   * by itself. */
  readonly actions?: readonly number[]
}

/** The live pipe a `PipeStream` reads, for a descriptor reading on after it. Mirrors Python's PipeEnd. */
export interface PipeEnd {
  readonly pipe: BytePipe
  stream(path: PathSpec, signal?: AbortSignal): AsyncIterable<Uint8Array>
}

/**
 * How a writer answers its stdout's reader going away instead of dying of
 * SIGPIPE (`tee -p`): what it says, and its status, null to keep its own.
 * Mirrors Python's ClosedPipe.
 */
export interface ClosedPipe {
  readonly stderr: Uint8Array
  readonly exitCode: number | null
}

/** A row a command hands over: it names the path it shows. Mirrors Python's PathRow. */
export interface PathRow {
  readonly path: PathSpec
}

/**
 * A command's output as rows, each naming the path it shows, and the renderer
 * that prints them.
 *
 * The command boundary drops every row whose path the session hides, by the
 * rule the dispatcher refuses a call by, and renders the rest, so nothing the
 * renderer prints (a name, a count, a total, a column width) stands for a
 * hidden path, and no handler checks a hide of its own. A handler hands them
 * over on `IOResult.rows` with no stdout; the renderer runs inside the
 * command's timeout and returns null to print nothing. Mirrors Python's Rows.
 */
export interface Rows<R extends PathRow = PathRow> {
  readonly items: readonly R[]
  render(shown: R[]): Promise<ByteSource | null>
}

export class IOResult {
  // What the command found before it is rendered, for commands whose output
  // a later step renders again (find's actions, a line spanning mounts):
  // find's matches, du's files and directories, wc's rows without the total,
  // in operand order; null when the command supplied none.
  records: PathRecord[] | null
  // The command's output before it is rendered, handed over in place of
  // stdout: the command boundary drops the rows the session cannot see and
  // renders the rest. Never merged: the boundary consumes it.
  rows: Rows | null
  stdout: ByteSource | null
  private _stderr: ByteSource | null = null
  private said: Said | null = null
  // Set while a reader keeps a command's errors among its output
  // (`interleaved`): a command saying many of them as it streams adds each
  // here, in order, rather than copying a growing `stderr`.
  stderrPieces: Uint8Array[] | null = null
  private _exitCode: number
  // Provenance of this result (which command, spanning which
  // mounts); merge keeps the last command for attribution, not
  // ownership of every byte in a combined result. The workspace boundary hands it to the
  // policy layer as context. Facts ride the envelope as policy
  // input; the decision a chain hands down rides beside them as
  // `decision`, written after the last method has spoken.
  output: OutputState | null = null
  outputFinalized = false
  producer: Producer | null
  // Why the line did not run, when a policy or an unanswered ask
  // refused it; null on every ordinary run. stderr stays in bash's
  // voice, this carries the reason. merge keeps the rightmost record,
  // as it does the producer.
  decision: PolicyDecision | null
  // How the command answers its stdout's reader going away when it does so
  // itself (`tee -p`); null leaves the writer to SIGPIPE. merge keeps the
  // right-hand one, whose stdout the result carries.
  closedStdout: ClosedPipe | null
  // The status when an output limit stopped the command, for one whose
  // status says that its reader left (`rg`); null when both are `exitCode`.
  // Set after it, since a later write of `exitCode` drops it.
  limitExitCode: number | null = null
  streamSource: IOResult | null

  constructor(
    init: Partial<
      Pick<
        IOResult,
        | 'stdout'
        | 'stderr'
        | 'exitCode'
        | 'producer'
        | 'records'
        | 'decision'
        | 'closedStdout'
        | 'rows'
      >
    > = {},
  ) {
    this.records = init.records ?? null
    this.rows = init.rows ?? null
    this.stdout = init.stdout ?? null
    this.stderr = init.stderr ?? null
    this._exitCode = init.exitCode ?? 0
    this.producer = init.producer ?? null
    this.decision = init.decision ?? null
    this.closedStdout = init.closedStdout ?? null
    this.streamSource = null
  }

  // A delegating read: a streaming command's status can depend on its
  // content (grep settles the origin only when its stream drains), so a
  // merged result follows the link instead of holding a copy, and the
  // value is as fresh as the origin whenever it is read.
  get exitCode(): number {
    if (this.streamSource !== null) return this.streamSource.exitCode
    return this._exitCode
  }

  // An explicit write stores locally and severs the link, so an
  // aggregated or overridden status (fanOutTraversal, timeouts) always
  // wins over the lazy one.
  set exitCode(v: number) {
    this._exitCode = v
    this.streamSource = null
    this.limitExitCode = null
  }

  async materializeStdout(): Promise<Uint8Array> {
    const source = this.stdout
    const bytes = await materialize(source)
    if (this.stdout === source) this.stdout = bytes
    return bytes
  }

  async stdoutStr(errors: 'replace' | 'strict' = 'replace'): Promise<string> {
    const bytes = await this.materializeStdout()
    return new TextDecoder('utf-8', { fatal: errors === 'strict' }).decode(bytes)
  }

  async materializeStderr(): Promise<Uint8Array> {
    const source = this.stderr
    const bytes = await materialize(source)
    if (this.stderr === source) this.stderr = bytes
    return bytes
  }

  async stderrStr(errors: 'replace' | 'strict' = 'replace'): Promise<string> {
    const bytes = await this.materializeStderr()
    return new TextDecoder('utf-8', { fatal: errors === 'strict' }).decode(bytes)
  }

  /** Standard error: a stream, or the bytes said so far, joined once when read after a merge or `addStderr` linked more on. */
  get stderr(): ByteSource | null {
    let said = this.said
    if (said === null) return this._stderr
    if (said[1] !== null) {
      const pieces: Uint8Array[] = []
      for (let link: Said | null = said; link !== null; link = link[1]) pieces.push(link[0])
      said = this.said = [concat(pieces.reverse()), null]
    }
    return said[0]
  }

  set stderr(value: ByteSource | null) {
    if (value instanceof Uint8Array) {
      this._stderr = null
      this.said = [value, null]
    } else {
      this._stderr = value
      this.said = null
    }
  }

  /**
   * Say `piece` on stderr after what the command said so far: handed to a
   * reader keeping errors among the output (`stderrPieces`), which sends it
   * before the next chunk, else linked onto `stderr`. A command saying many
   * as it streams adds each here rather than rebuilding its whole stderr.
   * Mirrors Python's add_stderr.
   */
  addStderr(piece: Uint8Array): void {
    if (piece.byteLength === 0) return
    if (this.stderrPieces !== null) {
      this.stderrPieces.push(piece)
      return
    }
    if (this.said === null) this._stderr = null
    this.said = [piece, this.said]
  }

  /**
   * `addStderr` for a result whose stderr may still be a stream, which is read
   * first. Mirrors Python's append_stderr.
   */
  async appendStderr(piece: Uint8Array): Promise<void> {
    if (this.stderr !== null) await this.materializeStderr()
    this.addStderr(piece)
  }

  async merge(other: IOResult): Promise<IOResult> {
    // Fully consume stderr from both sides so it's never lost; what the left
    // side said is linked on, not copied.
    let said = this.said
    if (said === null && this._stderr !== null) {
      const left = await materialize(this._stderr)
      said = left.byteLength > 0 ? [left, null] : null
    }
    const right = await materialize(other.stderr)
    if (right.byteLength > 0) said = [right, said]
    else if (said !== null && said[1] === null && said[0].byteLength === 0) said = null
    // The exit code is not copied: the merged result reads it through
    // the link, so a lazy status settling after this merge (grep's, at
    // drain time) is still visible.
    const result = new IOResult({
      stdout: other.stdout,
      records: other.records,
      producer: other.producer,
      decision: other.decision ?? this.decision,
      closedStdout: other.closedStdout,
    })
    result.said = said
    result.output = other.output
    result.outputFinalized = other.outputFinalized
    result.streamSource = other
    return result
  }
}
