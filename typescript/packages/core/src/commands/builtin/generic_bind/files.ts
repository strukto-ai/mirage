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

import type { WalkDeclinedError } from '../../../errors/types.ts'
import { callsAs, currentCaller, sessionVisibility } from '../../../context/session_context.ts'
import {
  eacces,
  eisdir,
  enoent,
  isConfirmedMissing,
  isDotWalkError,
  isEnoent,
  isFsError,
} from '../../../errors/fs.ts'
import { closeQuietly, ensureStream } from '../../../io/stream.ts'
import { type ByteSource, IOResult } from '../../../io/types.ts'
import { revisionFor } from '../../../observe/context.ts'
import type { DispatchFn } from '../../../runtime/types.ts'
import type { BytePipe } from '../../../io/pipe.ts'
import { Channel } from '../../../shell/console/types.ts'
import {
  FileStat,
  FileType,
  MetadataFields,
  PathSpec,
  type FileSearchQuery,
  type SetAttrFields,
} from '../../../types.ts'
import { makeResolveGlob, type ResolveGlobFn } from '../../../utils/glob_walk.ts'
import { moveReveals } from '../../../utils/hidden.ts'
import { rstripSlash, compareCodePoints } from '../../../stdlib/str.ts'
import { WALK_METADATA_FIELDS } from '../../../view/constants.ts'
import type { SessionAccess, StatPath } from '../../../view/types.ts'
import { resolvePathStat } from '../utils/paths.ts'
import { ReadBatch } from '../../../workspace/dispatcher/read_batch.ts'
import {
  type FileBatch,
  SearchCursor,
  BatchCollector,
  SearchRowsHeld,
} from '../../../workspace/dispatcher/search_batch.ts'
import type { Context } from '../../types.ts'
import { chunks } from '../../../io/cooperative.ts'
import {
  crossesMounts,
  followOf,
  linkLocation,
  linksOf,
  mountRoot,
  mountView,
  mountsOf,
  owedNames,
} from '../utils/links.ts'
import {
  LISTINGS_HELD,
  WALK_ROWS,
  READ_AHEAD_BYTES,
  READ_AHEAD_HELD,
} from '../../../workspace/planner/constants.ts'
import { excludedBy } from '../grep_select.ts'
import { isStdin, regularSize } from '../utils/stream.ts'
import {
  dispatchedReadTree,
  dispatchedWalkTree,
  listingOptions,
  deferSubtrees,
} from '../../../workspace/planner/walk.ts'
import { treeHas } from '../../../core/generic/find_eval.ts'
import { callerStream } from './dispatch.ts'
import { getLogger } from '../../../utils/log.ts'
import type { ReadTree, WalkCall, WalkTree } from '../../../workspace/planner/types.ts'
import { hasAborted, makeAbortError } from '../../../stdlib/asyncio.ts'

const logger = getLogger('mirage.commands.builtin.generic_bind.files')

/**
 * A command's files, path-first, every call sent to the dispatcher through
 * the session's files (`ctx.vfs`).
 *
 * The dispatcher checks hides, the command's path rule, the mount's mode and
 * policy, refuses a read of a directory and a write to a slash-terminated
 * name, serves a warm copy and fills a cold one, fills a stat's unknown size
 * from the read cache, gives way to the read for a file the read cache holds
 * where a call stands in for one, settles a write's caches and receipt under
 * its name's hold, and declines a one-call walk (a subtree read, search, a
 * tree copy or removal) whose subtree the caller's view restricts, so a
 * command's call answers what the same call through `ws.vfs` or FUSE
 * answers. A function the mount's VFS does not answer is the
 * dispatcher's ENOTSUP; a command asks `answers` before it takes a shortcut.
 * Mirrors Python's `CommandFiles`.
 */
export interface CommandFiles {
  /** The line's abort and the command's deadline, for a walk `treeWalk` answers. */
  readonly signal?: AbortSignal
  /** The entry at `path` itself, as lstat answers. */
  readonly stat: (path: PathSpec) => Promise<FileStat>
  readonly statPath: StatPath
  readonly exists: (path: PathSpec) => Promise<boolean>
  readonly readdir: WalkCall<string[]>
  /**
   * `read(path, offset?, size?, signal?)`: the stored bytes or a window of
   * them, opened at the first pull; `materialize` collects them. A read that
   * stats first (across mounts) sends nothing once `signal` has fired.
   */
  readonly read: (
    path: PathSpec,
    offset?: number,
    size?: number | null,
    signal?: AbortSignal,
  ) => AsyncIterable<Uint8Array>
  /**
   * Read whole a file that a walk found earlier. Read `alone`, it starts no
   * batch of the files around it, though one already sent may answer it.
   */
  readonly readFound: (path: PathSpec, alone: boolean) => AsyncIterable<Uint8Array>
  /**
   * Whether the read cache holds a copy a read would be served from; it
   * fetches neither the copy nor anything from the backend.
   */
  readonly isWarm: (path: PathSpec) => Promise<boolean>
  /**
   * The stat the command's batch read took from the backend for a path, null
   * for one it holds none of; ENOENT for a path it found missing. It sends
   * nothing.
   */
  readonly batchStat: (path: PathSpec) => Promise<FileStat | null>
  readonly write: (path: PathSpec, data: ByteSource) => Promise<void>
  readonly append: (path: PathSpec, data: ByteSource) => Promise<void>
  readonly pwrite: (path: PathSpec, data: ByteSource, offset: number) => Promise<void>
  readonly mkdir: (path: PathSpec, parents?: boolean) => Promise<void>
  readonly unlink: (path: PathSpec) => Promise<void>
  readonly rmdir: (path: PathSpec) => Promise<void>
  readonly rmR: (path: PathSpec) => Promise<void>
  readonly rename: (src: PathSpec, dst: PathSpec) => Promise<void>
  readonly copy: (src: PathSpec, dst: PathSpec) => Promise<void>
  readonly dirCopy: (src: PathSpec, dst: PathSpec) => Promise<void>
  /** noCreate requires an atomic existence precondition, or ENOTSUP before writing. */
  readonly truncate: (path: PathSpec, length: number, noCreate?: boolean) => Promise<void>
  readonly setAttrs: (
    path: PathSpec,
    fields: SetAttrFields,
  ) => Promise<Record<string, number | string>>
  /** The first `n` lines; null when the file is to be read, as it is when the read cache holds it. */
  readonly firstLines: (path: PathSpec, n: number) => Promise<Uint8Array | null>
  /**
   * Offer resolved operands together before their individual opens, optionally
   * for a line window alone, or for each file's stat alone (`firstLines: 0`).
   * Set once when the command reads each operand at most once. A file a list
   * names (`--files0-from`) joins the operands here.
   */
  readonly readMany: (
    paths: readonly PathSpec[],
    options?: { firstLines?: number; lastLines?: number; once?: boolean },
  ) => Promise<void>
  /**
   * Say the command reads each of these files whole, in order, so they are
   * fetched together once it looks at one: a line refused before that reads
   * nothing. Set `stops` for one that writes as it reads, whose pipe's reader
   * can close before the later files open.
   */
  readonly readOperands: (paths: readonly PathSpec[], options?: { stops?: boolean }) => void
  /**
   * Say the command reads each of these files whole next, in order, and none
   * a window before them named, so a list of any length is read ahead a
   * window at a time.
   */
  readonly readsWindow: (files: readonly PathSpec[]) => void
  /**
   * Say the command reads every file its walks list, or every listed file
   * `reads` names, so they are read ahead from the first.
   */
  readonly readsEvery: (
    reads?: ((path: string) => boolean) | null,
    left?: ((path: string) => number | null) | null,
  ) => void
  /**
   * Say the command reads each of these files its walk named whole, in order,
   * so they are read ahead across the folders that hold them.
   */
  readonly readsFiles: (files: readonly PathSpec[]) => void
  /**
   * Say the walk reads this file whole next, after the ones it named before,
   * so they are read ahead together.
   */
  readonly readsNext: (path: PathSpec, stat: FileStat | null) => void
  /**
   * Whether a search has answered. A file found from then on is read alone:
   * reading ahead in a listing would fetch files the search ruled out.
   */
  readonly searched: () => boolean
  /**
   * Whether files are still read ahead for the walk: not once the reader of
   * its pipe has left, nor, for a command that prints `lines`, while that
   * reader may stop early.
   */
  readonly readsOn: (lines: boolean) => boolean
  /** Read ahead the files of a complete path-only tree in walk order. */
  readonly readsTree: (root: string, names: Iterable<string>) => void
  /** The last `n` lines; null when the file is to be read. */
  readonly lastLines: (path: PathSpec, n: number) => Promise<Uint8Array | null>
  /** How many lines the file holds; null when it is to be read. */
  readonly lineCount: (path: PathSpec) => Promise<number | null>
  /** The digest the backend keeps; null when the file is to be read and hashed. */
  readonly checksum: (path: PathSpec, algorithm: string) => Promise<string | null>
  /** The last `n` lines, then the lines added; null when the file is to be polled. */
  readonly follow: (
    path: PathSpec,
    n: number,
    interval: number,
  ) => Promise<AsyncIterable<Uint8Array> | null>
  /** Every entry under `path`, keyed below it; null when the directory is to be walked. */
  readonly readTree: ReadTree
  /** `readTree`'s entries streamed in a walk's order as the listing goes; null when the directory is to be walked. */
  readonly walkTree: WalkTree
  /** The files under `path` that may contain `text`; null when the search cannot answer for every file. */
  readonly filesContaining: (
    path: PathSpec,
    text: string,
    opts: { wholeWord: boolean; ignoreCase: boolean; prune?: boolean },
  ) => Promise<PathSpec[] | null>
  /**
   * Grouped candidates for a directory, or null when the mount declines. An
   * answer the command drops (`kept: false`) holds none of the allowance its
   * kept answers share.
   */
  readonly searchFiles: (
    path: PathSpec,
    query: FileSearchQuery,
    run: {
      inline_bytes: number
      prune: boolean
      kept?: boolean
      /** The most files a page may name; absent collects the whole answer. */
      pageFiles?: number | undefined
      /** Where a page may end, for a search that may stop at any file. */
      endsAt?: ((path: PathSpec) => boolean) | undefined
    },
  ) => Promise<FileBatch | SearchCursor | null>
  /** The lines of `path` that may contain `text`; null when the search cannot answer for this file. */
  readonly linesContaining: (
    path: PathSpec,
    text: string,
    opts: { ignoreCase: boolean },
  ) => Promise<ByteSource | null>
  /** Expand glob operands, a typed word as bash would. */
  readonly resolveGlob: ResolveGlobFn
  /**
   * Whether the mount the command runs on, whatever routed it there (an
   * operand, an option, the working directory), answers `name` itself, as
   * the mount view says: where it does not, a shortcut is not taken.
   */
  readonly answers: (name: string) => boolean
  /**
   * The version each file was at when the command took its size from the
   * backend (`fileSize`), by virtual path; every window `read` reads of such
   * a file is held to it, so the windows are one version of the file, as the
   * reads through one descriptor are.
   */
  readonly versions: Map<string, string>
}

