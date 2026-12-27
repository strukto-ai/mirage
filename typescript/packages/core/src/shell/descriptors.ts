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

import { shellVoice } from './voice.ts'
import { ByteSpool } from '../io/spool.ts'
import { chunks } from '../io/cooperative.ts'
import { OutputStream } from '../io/stream.ts'
import { DeviceInput, DirectoryInput } from '../io/types.ts'
import type { ByteSource, FstatFn, OpenedStat } from '../io/types.ts'
import {
  DESCRIPTOR_FOLDER_LINK,
  DESCRIPTOR_FOLDER_TARGET,
  DESCRIPTOR_PATHS,
  FD_BOTH,
  FD_CLOSE,
  FD_STDERR,
  FD_STDOUT,
} from './constants.ts'
import { SharedInput } from '../io/async_line_iterator.ts'
import {
  type Channel,
  JobConsole,
  type OwnedStream,
  type StreamOwner,
  Terminal,
} from './console/index.ts'
import { PathSpec } from '../types.ts'
import { Redirect, RedirectKind } from './types.ts'
import { encodeText } from './bytes.ts'

/**
 * The first descriptor outside the signed 32-bit range, or null. Both slots count: the
 * descriptor a redirect claims (`3>f`, `3<f`, `3>&1`, `3>&-`) and the one
 * it duplicates from (`>&3`, `<&3`, `2>&3`). `&>`'s FD_BOTH and `>&-`'s
 * FD_CLOSE are the two sentinels the parser spells with -1, and neither is
 * a descriptor.
 */
export function unsupportedDescriptor(redirects: readonly Redirect[]): number | null {
  for (const r of redirects) {
    // An ambiguous redirect (`3>&word`) is skipped: bash refuses it in its
    // own words before it judges the descriptor, and so does the installer.
    if (r.kind === RedirectKind.AMBIGUOUS) continue
    if (!(r.fd >= 0 && r.fd < 2 ** 31) && r.fd !== FD_BOTH) return r.fd
    if (
      typeof r.target === 'number' &&
      !(r.target >= 0 && r.target < 2 ** 31) &&
      r.target !== FD_CLOSE
    ) {
      return r.target
    }
  }
  return null
}

/**
 * The descriptor a path names, null for any other path: a standard one by its
 * name (`/dev/stderr`), or `/dev/fd/N` and `/proc/self/fd/N`, always for 0 to 2
 * and past them only while the shell holds N open, so the pipe a process
 * substitution puts there stays the path it is. Mirrors Python's
 * `descriptor_of`.
 */
export function descriptorOf(path: string, isOpen: (fd: number) => boolean): number | null {
  const named = Object.hasOwn(DESCRIPTOR_PATHS, path) ? DESCRIPTOR_PATHS[path] : undefined
  if (named !== undefined) return named
  const slash = path.lastIndexOf('/')
  const folder = path.slice(0, slash)
  if (folder !== DESCRIPTOR_FOLDER_LINK && folder !== DESCRIPTOR_FOLDER_TARGET) return null
  const digits = path.slice(slash + 1)
  if (!/^[0-9]{1,9}$/.test(digits)) return null
  const fd = Number(digits)
  return fd <= FD_STDERR || isOpen(fd) ? fd : null
}

/**
 * The duplications a redirect onto a descriptor's path makes, as bash opens
 * one on Linux (`> /dev/stderr` is `>&2`, `< /dev/fd/3` is `<&3`,
 * `&> /dev/stdout` is `>&1 2>&1`, `< /dev/stdin` keeps the fd 0 the redirects
 * before it left); null for any other target. Deliberate divergence: Linux reopens a descriptor's file, so
 * `> /dev/stdout` on a stdout redirected to a file truncates it there; this
 * duplicates, as bash does where the system has no such paths. Mirrors
 * Python's `named_descriptor`.
 */
export function namedDescriptor(
  redirect: Redirect,
  isOpen: (fd: number) => boolean,
): readonly Redirect[] | null {
  if (
    redirect.kind !== RedirectKind.STDOUT &&
    redirect.kind !== RedirectKind.STDERR &&
    redirect.kind !== RedirectKind.STDIN
  ) {
    return null
  }
  const target: unknown = redirect.target
  const path =
    target instanceof PathSpec ? target.virtual : typeof target === 'string' ? target : null
  if (path === null) return null
  const fd = descriptorOf(path, isOpen)
  if (fd === null) return null
  if (redirect.kind === RedirectKind.STDIN) {
    return [new Redirect({ fd: redirect.fd, target: fd, kind: RedirectKind.DUP_INPUT })]
  }
  if (redirect.fd === FD_BOTH) {
    return [
      new Redirect({ fd: FD_STDOUT, target: fd, kind: RedirectKind.DUP_OUTPUT }),
      new Redirect({ fd: FD_STDERR, target: FD_STDOUT, kind: RedirectKind.DUP_OUTPUT }),
    ]
  }
  return [new Redirect({ fd: redirect.fd, target: fd, kind: RedirectKind.DUP_OUTPUT })]
}