/**
 * What the factory says of one invocation of a generic builder: whether an
 * operand's read is cut into pieces (a pass-through builder keeps the
 * producer's chunks), and what streams an operand in place of the dispatched
 * read (null keeps it).
 */
export interface Reading {
  readonly split: boolean
  readonly stream: ((ctx: Context, path: PathSpec) => AsyncIterable<Uint8Array> | null) | null
}

const READINGS = new WeakMap<Context, Reading>()

/**
 * `ctx` as the factory hands it to a builder, its files read as `reading`
 * says and under the command tier's guards. Mirrors Python's `with_reading`.
 */
export function withReading(ctx: Context, reading: Reading): Context {
  const bound = { ...ctx }
  READINGS.set(bound, reading)
  return bound
}

// The writes a run across mounts makes at the dispatcher, whichever mount
// serves the path; of the other functions it takes only `readTree`'s
// shortcut, where no mount sits below the subtree.
const CROSSING_CALLS: ReadonlySet<string> = new Set([
  'write',
  'pwrite',
  'unlink',
  'mkdir',
  'truncate',
])

// How many files a whole read warms ahead of itself (`ReadAhead`) until a
// batch says how many its mount reads at once (`concurrentReads`).
const READ_AHEAD = 8

// The options of a read a held file answers: the whole stored bytes, whether
// streamed or not. A read that passes a report is left to the dispatcher,
// which stamps it.
const HELD_OPTIONS: ReadonlySet<string> = new Set(['stream', 'filetype', 'offset', 'size'])

// How many of a command's latest listings its reads are matched against, past
// the ones its walk holds ahead of them.
const LISTINGS = 16

// Files a command reads in turn: its operands, or the files of one directory
// as a listing or subtree answer named them. `sent` is where the next batch
// starts, `latest` how many files the batch before it took, `last` where the
// latest read was, `rows` what a subtree answer holds at each name and `reach`
// how many of its files a walk of it can read, -1 for all of them, looked up
// for the directory listed (`folder`) once a batch goes from the run, less the
// files a streamed walk handed on ahead of them (`before`). Mirrors Python's
// `_Run`.
class Run {
  sent = 0
  latest = 0
  unsizedBytes = 0
  samples = 0
  last: number | null = null
  order: Map<string, number> | null = null
  reach = -1
  readonly warming = new Map<string, Promise<ReadBatch>>()

  constructor(
    readonly names: string[],
    readonly rows: ReadonlyMap<string, FileStat> | null = null,
    public folder: string | null = null,
    readonly before = 0,
  ) {}

  at(virtual: string): number | undefined {
    this.order ??= new Map(this.names.map((name, i) => [name, i]))
    return this.order.get(virtual)
  }

  /** Let go of the first `count` files, which the command is past. */
  drop(count: number): string[] {
    this.sent = Math.max(0, this.sent - count)
    this.order = null
    return this.names.splice(0, count)
  }

  /** Let go of these files, wherever they stand. */
  leave(gone: ReadonlySet<string>): void {
    this.sent -= this.names.slice(0, this.sent).filter((name) => gone.has(name)).length
    const kept = this.names.filter((name) => !gone.has(name))
    this.names.length = 0
    for (const name of kept) this.names.push(name)
    this.order = new Map(kept.map((name, i) => [name, i]))
  }
}

// A subtree answer, or the part of a streamed walk that came in together, and,
// once a read lands below it, its files as one run in the order a walk reads
// them (`walkOrder`). `before` counts the files the walk handed on ahead of the
// part. Mirrors Python's `_Tree`.
interface Tree {
  root: string
  rows: Map<string, FileStat>
  run: Run | null
  before: number
}

/**
 * What a command's whole reads warm ahead of themselves.
 *
 * A command reads files in turn: its operands, each whole once the one before
 * is done, or the files a walk lists, a directory at a time. On a whole read
 * of one, the files after it in its run go to the dispatcher as one
 * `batch_read`, which keeps the small files among them in the read cache (one
 * request where the store reads a batch), and the batch after goes once half
 * of that one is read. Operands warm READ_AHEAD at a time, or once a batch has
 * answered as many as its mount reads at once (`concurrentReads`), the first
 * among them when the command says it reads them all (`everyOperand`). A walk
 * warms as it shows it reads what it lists: one file once it reads two in a row,
 * twice as many each time a read lands on a warmed file, up to that, and none
 * once it passes over files it warmed, so a walk that reads few of the files
 * it lists (a name filter) fetches few it never reads; the pace reads on
 * warmed files set carries into the next directory, and a walk that reads in a
 * directory has passed over what it warmed and never read in each one neither
 * it nor above it. Below a subtree answer the files it names are one run, in
 * the order a walk reads them (`walkOrder`), so read-ahead runs on into the
 * next directory instead of starting over in each one. A walk lists at most
 * `walkLimit` entries below its operand, in that order, so no batch reaches
 * past that many files of a listing or a subtree answer: a walk stopped at its
 * cap fetches nothing beyond it. A read whose file is still being warmed waits
 * for it, so it is served warm instead of fetching the file again; a write in
 * between drops the cached copy as it drops any. A path in neither the
 * operands nor the latest LISTINGS listings and subtree answers warms nothing.
 * A listed file the mount's `exclude` names for the command (`excluded`) is
 * never fetched ahead: the walk leaves it unread, and a command that reads it
 * anyway reads it then. An operand is fetched whatever its name.
 *
 * On a mount that holds its data locally, and on a store in a workspace that
 * keeps no reads, there is no read cache to warm: the dispatcher reads the
 * files for the command past each one's checks and hands their bytes back
 * (`ReadBatch`), and each whole read of one is answered from them, once,
 * while no change has reached the file since. Until a batch has
 * said the mount holds its data, each asks the dispatcher to read nothing
 * there, so a command that stops after its first file (`cat a b | head -n 1`)
 * opens no other; the read that lands on such a batch reads ahead from itself
 * instead. There a read reads ahead up to READ_AHEAD_HELD files, the file
 * being read among them, so a directory's first file is no read of its own,
 * and no more than the sizes it knows fit in READ_AHEAD_BYTES; on a live
 * source that reads each file on its own, no more than it reads at once, so a
 * read waits on no more than the reads that went out beside its own; the batch
 * after goes once half of that one is read, so a run holds at most two at a time;
 * no file is in two batches.
 *
 * It sits in the command's dispatcher (`dispatch`), which every whole read,
 * listing and subtree read of the command goes through. Mirrors Python's
 * `ReadAhead`.
 */
export class ReadAhead {
  private readonly operands = new Run([])
  // The files the command's walk named ahead of its reads, in its order.
  private next = new Run([])
  private everyNext = true
  /** Whether a search has answered. */
  searched = false
  private readonly specs = new Map<string, PathSpec>()
  private readonly stats = new Map<string, FileStat>()
  private readonly runs = new Map<string, Run>()
  private readonly trees: Tree[] = []
  private width = 0
  private warmWidth = READ_AHEAD
  private heldWidth = READ_AHEAD_HELD
  private kept = true
  private holding = false
  private every = false
  everyOperand = false
  private reads: ((path: string) => boolean) | null = null
  private left: ((path: string) => number | null) | null = null
  private readonly unheld = new WeakSet<Promise<ReadBatch>>()
  private walked: Run | null = null

  /**
   * @param inner the command's dispatcher.
   * @param paths its operands as typed; the names each glob resolves to follow
   *   them in the order resolved.
   * @param walkLimit how many entries a walk lists below a folder, -1 for any
   *   number; null caps nothing.
   * @param excluded whether the mount's `exclude` names a listed file; null
   *   names none.
   * @param concurrentReads how many listings the mount serving a path reads at
   *   once, which is how far ahead of its reads a walk lists; null for a walk
   *   that lists none.
   * @param consumeAll request EOF, subject to the copy reader still draining.
   * @param copyPipe the pipe receiving a direct copy.
   * @param outputPipe the command's own stdout pipe.
   * @param metadataFields fields observed by this command.
   */
  constructor(
    private readonly inner: DispatchFn,
    paths: readonly PathSpec[],
    private readonly walkLimit: ((folder: string) => number) | null = null,
    private readonly excluded: ((path: string) => boolean) | null = null,
    private readonly concurrentReads: ((path: string) => number) | null = null,
    private readonly consumeAll = false,
    private readonly copyPipe: BytePipe | null = null,
    private readonly outputPipe: BytePipe | null = null,
    private readonly metadataFields: MetadataFields = MetadataFields.ALL,
  ) {
    this.operands.sent = 1
    this.operands.order = new Map()
    this.noted(paths)
  }

  /** Read a path-only answer as a single run across directories. */
  readsTree(root: string, names: Iterable<string>, limit: number | null): void {
    this.readsEvery()
    const run = new Run(walkOrder(names), null, limit === null ? root : null)
    run.reach = limit ?? -1
    this.trees.push({ root, rows: new Map(), run, before: 0 })
    if (this.trees.length > LISTINGS) this.trees.shift()
  }

  /**
   * Say the walk reads this file whole next, after the ones it named before.
   * One named twice is read ahead once.
   */
  readsNext(path: PathSpec, stat: FileStat | null): void {
    if (this.next.at(path.virtual) !== undefined) return
    const { names, order } = this.next
    order?.set(path.virtual, names.length)
    names.push(path.virtual)
    if (stat !== null) this.stats.set(path.virtual, stat)
  }

  /**
   * Say the walk reads these files whole next, and is done with the ones it
   * named before.
   */
  readsWindow(files: readonly PathSpec[]): void {
    for (const name of this.next.names) this.stats.delete(name)
    this.next = new Run([])
    for (const path of files) this.readsNext(path, null)
  }

  /**
   * Whether files are still read ahead for the walk: not once the reader of
   * its pipe has left, nor, for a command that prints `lines`, while that
   * reader may stop early.
   */
  readsOn(lines: boolean): boolean {
    if (this.outputPipe?.closedReader) return false
    return !lines || !feedsPipe() || this.outputPipe?.drainsToEof === true
  }

  /** Learn the operands a glob resolved to, in order. */
  noted(found: readonly PathSpec[]): void {
    const run = this.operands
    for (const path of found) {
      if (path.pattern === null && !this.specs.has(path.virtual)) {
        this.specs.set(path.virtual, path)
        run.order?.set(path.virtual, run.names.length)
        run.names.push(path.virtual)
      }
    }
  }

  /**
   * Say the command reads every file its walk lists (a search no hint
   * narrows), so a walk reads ahead from its first file, that file among
   * them, rather than once it has read two in a row; or, given `reads`, every
   * listed file it names (the ones a search left in), so a walk reads ahead
   * over those alone.
   *
   * @param reads whether the walk reads a listed file, by virtual path; null
   *   for every one.
   * @param left how many more files the walk may read once it has read this
   *   one, null for no bound.
   */
  readsEvery(
    reads: ((path: string) => boolean) | null = null,
    left: ((path: string) => number | null) | null = null,
  ): void {
    this.every = true
    // A reader that may leave early gets the named files one at a time.
    this.everyOperand ||= this.readsOn(true)
    this.reads = reads
    this.left = left
    this.width = Math.max(this.width, this.warmWidth)
  }

  /**
   * Say the command reads each of these files whole, in this order, now that
   * its walk has named them, so they are read ahead from the first, past the
   * end of each folder. They follow every operand it does not name, which it
   * may never read.
   */
  readsFiles(files: readonly PathSpec[]): void {
    this.everyOperand = true
    const found = files.filter((path) => !isStdin(path))
    for (const path of found) {
      if (this.stats.has(path.virtual)) continue
      const row = this.listedRow(path.virtual)
      if (row !== undefined) this.stats.set(path.virtual, row)
    }
    this.answered(found.map((path) => path.virtual))
    this.noted(found)
  }

  // What a listing or subtree answer still held says of a file. Mirrors
  // Python's `_listed`.
  private listedRow(virtual: string): FileStat | undefined {
    const rows = this.runs.get(virtual.slice(0, virtual.lastIndexOf('/')) || '/')?.rows
    if (rows != null) return rows.get(virtual)
    for (const tree of [...this.trees].reverse()) {
      const base = rstripSlash(tree.root) + '/'
      const row = virtual.startsWith(base) ? tree.rows.get(virtual.slice(base.length)) : undefined
      if (row !== undefined) return row
    }
    return undefined
  }

  /**
   * Drop the files a batch already answered from the operands and from those
   * named next, so read-ahead skips them.
   *
   * @param names the files' virtual paths.
   */
  answered(names: Iterable<string>): void {
    const named = new Set(names)
    const read = new Set([...named].filter((name) => this.next.at(name) !== undefined))
    if (read.size > 0) {
      this.next.leave(read)
      for (const name of read) this.stats.delete(name)
    }
    const gone = new Set([...named].filter((name) => this.specs.delete(name)))
    if (gone.size === 0) return
    this.operands.leave(gone)
    // The first is read on its own, beside the batch after it.
    this.operands.sent = Math.max(1, this.operands.sent)
  }

  /**
   * The command's dispatcher: a whole read first reads ahead what follows it,
   * unless it is read `alone`, and is answered from a batch that holds it, and
   * a listing or subtree read is learned as the order the command's walk reads
   * its files in.
   */
  readonly dispatch: DispatchFn = async (name, path, args, options, report) => {
    const { alone = false, ...rest } = (options ?? {}) as { alone?: boolean }
    let kwargs: Record<string, unknown> | undefined = alone ? rest : options
    const asked = (kwargs ?? {}) as {
      offset?: number
      size?: number | null
      stream?: boolean
      warm?: boolean
      filetype?: string | null
      first_lines?: number
      level?: boolean
      limit?: number
    }
    if (
      name === 'read' &&
      (asked.offset ?? 0) === 0 &&
      (asked.size ?? null) === null &&
      asked.warm !== true
    ) {
      const held = await this.warmed(
        path,
        report === undefined &&
          Object.keys(asked).every((key) => HELD_OPTIONS.has(key)) &&
          (asked.filetype ?? null) === null,
        alone,
      )
      // A batch sizes the files ahead of the read by their stats; the one
      // being read needs its stat no more.
      const row = this.copyPipe === null ? undefined : this.stats.get(path.virtual)
      this.stats.delete(path.virtual)
      if (held !== null) return [held, new IOResult()]
      if (asked.stream === true) {
        const pipe = this.copyPipe
        if (pipe !== null) {
          // An unsized file may fetch a page for each pull. Once its
          // reader leaves, never pull more just to fill the pipe.
          if (row?.type === FileType.FILE && row.size === null) pipe.fedUnsteadily = true
          kwargs = { ...kwargs, check_remaining: pipe.checkRemaining.bind(pipe) }
        }
        if (this.consumeAll && (pipe === null || (pipe.drainsToEof && !pipe.closedReader)))
          kwargs = { ...kwargs, consume_all: true }
      }
    }
    if (
      this.metadataFields !== MetadataFields.ALL &&
      (name === 'stat' ||
        name === 'readdir' ||
        (name === 'read_tree' && asked.level === true) ||
        (name === 'read_many' && asked.first_lines === 0))
    ) {
      const advice = { [WALK_METADATA_FIELDS]: { path, fields: this.metadataFields } }
      kwargs = { ...kwargs, ...advice }
    }
    const answer = await this.inner(name, path, args, kwargs, report)
    if (!this.kept) return answer
    const folder = rstripSlash(path.virtual) || '/'
    if (
      name === 'stat' &&
      (this.specs.has(path.virtual) || this.next.at(path.virtual) !== undefined) &&
      answer[0] instanceof FileStat
    ) {
      this.stats.set(path.virtual, answer[0])
    } else if (name === 'readdir' && Array.isArray(answer[0])) {
      const files = (answer[0] as string[]).filter((n) => !n.endsWith('/'))
      this.keep(folder, new Run(files, null, folder))
    } else if (name === 'read_tree' && answer[0] instanceof Map) {
      const rows = answer[0] as Map<string, FileStat>
      if (asked.level === true) {
        this.keep(folder, listed(folder, rows))
      } else {
        this.trees.push({ root: folder, rows, run: null, before: 0 })
        if (this.trees.length > LISTINGS) this.trees.shift()
        this.shed()
      }
    } else if (name === 'walk_tree' && answer[0] !== null) {
      const batches = answer[0] as AsyncIterable<[string, FileStat][]>
      return [this.streamed(folder, batches), answer[1]]
    }
    return answer
  }