/**
 * The descriptor operations a redirect makes, in order: a move (`3>&4-`)
 * duplicates its source, then closes it.
 */
export function redirectOperations(redirect: Redirect): readonly Redirect[] {
  if (!redirect.move || redirect.target === redirect.fd) return [redirect]
  return [
    redirect,
    new Redirect({ fd: redirect.target as number, target: FD_CLOSE, kind: redirect.kind }),
  ]
}

/** Bash's error for a closed descriptor, in the running shell's voice. */
export function badDescriptorLine(fd: number | string): Uint8Array {
  return encodeText(`${shellVoice()}${String(fd)}: Bad file descriptor\n`)
}

/**
 * An open file description: the name it was opened by (`scope`), which its
 * errors name, and the file it writes. A streamed redirect's description is
 * bound (`landed`) to the file its open reached, links followed, as a
 * descriptor holds an inode: a rename carries it along, and a removal or
 * another file renamed over it leaves it `lost`, its writes going nowhere.
 */
export class FileDescription {
  opened = false
  offset = 0
  source: FileInput | null = null
  emit: ((data: Uint8Array) => Promise<void>) | null = null
  /** Settles when the last write through this description has. */
  writing: Promise<void> = Promise.resolve()
  landed: PathSpec | null = null
  lost = false
  constructor(
    readonly scope: PathSpec,
    readonly append = false,
    readonly pipe = false,
  ) {}

  /** The file the description writes. */
  get where(): PathSpec {
    return this.landed ?? this.scope
  }
}

/**
 * The stats of the files among `inputs` a `<` opened: a file's, a device's,
 * or a directory's, whether the input is the directory or reads from it;
 * anything else among them is passed over. Mirrors Python's opened_stats.
 */
export function openedStats(inputs: Iterable<unknown>): OpenedStat[] {
  const found: OpenedStat[] = []
  for (const input of inputs) {
    const source =
      input instanceof SharedInput && input.directory !== null ? input.directory : input
    if (
      !(source instanceof SharedInput) &&
      !(source instanceof DeviceInput) &&
      !(source instanceof DirectoryInput)
    )
      continue
    if (source.fstat !== null && 'keep' in source.fstat) found.push(source.fstat as OpenedStat)
  }
  return found
}

/**
 * The file a level's stdout writes as a command starts: a streamed
 * description's file wherever the line moved it, none once the line removed
 * it. Mirrors Python's output_target.
 */
export function outputTarget(output: string | FileDescription | null): string | null {
  if (!(output instanceof FileDescription)) return output
  return output.lost ? null : output.where.virtual
}

/**
 * The reader of a file a descriptor opened (`exec 3<> f`). A write through its
 * description reopens the reader where the write left the offset
 * (`description.offset`), so the reader's position counts from there, and an
 * lseek moves it from there. Mirrors Python's FileInput.
 */
export class FileInput extends SharedInput {
  constructor(
    readonly description: FileDescription,
    data: ByteSource,
    fstat: FstatFn,
    path: string,
  ) {
    super(data, null, true, fstat, null, path)
  }
  override dup(): this {
    return this
  }

  /** `SharedInput.remaining`, the offset counted from the file's start. */
  override async remaining(): Promise<readonly [number, number] | null> {
    const found = await super.remaining()
    if (found === null) return null
    const size = found[1]
    return [Math.min(this.description.offset + this.lines.position, size), size]
  }

  /** `SharedInput.seekTo`, `end` counted from the file's start. */
  override seekTo(end: number): Promise<void> {
    return this.lines.seekTo(Math.max(end - this.description.offset, 0))
  }
}

/**
 * The stdout or stderr a level was given rather than opened. A descriptor
 * copied from it (`3>&1`, `exec 3>&1`) keeps naming it after the level
 * rebinds its own (`3>&1 >f`), as bash's copy keeps the open file
 * description. `origin` is the stream of a shell that a redirect's own was as
 * it began. Mirrors Python's Inherited.
 */
export class Inherited {
  constructor(
    readonly owner: StreamOwner,
    readonly channel: Channel,
    readonly origin: Inherited | null = null,
  ) {}
}

/**
 * What one level's command wrote, in order, for the level to route. A chunk
 * on a channel goes through the level's descriptor table; one written to a
 * stream another level owns stays in place on its way up to that level, so it
 * lands among the bytes written around it. `outputFile` is the regular file
 * the level's stdout writes, if one does, which a command writing to the level
 * may not read as its input (`cat f >> f`), or the description a streamed
 * redirect writes it through, which a rename the line makes moves and which
 * the levels below share.
 * Mirrors Python's Recorder.
 */