  // A streamed walk handed on, each batch learned as it comes as part of the
  // subtree's answer, so its files are read ahead across the directories it
  // names. Batches join one part until a read lands in it or it holds
  // WALK_ROWS rows. Mirrors Python's `_streamed`.
  private async *streamed(
    folder: string,
    batches: AsyncIterable<[string, FileStat][]>,
  ): AsyncGenerator<[string, FileStat][]> {
    let part: Tree = { root: folder, rows: new Map(), run: null, before: 0 }
    let files = 0
    try {
      for await (const batch of batches) {
        if (
          part.run !== null ||
          part.rows.size + batch.length > WALK_ROWS ||
          this.trees.at(-1) !== part
        ) {
          part = { root: folder, rows: new Map(), run: null, before: files }
          this.trees.push(part)
          if (this.trees.length > LISTINGS) this.trees.shift()
        }
        for (const [key, row] of batch) {
          part.rows.set(key, row)
          if (row.type !== FileType.DIRECTORY) files += 1
        }
        this.shed()
        yield batch
      }
    } finally {
      await closeQuietly(batches)
    }
  }

  // Past WALK_ROWS rows, let go of the subtree answers the reads have moved
  // into, oldest first: a walk that reads as it goes is done with them, and a
  // command that reads only after its walk (tar) still finds every subtree it
  // has yet to read.
  private shed(): void {
    let held = this.trees.reduce((sum, tree) => sum + tree.rows.size, 0)
    const newest = this.trees.at(-1)
    const kept = this.trees.filter((tree) => {
      if (held <= WALK_ROWS || tree.run === null || tree === newest) return true
      held -= tree.rows.size
      return false
    })
    this.trees.splice(0, this.trees.length, ...kept)
  }

  // Read ahead what follows `path` in its run, then wait for `path` itself
  // while a batch is fetching it, and answer it from that batch while
  // `served`; null leaves the read to make. A read `alone` starts no batch. A
  // batch that neither warmed nor held a file ends the command's read-ahead.
  private async warmed(
    path: PathSpec,
    served: boolean,
    alone: boolean,
  ): Promise<Uint8Array | null> {
    const run = this.run(path.virtual)
    let at = run?.at(path.virtual)
    const told = run === this.operands || run === this.next
    if (run === undefined || at === undefined || (alone && !told)) return null
    if (run === this.next && at >= READ_AHEAD_HELD) {
      // A walk names files for as long as its search goes on.
      for (const name of run.drop(at)) {
        run.warming.delete(name)
        this.stats.delete(name)
      }
      at = 0
    }
    let pending = run.warming.get(path.virtual)
    run.warming.delete(path.virtual)
    if (pending !== undefined && this.holding && this.unheld.has(pending)) {
      this.unhold(run, at)
      pending = undefined
    }
    if (run === this.next) {
      // The command passed these over without reading them.
      for (const name of [...run.warming.keys()])
        if ((run.at(name) ?? at) < at) run.warming.delete(name)
    }
    if (!told) {
      const cut = path.virtual.lastIndexOf('/')
      this.entered(run, cut > 0 ? path.virtual.slice(0, cut) : '/')
    }
    const width =
      alone || (run === this.next && !this.readsOn(false))
        ? 0
        : told
          ? this.holding
            ? this.heldWidth
            : this.warmWidth
          : this.paced(run, at, pending !== undefined)
    const held =
      this.holding ||
      (run === this.operands ? this.everyOperand : run === this.next ? this.everyNext : this.every)
    // The file being read joins its own batch only when the batch may answer
    // its read; a read with options of its own reads it anyway.
    const start = Math.max(run.sent, held && pending === undefined && served ? at : at + 1)
    const ahead = this.holding ? Math.min(width, run.latest || width) : width
    if (this.kept && width > 0 && start - at <= Math.max(1, ahead >> 1) && start < this.end(run)) {
      const found = new Map<string, FileStat>()
      let names: string[] = []
      // An operand is read in the operands' run, so a walk never fetches one
      // for its own.
      const wanted = this.reads
      const reads = told
        ? null
        : (name: string): boolean => !this.specs.has(name) && (wanted === null || wanted(name))
      let most = width
      const left = told ? null : (this.left?.(path.virtual) ?? null)
      if (left !== null) {
        // What is on its way counts, and the file being read does not.
        let due = 0
        for (const name of run.warming.keys()) if ((run.at(name) ?? 0) > at) due += 1
        most = Math.min(width, Math.max(0, left - due) + (start === at ? 1 : 0))
      }
      const [window, scanned] = fetchWindow(run, start, most, this.end(run), reads)
      for (const name of window) {
        if (run.warming.has(name)) break
        names.push(name)
        const row = this.stats.get(name) ?? run.rows?.get(name)
        if (row !== undefined) found.set(name, row)
      }
      if (held) names = fitting(names, found, run.unsizedBytes)
      run.sent =
        reads === null ? start + names.length : sentPast(run, start, names, window, scanned)
      while (run.sent < run.names.length && run.warming.has(run.names[run.sent] ?? '')) {
        run.sent += 1
      }
      const excluded = this.excluded
      if (excluded !== null && !told) {
        names = names.filter((name) => !excluded(name))
      }
      if (names.length > 0) {
        run.latest = names.length
        const specs = names.map((n) => this.specs.get(n) ?? PathSpec.fromStrPath(n))
        const stats = new Map<string, FileStat>()
        for (const name of names) {
          const row = found.get(name)
          if (row !== undefined) stats.set(name, row)
        }
        const task = warm(this.inner, specs, stats, held)
        if (!held) this.unheld.add(task)
        for (const name of names) run.warming.set(name, task)
        if (start === at && run.warming.get(path.virtual) === task) {
          pending = task
          run.warming.delete(path.virtual)
        }
      }
    }
    if (pending === undefined) return null
    const batch = await pending
    if (batch.concurrentReads !== null) {
      this.warmWidth = batch.concurrentReads
      if (batch.holds) this.heldWidth = Math.min(READ_AHEAD_HELD, batch.concurrentReads)
    }
    // A mount that keeps a read cache warms it instead of holding bytes.
    if (!batch.holds) this.every = this.everyOperand = this.everyNext = false
    if (!batch.kept && !batch.holds) {
      this.kept = false
      this.trees.length = 0
      return null
    }
    if (batch.holds) {
      this.holding = true
      if (this.unheld.has(pending)) {
        this.unhold(run, at)
        return this.warmed(path, served, alone)
      }
    }
    const data = served ? batch.take(path.virtual) : null
    if (data !== null) {
      const row = this.stats.get(path.virtual) ?? run.rows?.get(path.virtual)
      if (row?.size == null) {
        // Average the first half-batch, then give each new sample the same
        // weight. Cap its size so one outlier cannot shrink an unsized batch
        // below the initial width.
        const sample = Math.min(data.byteLength, READ_AHEAD_BYTES / READ_AHEAD)
        run.samples = Math.min(run.samples + 1, READ_AHEAD / 2)
        run.unsizedBytes = Math.floor((run.unsizedBytes * (run.samples - 1) + sample) / run.samples)
      }
    }
    return data
  }

  // Forget what `run` sent before the command knew its mount holds its data,
  // which holds nothing there, so the read at `at` reads ahead from itself; a
  // file another batch is reading stays with it.
  private unhold(run: Run, at: number): void {
    for (const [name, task] of [...run.warming]) {
      if (this.unheld.has(task)) run.warming.delete(name)
    }
    run.sent = Math.min(run.sent, at)
  }

  // How many files a walk's read at `at` warms: twice the pace on a warmed
  // file, none past warmed files it passed over, at least one when two reads
  // in a row are neighbours, else the pace it had. Only a read on a warmed
  // file sets the pace later reads start from, in this directory or the next.
  private paced(run: Run, at: number, hit: boolean): number {
    const last = run.last
    run.last = at
    const passed = [...run.warming.keys()].filter((n) => (run.at(n) ?? at) < at)
    for (const name of passed) run.warming.delete(name)
    // A walk can still encounter errors before the next refused write.
    // Keep pending reads, but leave further files to demand.
    if (this.outputPipe?.closedReader) return 0
    if (hit) {
      this.width = Math.min(
        this.holding ? this.heldWidth : this.warmWidth,
        Math.max(1, this.width) * 2,
      )
    } else if (passed.length > 0) this.width = 0
    else if (last !== null && at === last + 1) return Math.max(1, this.width)
    return this.width
  }

  // Note the directory a walk's read lands in. A walk reads what is in and
  // below a directory before it goes on, so once it reads in another one it is
  // done with every listed directory that is neither that one nor above it:
  // what their runs warmed and it never read is passed over, and their runs
  // are the first to go.
  private entered(run: Run, folder: string): void {
    if (this.walked === run) return
    this.walked = run
    let passed = false
    for (const [listed, kept] of this.runs) {
      if (folder === listed || folder.startsWith(`${rstripSlash(listed)}/`)) continue
      if (kept.warming.size > 0) {
        kept.warming.clear()
        passed = true
      }
    }
    if (passed) this.width = 0
  }

  // Keep `run` as the latest of the LISTINGS runs, and of as many more as a walk
  // lists ahead of its reads, dropping the oldest one no batch is reading ahead
  // for: a walk that went down into a directory comes back to its parent's
  // files, which a batch may hold already.
  private keep(folder: string, run: Run): Run {
    this.runs.delete(folder)
    this.runs.set(folder, run)
    if (
      this.runs.size > LISTINGS &&
      this.runs.size > LISTINGS + (this.concurrentReads?.(folder) ?? 0) * LISTINGS_HELD
    ) {
      const older = [...this.runs].slice(0, -1)
      const idle = older.find(([, r]) => r.warming.size === 0) ?? older[0]
      if (idle !== undefined) this.runs.delete(idle[0])
    }
    return run
  }

  // The run a path is read in: the operands, its directory's listing, or the
  // files of a subtree answer it lies below, in walk order.
  private run(virtual: string): Run | undefined {
    if (this.specs.has(virtual)) return this.operands
    if (this.next.at(virtual) !== undefined) return this.next
    const cut = virtual.lastIndexOf('/')
    const folder = cut > 0 ? virtual.slice(0, cut) : '/'
    const listed = this.runs.get(folder)
    if (listed !== undefined) return this.keep(folder, listed)
    for (const tree of [...this.trees].reverse()) {
      const base = `${rstripSlash(tree.root)}/`
      if (folder !== tree.root && !folder.startsWith(base)) continue
      if (tree.run !== null) {
        if (tree.run.at(virtual) === undefined) continue
      } else if (!tree.rows.has(virtual.slice(base.length))) {
        continue
      } else {
        const files: string[] = []
        for (const [key, row] of tree.rows) {
          if (row.type !== FileType.DIRECTORY) files.push(key)
        }
        const below = walkOrder(files)
        const rows = new Map<string, FileStat>()
        for (const key of below) {
          const row = tree.rows.get(key)
          if (row !== undefined) rows.set(base + key, row)
        }
        tree.run = new Run(
          below.map((key) => base + key),
          rows,
          tree.root,
          tree.before,
        )
      }
      return tree.run
    }
    return undefined
  }

  // Where batches from `run` stop: its last file, or as many as a walk of its
  // folder lists (`walkLimit`), looked up the first time a batch would go from
  // it, so a walk that reads nothing never asks. Mirrors Python's `_end`.
  private end(run: Run): number {
    if (run.folder !== null) {
      const folder = run.folder
      run.folder = null
      if (this.walkLimit !== null) {
        const limit = this.walkLimit(folder)
        run.reach = limit < 0 ? limit : Math.max(limit - run.before, 0)
      }
    }
    return run.reach < 0 ? run.names.length : Math.min(run.names.length, run.reach)
  }
}

/**
 * The files of one directory's listing as its own run, by name: what a
 * one-level subtree answer (`level`) names, each child keyed by its name, is
 * a listing as a `readdir`'s is. Mirrors Python's `_listed`.
 */
function listed(folder: string, rows: ReadonlyMap<string, FileStat>): Run {
  const base = `${rstripSlash(folder)}/`
  const names: string[] = []
  for (const [key, row] of rows) {
    if (row.type !== FileType.DIRECTORY) names.push(key)
  }
  names.sort(compareCodePoints)
  const kept = new Map<string, FileStat>()
  for (const name of names) {
    const row = rows.get(name)
    if (row !== undefined) kept.set(base + name, row)
  }
  return new Run(
    names.map((name) => base + name),
    kept,
    folder,
  )
}

/**
 * Files below a directory, keyed by their path below it, in the order a walk
 * of it reads them: depth first, each directory's entries by name, a folder's
 * files read where its name sorts among its siblings. Mirrors Python's
 * `walk_order`.
 */
export function walkOrder(keys: Iterable<string>): string[] {
  return [...keys].sort((a, b) => {
    const left = a.split('/')
    const right = b.split('/')
    for (let i = 0; i < Math.min(left.length, right.length); i++) {
      const order = compareCodePoints(left[i] ?? '', right[i] ?? '')
      if (order !== 0) return order
    }
    return left.length - right.length
  })
}

/**
 * The files of `run` from `start` a read-ahead fetches, and where its scan
 * stopped: the next `width` before `end`, or with `reads`, the next `width` it
 * names, past the ones the walk passes over unread. Mirrors Python's
 * `_fetch_window`.
 */
function fetchWindow(
  run: Run,
  start: number,
  width: number,
  end: number,
  reads: ((path: string) => boolean) | null,
): [string[], number] {
  if (reads === null) {
    const stop = Math.min(start + width, end)
    return [run.names.slice(start, stop), stop]
  }
  const window: string[] = []
  let at = start
  while (at < end && window.length < width) {
    const name = run.names[at]
    at += 1
    if (name !== undefined && reads(name)) window.push(name)
  }
  return [window, at]
}

/**
 * Where a filtered window leaves `run.sent`: past the last file it sends, the
 * files the walk passes over unread before it included; past the whole scan
 * when it found none to send, so no later read scans them again; and at
 * `start` when a batch already fetching, or the room, held back what it found.
 * Mirrors Python's `_sent_past`.
 */
function sentPast(
  run: Run,
  start: number,
  names: readonly string[],
  window: readonly string[],
  scanned: number,
): number {
  const last = names.at(-1)
  if (last === undefined) return window.length > 0 ? start : scanned
  const at = run.at(last)
  return at === undefined ? start : at + 1
}

/**
 * The first of `names` that fit one held batch, at least one. Only files
 * without a size use this run's estimate. Mirrors Python's `_fitting`.
 */
function fitting(
  names: string[],
  rows: ReadonlyMap<string, FileStat>,
  unsizedBytes: number,
): string[] {
  let room = READ_AHEAD_BYTES
  for (const [i, name] of names.entries()) {
    const size = rows.get(name)?.size ?? unsizedBytes
    if (i > 0 && size > room) return names.slice(0, i)
    room -= size
  }
  return names
}

/**
 * Ask the dispatcher to read `paths` ahead: kept in the read cache, or held
 * for the command where their mount holds its data locally and `hold` says to
 * (false only learns whether theirs does); `stats` are what the command's
 * stats and listings found at them, which size a file no index holds. A
 * failure is logged and dropped: each read that follows meets it, and the
 * read-ahead goes on. Mirrors Python's `_warm`.
 */
async function warm(
  dispatch: DispatchFn,
  paths: readonly PathSpec[],
  stats: Map<string, FileStat>,
  hold: boolean,
): Promise<ReadBatch> {
  const [first, ...rest] = paths
  if (first === undefined) return new ReadBatch({ kept: true })
  try {
    const [batch] = await dispatch('batch_read', first, [], { paths: rest, stats, hold })
    return batch instanceof ReadBatch ? batch : new ReadBatch({ kept: true })
  } catch (err) {
    logger.debug?.(`read-ahead from ${first.virtual} failed: ${String(err)}`)
    return new ReadBatch({ kept: true })
  }
}

/**
 * Send one call to the dispatcher and hand back its answer: the one way a
 * command's file call, a cross-mount run and a relayed command reach a mount.
 * Mirrors Python's `dispatched_call`.
 */
export async function dispatchedCall(
  dispatch: DispatchFn,
  name: string,
  path: PathSpec,
  args: readonly unknown[] = [],
  kwargs: Record<string, unknown> = {},
): Promise<unknown> {
  const [result] = await dispatch(name, path, args, kwargs)
  return result
}

/** A command's streamed read of the stored bytes, or a window of them, at the
 * dispatcher, opened at the first pull as a backend stream is. A window's
 * `version`, the token of the stat its file was sized by, holds it to that
 * version where the store checks one. A read `alone` starts no batch of the
 * files around it (`ReadAhead`). */