export class Recorder extends JobConsole {
  readonly chunks: [Channel | Inherited, number, number][] = []
  readonly owner: StreamOwner = Symbol('recorder')
  outputFile: string | FileDescription | null = null
  /**
   * Set when a stdout write went to a descriptor that takes none (`exec
   * 1<f`), for the statement that wrote it to fail. Mirrors Python's refused.
   */
  refused = false
  private storage = new ByteSpool()
  private writing = Promise.resolve()
  private pending = 0
  /** Whether a write is under way or recorded bytes wait to be taken. Mirrors Python's busy. */
  get busy(): boolean {
    return this.pending > 0 || this.chunks.length > 0
  }
  protected async record(key: Channel | Inherited, data: Uint8Array): Promise<void> {
    this.pending++
    const before = this.writing
    let done = (): void => undefined
    this.writing = new Promise((resolve) => {
      done = resolve
    })
    try {
      await before
      const start = this.storage.size
      await this.storage.append(data)
      const last = this.chunks.at(-1)
      if (last?.[0] === key && last[1] + last[2] === start) last[2] += data.length
      else this.chunks.push([key, start, data.length])
    } finally {
      this.pending--
      done()
    }
  }
  override async emit(channel: Channel, data: Uint8Array): Promise<void> {
    await this.record(channel, data)
  }
  override async emitTo(stream: OwnedStream, data: Uint8Array): Promise<void> {
    await this.record(stream instanceof Inherited ? stream : stream.channel, data)
  }
  /** Forget what was recorded on a channel; whether anything was. Mirrors Python's drop. */
  drop(channel: Channel): boolean {
    const kept = this.chunks.filter(([key]) => key !== channel)
    const dropped = kept.length < this.chunks.length
    this.chunks.splice(0, this.chunks.length, ...kept)
    return dropped
  }
  /**
   * Drop what was recorded and never taken, for a level that failed before
   * it routed its output; a late job write starts afresh. Mirrors Python.
   */
  override async close(): Promise<void> {
    await this.writing
    this.chunks.splice(0)
    const storage = this.storage
    this.storage = new ByteSpool()
    try {
      await storage.close()
    } finally {
      await super.close()
    }
  }
  async take(): Promise<[Channel | Inherited, ByteSource][]> {
    await this.writing
    const entries = this.chunks.splice(0),
      storage = this.storage
    this.storage = new ByteSpool()
    if (storage.size <= storage.memoryLimit) {
      try {
        const data = await storage.read(0, storage.size)
        return entries.map(([key, start, size]) => [key, data.slice(start, start + size)])
      } finally {
        await storage.close()
      }
    }
    let remaining = entries.length
    const release = async (): Promise<void> => {
      if (--remaining === 0) await storage.close()
    }
    return entries.map(([key, start, size]) => [
      key,
      new OutputStream(storage.stream(start, size), release),
    ])
  }
}

/**
 * The console a level's writes to a stream above it go on to: its sink, or
 * the enclosing level's recorder when the level returns its output as a value
 * or writes to a terminal of its own (a line's, a substitution's), which owns
 * no stream above it. `enclosing` is that recorder, its caller's. Mirrors
 * Python's beyond.
 */
export function beyond(sink: JobConsole | null, enclosing: JobConsole | null): JobConsole | null {
  return sink !== null && !(sink instanceof Terminal) ? sink : enclosing
}

/**
 * Send bytes written to a stream another level owns toward it (`beyond`). A
 * console that keeps no streams takes them on their channel. False when there
 * is nowhere above. Mirrors Python's deliver.
 */
export async function deliver(
  sink: JobConsole | null,
  stream: Inherited,
  data: ByteSource,
  enclosing: JobConsole | null,
): Promise<boolean> {
  const target = beyond(sink, enclosing)
  if (target === null) return false
  for await (const part of chunks(data)) await target.emitTo(stream, part)
  return true
}

export interface Descriptor {
  readonly identity: string
  readonly append: boolean
  readonly source: SharedInput | null
  readonly file: FileDescription | null
  readonly stream?: Inherited | null
}

/** The files a level's descriptors write, which an op of the line may reach (`Caller.streamed`). */
export interface OpenFiles {
  /** The open file descriptions, one of them maybe twice. */
  descriptions(): Iterable<FileDescription>
  /** Commit what went into a file, for an op that reaches it: one of `descriptions`, or any other. */
  hold(file: FileDescription): Promise<void>
}

/**
 * A descriptor a running redirect took over, which it puts back as it ends.
 * Mirrors Python's Shadowed.
 */
export interface Shadowed {
  /**
   * The stream it writes, which stays open meanwhile, as bash keeps a copy;
   * null when it writes none, or the shell ends with the redirect, which keeps
   * none.
   */
  readonly held: Inherited | null
  /** Where an `exec` had moved it (`SessionState.moved`). */
  readonly moved: Descriptor | null
  /** What the redirect points it at. */
  readonly given: Descriptor
  /** What it puts back; absent when it was not open, or the shell ends with the redirect. */
  readonly kept?: Descriptor | undefined
}

/** A redirect a shell runs a command under. Mirrors Python's Level. */
export interface Level {
  /** The descriptors it took over. */
  readonly shadowed: ReadonlyMap<number, Shadowed>
  /**
   * Where an `exec` had stdout and stderr (`SessionState.moved`) as its
   * command began.
   */
  readonly began: ReadonlyMap<number, Descriptor | null>
  /** The shell's descriptors as it found them. */
  readonly before: ReadonlyMap<number, Descriptor>
}