async function* dispatchedStream(
  dispatch: DispatchFn,
  path: PathSpec,
  offset = 0,
  size: number | null = null,
  version?: string,
  alone = false,
): AsyncIterable<Uint8Array> {
  const [data] = await dispatch('read', path, [], {
    stream: true,
    filetype: null,
    offset,
    size,
    ...(version === undefined ? {} : { version }),
    ...(alone ? { alone } : {}),
  })
  yield* ensureStream(data as ByteSource)
}

/**
 * A command's stat of the entry at `path`, at the dispatcher: the entry
 * itself, as lstat answers, so a link at the final name is the link and a
 * trailing slash reaches what it names. The dispatcher merges the
 * namespace's overlay into the row. Mirrors Python's `_dispatched_stat`.
 */
async function dispatchedStat(dispatch: DispatchFn, path: PathSpec): Promise<FileStat> {
  const [found] = await dispatch('stat', path, [], { nofollow: true })
  if (!(found instanceof FileStat)) throw enoent(path)
  return found
}

/**
 * Whether an entry is at `path`, as `dispatchedStat` answers. Mirrors
 * Python's `_dispatched_exists`.
 */
async function dispatchedExists(dispatch: DispatchFn, path: PathSpec): Promise<boolean> {
  try {
    await dispatchedStat(dispatch, path)
  } catch (err) {
    if (!isEnoent(err)) throw err
    logger.debug?.(`nothing at ${path.virtual}: ${String(err)}`)
    return false
  }
  return true
}

// Whether a path no backend knows is a directory the namespace owns: the
// third way a read operand can be a directory, after the explicit stat row
// and the implicit keyed-backend prefix. A directory that exists only
// because a mount or a link sits under it (`/repos` when `/repos/alpha` is
// mounted) belongs to no backend at all, so the mount this command runs on
// can neither stat it nor list it, and every read command reported it
// missing while stat, file, ls, du, find and tree all called it a directory.
//
// A backend can synthesize children for a path that does not exist, so a
// dispatched stat can mistake a missing file for a directory. The namespace
// derives each child from a visible mount or link. Using the same names as
// `namespaceListing` keeps this check consistent with the listing and
// respects hidden mounts.
function isNamespaceDir(ctx: Context, p: PathSpec): boolean {
  return owedNames(ctx.vfs, p.virtual).length > 0
}

// The one place the read family decides what a directory is, shared by the
// stat and the stream chokepoints so the two cannot drift.
async function statRefusingDirs(files: CommandFiles, ctx: Context, p: PathSpec): Promise<FileStat> {
  let st: FileStat
  try {
    st = await files.stat(p)
  } catch (e) {
    if ((e as { code?: string }).code !== 'ENOENT' || isDotWalkError(e) || isConfirmedMissing(e, p))
      throw e
    if (isNamespaceDir(ctx, p)) throw eisdir(p)
    throw e
  }
  if (st.type === FileType.DIRECTORY) throw eisdir(p)
  return st
}

// Stat for the read-family chokepoint (`splitReadable`): a directory operand
// fails with EISDIR instead of succeeding (via the stat type, a directory
// deeper keys imply included) or failing with ENOENT (a namespace-only mount
// parent, via the name plane), so cat/head/tail report GNU's `Is a directory`
// and keep the remaining operands (#457).
// Mirrors Python's `dir_aware_stat`.
export function dirAwareStat(
  files: CommandFiles,
  ctx: Context,
): (p: PathSpec) => Promise<FileStat> {
  return (p) => statRefusingDirs(files, ctx, p)
}

/**
 * A regular file's size as its stat gives it, for a width GNU takes from
 * `st_size` (`wc`'s columns). Null for anything but a regular file, for a
 * size the stat does not know, and for a path the stat refuses, which the
 * command's own read reports. Mirrors Python's `stat_size`.
 */
export function statSize(files: CommandFiles): (p: PathSpec) => Promise<number | null> {
  return async (p) => {
    try {
      const st = await files.stat(p)
      return st.type === FileType.FILE ? st.size : null
    } catch (err) {
      if (!isFsError(err)) throw err
      logger.debug?.(`${p.virtual}: no size for a width: ${String(err)}`)
      return null
    }
  }
}

/**
 * A regular file's size from its stat, for a command whose answer is the size
 * alone (`wc -c`), as GNU takes it from `st_size`. Null reads the file
 * instead: for a file the read cache holds, which is read from there as the
 * read it replaces would be; for a path pinned to an older revision, whose
 * size the stat does not give; and for a stat `regularSize` takes no size
 * from (a device or a pipe, a size the stat does not know, a file on a store
 * that keeps permission bits). A directory fails with EISDIR as
 * `dirAwareStat` has it.
 *
 * A listing may be stale. Check its size against a fresh backend stat, unless
 * this command fetched the listing itself.
 * A version-bound seek can use this command's live probe instead, since
 * the range read checks its fingerprint. A batch stat from the
 * backend (`batchStat`) already supplies that check. If the size changed,
 * count the bytes the read serves, whether from the listed version
 * or the current one. Otherwise keep the fingerprint in
 * `files.versions` to pin subsequent range reads. Mirrors Python's `file_size`.
 *
 * @param seeking A positive size leads to a pinned range. A zero-size probe
 * can only identify a file. Read it to find out whether it is still empty.
 */
export function fileSize(
  files: CommandFiles,
  ctx: Context,
  opened = false,
  seeking = false,
): (p: PathSpec) => Promise<number | null> {
  return async (p) => {
    if (READINGS.get(ctx)?.stream != null || (opened && crossesMounts(ctx))) return null
    if (revisionFor(p.virtual) !== null) return null
    if (await files.isWarm(p)) return null
    let held = await files.batchStat(p)
    const size = regularSize(held ?? (await statRefusingDirs(files, ctx, p)), opened)
    if (size === null) return null
    if (held === null) {
      if (ctx.vfs === undefined) return size
      const [now] = await ctx.vfs.dispatch('stat', p, [], {
        fresh: true,
        reuse_probe: seeking,
        reuse_listing: true,
      })
      if (seeking && size === 0) return null
      if (!(now instanceof FileStat) || now.size !== size) return null
      held = now
    }
    if (held.fingerprint !== null) files.versions.set(p.virtual, held.fingerprint)
    return size
  }
}

async function* streamRefusingDirs(
  files: CommandFiles,
  ctx: Context,
  p: PathSpec,
  signal?: AbortSignal,
): AsyncIterable<Uint8Array> {
  await statRefusingDirs(files, ctx, p)
  // A stop that fired while the stat was out sends no read.
  if (hasAborted(signal)) throw makeAbortError(signal)
  yield* files.read(p, 0, null, signal)
}

// The per-operand read stream, `read(path)`, the read family takes:
// the operand is stat'ed first so a directory fails with EISDIR before any
// backend read runs (a driver may answer one of a directory with an opaque
// error, not ENOENT), and an ENOENT for an implicit keyed-backend directory or a
// namespace-only mount parent is refined the same way `dirAwareStat` does,
// before the generic formats the stderr line (#457). Once `signal` has
// fired, a stream whose stat is out sends no read. Mirrors Python's
// `dir_aware_stream`, whose cancelled task sends none either.
export function dirAwareStream(
  files: CommandFiles,
  ctx: Context,
): (p: PathSpec, signal?: AbortSignal) => AsyncIterable<Uint8Array> {
  return (p, signal) => streamRefusingDirs(files, ctx, p, signal)
}

/**
 * Expand glob operands, or [] when there is nothing to resolve: no operand
 * resolves to no paths, which the generics read as stdin mode. Operand
 * semantics (report-and-continue, directory refusal) live in the generics
 * via `splitReadable`; this is wiring only. `below` is how many levels under
 * each operand the command lists. Mirrors Python's `resolve_or_empty`.
 */
export async function resolveOrEmpty(
  files: CommandFiles,
  paths: readonly PathSpec[],
  below = 0,
): Promise<PathSpec[]> {
  return paths.length > 0 ? files.resolveGlob(paths, below) : []
}

/** Refuse a relocation that would surface a hidden path.
 *
 * A rename or a native directory copy re-anchors everything below its
 * source, and a hide's coverage does not move with the content, so
 * hidden bytes would land at paths the session can see. EACCES on the
 * source, which mv and cp render in GNU's permission-denied voice.
 * Only a directory has anything below it to re-anchor, so callers
 * check this for a source they know is a directory and skip it for a
 * file. Mirrors Python's `refuse_reveal`. */
export function refuseReveal(src: PathSpec, dst: PathSpec, access?: SessionAccess): void {
  if (moveReveals(sessionVisibility(access), src.virtual, dst.virtual)) throw eacces(src.virtual)
}

/** Whether this stage feeds a pipe a downstream reader can close. Mirrors Python's feeds_pipe. */
export function feedsPipe(): boolean {
  const waits = currentCaller().session?.jobWaits
  return waits != null && waits.output.target.pipeFor(Channel.STDOUT) !== null
}

/**
 * The files of the command `ctx` runs, its operands `paths`.
 *
 * Every call goes to the dispatcher through `ctx.vfs`, which refuses a read
 * of a directory and a write to a slash-terminated name and fills a stat's
 * unknown size from the read cache. A command on one mount reads the stored
 * bytes (`filetype: null`), its whole reads warmed ahead of themselves
 * (`ReadAhead`), and, as the factory hands it on (`withReading`), under the
 * command tier's guards: no call started once the line's signal has fired,
 * each operand's read cut into pieces under its abort and deadline. A run
 * across mounts (`crossesMounts`) reads each operand as the
 * command that asked for it, through the path's renderer, after a stat that
 * refuses a directory, and lists with no boundary to stop at. Throws without
 * `ctx.vfs`: a builder outside a workspace has no files to read. Mirrors
 * Python's `command_files`. A command that reads each opened operand through
 * EOF before emitting its result (counts, digests) can set `consumeAll`.
 * A byte-for-byte pipe copy can stop early once the pipe is broken.
 * With `followReader` it can also request a whole read when the reader
 * commits to draining it.
 */
export function commandFiles(
  ctx: Context,
  paths: readonly PathSpec[] = [],
  {
    consumeAll = false,
    pipeCopy = null,
    metadataFields = MetadataFields.ALL,
  }: {
    consumeAll?: boolean
    pipeCopy?: 'earlyStop' | 'followReader' | null
    metadataFields?: MetadataFields
  } = {},
): CommandFiles {
  const vfs = ctx.vfs
  if (vfs === undefined) throw new TypeError(`${ctx.spec?.name ?? ''}: no workspace files`)
  const mounts = mountsOf(ctx)
  const crossing = crossesMounts(ctx)
  const session = currentCaller().session
  const waits = session?.jobWaits
  const pipe = waits?.output.target.pipeFor(Channel.STDOUT) ?? null
  // Redirects and background jobs inherit the stage's waits but replace its output.
  const outputPipe =
    session?.jobOutput === waits?.output &&
    session?.execStdout === null &&
    session.execStderr === null
      ? pipe
      : null
  const copyPipe =
    pipeCopy !== null && paths.length === 1 && paths[0]?.pattern === null && !crossing
      ? outputPipe
      : null
  // What the mount can do is the serving mount's to say: an option can route
  // the command to it with no operand there (`shuf -i 1-1 -o /ram/out` typed
  // on another mount).
  const home = mountRoot(ctx)
  const anchor = `${home}/`
  const ahead = new ReadAhead(
    vfs.dispatch,
    paths,
    (folder) => mounts?.walkLimit?.(folder) ?? -1,
    excludedBy(mounts),
    mounts?.concurrentReads ?? null,
    pipe === null ? consumeAll : copyPipe !== null && pipeCopy === 'followReader',
    copyPipe,
    outputPipe,
    mounts?.answers(anchor, 'metadata_projection') ? metadataFields : MetadataFields.ALL,
  )
  const dispatch = ahead.dispatch
  const reading = crossing ? undefined : READINGS.get(ctx)
  let offered: FileBatch | null = null
  let operandsDue: readonly PathSpec[] | null = null
  let fetching: Promise<void> | null = null
  // Ask for the files `readOperands` or `readsWindow` named, at the first look
  // at one; a look beside it waits for the same answer. Where the mount fails
  // to answer, each is read on its own, as it would be without the batch.
  const fetchOperands = async (): Promise<void> => {
    if (operandsDue === null) {
      await fetching
      return
    }
    const named = operandsDue
    operandsDue = null
    fetching = offer(named)
      .catch((err: unknown) => {
        if (hasAborted(ctx.signal)) throw err
        logger.debug?.(`read-ahead from ${named[0]?.virtual ?? ''} failed: ${String(err)}`)
      })
      .finally(() => {
        fetching = null
      })
    await fetching
  }
  let takeOnce = false
  let prefix: number | undefined
  let suffix: number | undefined
  const searchRows = new SearchRowsHeld()
  const signal = reading === undefined ? undefined : ctx.signal
  let declined: { path: string; text: string; wholeWord: boolean; ignoreCase: boolean } | null =
    null
  const call = (
    name: string,
    path: PathSpec,
    args: readonly unknown[] = [],
    kwargs: Record<string, unknown> = {},
  ): Promise<unknown> => dispatchedCall(dispatch, name, path, args, kwargs)
  // `fn`, refused with the line's abort instead of started once `signal` has fired.
  const guard = <T extends unknown[], R>(
    fn: (...args: T) => Promise<R>,
  ): ((...args: T) => Promise<R>) =>
    signal === undefined
      ? fn
      : (...args) => (hasAborted(signal) ? Promise.reject(makeAbortError(signal)) : fn(...args))

  let rawStat: (path: PathSpec) => Promise<FileStat>
  let rawReaddir: WalkCall<string[]>
  let rawStream: (path: PathSpec, alone: boolean, signal?: AbortSignal) => AsyncIterable<Uint8Array>
  if (crossing) {
    // A run across mounts can hand its output on as it drains, after its
    // handler returned (`streams`): every call these files make opens as the
    // command that built them, whenever it is made.
    const caller = currentCaller()
    rawStat = callsAs(
      caller,
      async (path: PathSpec) =>
        (await dispatch('stat', path, [], { nofollow: true }))[0] as FileStat,
    )
    rawReaddir = callsAs(
      caller,
      async (path, _nofollow, limit, remainingDepth) =>
        (
          await dispatch('readdir', path, [], listingOptions(path, limit, remainingDepth))
        )[0] as string[],
    )
    rawStream = (path, _alone, signal) => callerStream(dispatch, caller, path, signal)
  } else {
    rawStat = async (path) => {
      if (operandsDue !== null || fetching !== null) await fetchOperands()
      return (await offered?.stat(path)) ?? dispatchedStat(dispatch, path)
    }
    rawReaddir = async (path, nofollow, limit, remainingDepth) =>
      (await call('readdir', path, [], {
        ...(nofollow === true ? { nofollow } : {}),
        ...listingOptions(path, limit, remainingDepth),
      })) as string[]
    const stream = reading?.stream ?? null
    const heldStream = async function* (path: PathSpec, batch: FileBatch) {
      const data = await batch.read(path, null, takeOnce)
      if (data !== null) yield data
      else yield* dispatchedStream(dispatch, path)
    }
    const fetchedStream = async function* (path: PathSpec, alone: boolean) {
      await fetchOperands()
      yield* rawStream(path, alone)
    }
    rawStream = (path, alone) => {
      if (operandsDue !== null || fetching !== null) return fetchedStream(path, alone)
      if (offered !== null && prefix === undefined && suffix === undefined)
        return heldStream(path, offered)
      const own = stream?.(ctx, path)
      if (own != null) return own
      // A miss must not prefetch files the request already answered.
      if (offered !== null) return dispatchedStream(vfs.dispatch, path)
      return dispatchedStream(dispatch, path, 0, null, undefined, alone)
    }
  }
  const versions = new Map<string, string>()
  const read = (
    path: PathSpec,
    offset = 0,
    size: number | null = null,
    signal?: AbortSignal,
  ): AsyncIterable<Uint8Array> => {
    const source =
      offset === 0 && size === null
        ? rawStream(path, ahead.searched, signal)
        : dispatchedStream(dispatch, path, offset, size, versions.get(path.virtual))
    return reading === undefined ? source : chunks(source, ctx.signal, reading.split)
  }
  const readFound = (path: PathSpec, alone: boolean): AsyncIterable<Uint8Array> => {
    const source = rawStream(path, alone)
    return reading === undefined ? source : chunks(source, ctx.signal, reading.split)
  }
  // A run across mounts runs in no mount's cache scope: it takes an operand's
  // size from its stat, warm or not.
  const isWarm = async (path: PathSpec): Promise<boolean> => {
    if (crossing) return false
    await fetchOperands()
    if (
      offered !== null &&
      prefix === undefined &&
      suffix === undefined &&
      offered.paths.has(path.virtual) &&
      offered.candidatesCurrent(path)
    )
      return true
    return (await call('read', path, [], { filetype: null, warm: true })) === true
  }
  const batchStat = async (path: PathSpec): Promise<FileStat | null> => {
    await fetchOperands()
    return offered === null ? null : offered.stat(path)
  }
  const answers = (name: string, at = anchor): boolean =>
    (name === 'read_range' || name === 'search_files' || name === 'read_many') &&
    reading?.stream != null
      ? false
      : crossing
        ? CROSSING_CALLS.has(name) || name === 'read_tree'
        : (mounts?.answers(at, name) ?? false)
  const statMany = async (paths: PathSpec[]): Promise<Map<string, FileStat>> => {
    const rows = new Map<string, FileStat>()
    const [path, ...rest] = paths
    if (path === undefined || !answers('read_many')) return rows
    const batch = (await call('read_many', path, [], {
      paths: rest,
      first_lines: 0,
    })) as FileBatch | null
    if (batch === null) return rows
    for (const each of paths) {
      const row = await batch.stat(each)
      if (row !== null) rows.set(each.virtual, row)
    }
    return rows
  }
  const window = async (path: PathSpec, n: number, name: string, requested?: number) => {
    if (offered !== null && requested === n) {
      const data = await offered.read(path)
      if (data !== null) return data
    }
    return answers(name) ? ((await call(name, path, [n])) as Uint8Array | null) : null
  }
  const stat = guard(rawStat)
  const readdir = guard(rawReaddir)
  const table = linksOf(ctx)
  const links = crossing ? undefined : table
  const access = crossing ? undefined : ctx.session?.access()
  let readTree = dispatchedReadTree(
    dispatch,
    mountView(vfs),
    table === undefined ? null : (virtual) => linkLocation(table, virtual),
    crossing,
  )
  const walkTree = guard(
    dispatchedWalkTree(
      dispatch,
      crossing ? undefined : mountView(vfs),
      table === undefined ? null : (virtual) => linkLocation(table, virtual),
    ),
  )
  const expr = ctx.find
  if (expr?.maxDepth === null && !expr.depthFirst && treeHas(expr.tree, ['quit', 'prune']))
    readTree = deferSubtrees(readTree, answers('walk_tree') ? walkTree : undefined)
  const offer: CommandFiles['readMany'] = guard(
    async (
      resolved: readonly PathSpec[],
      options?: { firstLines?: number; lastLines?: number; once?: boolean },
    ) => {
      const [path, ...paths] = resolved.filter((p) => !isStdin(p))
      // A list names files anywhere, so it is their mount that is asked.
      if (path === undefined || !answers('read_many', path.virtual)) return
      const batch = (await call('read_many', path, [], {
        paths,
        first_lines: options?.firstLines,
        last_lines: options?.lastLines,
      })) as FileBatch | null
      if (batch !== null) {
        offered = batch
        // A duplicate or an unresolved operand could read a file twice.
        takeOnce = options?.once === true && batch.paths.size === resolved.length
        prefix = options?.firstLines
        suffix = options?.lastLines
        if (prefix === undefined && suffix === undefined) ahead.answered(batch.paths)
      }
    },
  )
  const readMany: CommandFiles['readMany'] = async (resolved, options) => {
    ahead.noted(resolved.filter((p) => !isStdin(p)))
    await offer(resolved, options)
  }
  return {
    ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
    stat,
    statPath: (path) => resolvePathStat(dispatch, PathSpec.fromStrPath(path, undefined, '/')),
    exists: guard((path: PathSpec) => dispatchedExists(dispatch, path)),
    readdir,
    read,
    readFound,
    isWarm: guard(isWarm),
    batchStat: guard(batchStat),
    write: guard(async (path: PathSpec, data: ByteSource) => {
      await call('write', path, [data])
    }),
    append: guard(async (path: PathSpec, data: ByteSource) => {
      await call('append', path, [data])
    }),
    pwrite: guard(async (path: PathSpec, data: ByteSource, offset: number) => {
      await call('pwrite', path, [data, offset])
    }),
    mkdir: guard(async (path: PathSpec, parents?: boolean) => {
      await call('mkdir', path, [], { parents: parents ?? false })
    }),
    unlink: guard(async (path: PathSpec) => {
      await call('unlink', path)
    }),
    rmdir: guard(async (path: PathSpec) => {
      await call('rmdir', path)
    }),
    rmR: guard(async (path: PathSpec) => {
      await call('rm_r', path)
    }),
    rename: guard(async (src: PathSpec, dst: PathSpec) => {
      await call('rename', src, [dst])
    }),
    copy: guard(async (src: PathSpec, dst: PathSpec) => {
      await call('copy', src, [dst])
    }),
    dirCopy: guard(async (src: PathSpec, dst: PathSpec) => {
      await call('dir_copy', src, [dst])
    }),
    truncate: guard(async (path: PathSpec, length: number, noCreate?: boolean) => {
      await call('truncate', path, [length], { no_create: noCreate ?? false })
    }),
    setAttrs: guard(
      async (path: PathSpec, fields: SetAttrFields) =>
        (await call('setattr', path, [], { ...fields })) as Record<string, number | string>,
    ),
    readMany,
    readOperands: (resolved, options) => {
      if (resolved.length < 2 || (options?.stops === true && feedsPipe())) return
      ahead.everyOperand = true
      ahead.noted(resolved.filter((p) => !isStdin(p)))
      if (!crossing) operandsDue = resolved
    },
    readsWindow: (files) => {
      const named = files.filter((p) => !isStdin(p))
      ahead.readsWindow(named)
      if (named.length > 0 && !crossing) operandsDue = named
    },
    readsEvery: (reads, left) => {
      ahead.readsEvery(reads ?? null, left ?? null)
    },
    readsFiles: (files) => {
      ahead.readsFiles(files)
    },
    readsNext: (path, stat) => {
      ahead.readsNext(path, stat)
    },
    searched: () => ahead.searched,
    readsOn: (lines) => ahead.readsOn(lines),
    readsTree: (root, names) => {
      ahead.readsTree(root, names, mounts?.searchLimit?.(root) ?? null)
    },
    firstLines: guard((path: PathSpec, n: number) => window(path, n, 'first_lines', prefix)),
    lastLines: guard((path: PathSpec, n: number) => window(path, n, 'last_lines', suffix)),
    lineCount: guard(async (path: PathSpec) => (await call('line_count', path)) as number | null),
    checksum: guard(
      async (path: PathSpec, algorithm: string) =>
        (await call('checksum', path, [algorithm])) as string | null,
    ),
    follow: guard(
      async (path: PathSpec, n: number, interval: number) =>
        (await call('follow', path, [n, interval])) as AsyncIterable<Uint8Array> | null,
    ),
    readTree: guard(readTree),
    walkTree,
    filesContaining: async (path, text, opts) => {
      if (opts.prune && (crossing || reading?.stream != null)) return null
      if (
        declined?.path === path.virtual &&
        declined.text === text &&
        declined.wholeWord === opts.wholeWord &&
        declined.ignoreCase === opts.ignoreCase
      )
        return null
      try {
        return (await call('files_containing', path, [text], {
          whole_word: opts.wholeWord,
          ignore_case: opts.ignoreCase,
          ...(opts.prune ? { prune: true } : {}),
        })) as PathSpec[] | null
      } catch (err) {
        if (!opts.prune || (err as Partial<WalkDeclinedError>).declined !== true) throw err
        logger.debug?.(`grep candidate search declined: ${String(err)}`)
        declined = {
          path: path.virtual,
          text,
          wholeWord: opts.wholeWord,
          ignoreCase: opts.ignoreCase,
        }
        return null
      }
    },
    linesContaining: async (path, text, opts) =>
      (await call('lines_containing', path, [text], {
        ignore_case: opts.ignoreCase,
      })) as ByteSource | null,
    searchFiles: guard(
      async (
        path: PathSpec,
        query: FileSearchQuery,
        run: Parameters<CommandFiles['searchFiles']>[2],
      ) => {
        const kept = run.kept ?? true
        const held = kept ? searchRows : new SearchRowsHeld()
        const budget = new BatchCollector(run.pageFiles ?? null, held, run.endsAt ?? null)
        const batch = (await call('search_files', path, [query], {
          inline_bytes: run.inline_bytes,
          prune: run.prune,
          search_budget: budget,
        })) as FileBatch | SearchCursor | null
        if (batch === null) return null
        // With no literals an empty answer proves nothing: a mount that
        // matches only literals finds none in an empty list, so the walk
        // reads the files as when it declines.
        const paged = batch instanceof SearchCursor
        if (query.texts.length === 0 && (paged ? batch.empty : batch.paths.size === 0)) {
          if (paged) await batch.close()
          return null
        }
        ahead.searched ||= kept
        return batch
      },
    ),
    resolveGlob: makeResolveGlob(
      (path, remainingDepth) => readdir(path, undefined, undefined, remainingDepth),
      mounts?.walkLimit?.(anchor) ?? -1,
      stat,
      links === undefined ? undefined : (virtual: string) => links.targetStat(virtual),
      access,
      followOf(ctx),
      (found: PathSpec[]) => {
        ahead.noted(found)
      },
      !crossing && answers('stat') ? stat : undefined,
      mounts?.concurrentReads,
      crossing ? undefined : statMany,
    ),
    answers: (name: string) =>
      (prefix !== undefined && name === 'first_lines') ||
      (suffix !== undefined && name === 'last_lines') ||
      answers(name),
    versions,
  }
}
