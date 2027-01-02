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
  clockReply,
  epochOfLocal,
  epochToIso,
  localSeconds,
  nowIso,
  statEpoch,
} from '../../../utils/dates.ts'
import { zoneFromEnv } from '../../../utils/timezone.ts'
import type { util } from 'zod'
import { currentCaller, runLanding } from '../../../context/session_context.ts'
import { classify } from '../../../errors/classify.ts'
import {
  eexist,
  eisdir,
  eloop,
  enoent,
  exdev,
  isFsError,
  isWalkError,
  strerrorOf,
} from '../../../errors/fs.ts'
import { fsErrorLine } from '../../../errors/render.ts'
import { StoreError } from '../../../errors/types.ts'
import { SharedInput } from '../../../io/async_line_iterator.ts'
import { chunks } from '../../../io/cooperative.ts'
import { PipeClosed } from '../../../io/errors.ts'
import { checkMemory } from '../../../io/memory.ts'
import { ByteSpool, spooledPair } from '../../../io/spool.ts'
import { drain } from '../../../io/stream.ts'
import type { ByteSource, IOResult } from '../../../io/types.ts'
import { ByteWriter } from '../../../io/writer.ts'
import { openStream, serveRequests, type Served } from '../../../rs/stream.ts'
import type { OnDemandModule } from '../../../rs/wasm/on_demand.ts'
import { byteView, encodeText, textView } from '../../../shell/bytes.ts'
import { STDIN_PATHS } from '../../../shell/constants.ts'
import { shellJoin } from '../../../shell/join.ts'
import {
  FileType,
  LINK_TARGET_KEY,
  PathSpec,
  type FileStat,
  type JsonValue,
  type SetAttrFields,
} from '../../../types.ts'
import { concat } from '../../../stdlib/bytes.ts'
import { getLogger } from '../../../utils/log.ts'
import { CycleError } from '../../../utils/errors.ts'
import { posixMode } from '../../../utils/stat_view.ts'
import type { Context } from '../../types.ts'
import { quoteText } from '../../quote.ts'
import { callerStream } from '../generic_bind/dispatch.ts'
import type { DispatchFn } from '../../../runtime/types.ts'
import { dispatchOf, linkLocation, linksOf, mountsOf } from './links.ts'
import { isStdin, rangedStream, resolveSource, stdinByName, stdinUnopened } from './stream.ts'
import { CHUNK_SIZE } from '../../../io/constants.ts'
import { compareCodePoints } from '../../../stdlib/str.ts'

// The operands a program reads its standard input by: `-`, and the paths that
// name descriptor 0.
const STDIN_NAMES: ReadonlySet<string> = new Set(['-', ...STDIN_PATHS])
// Combine a batch only when all its fragments fit in one ordinary chunk.
const READ_BATCH = 256
// How many planned members one `members` reply hands over.
const MEMBER_BATCH = 1024
const logger = getLogger('mirage.commands.builtin.utils.stream_host')

async function* spooled(spool: ByteSpool): AsyncIterable<Uint8Array> {
  try {
    yield* spool.stream()
  } finally {
    await spool.close()
  }
}

async function close(source: AsyncIterator<Uint8Array>): Promise<void> {
  await source.return?.()
}

async function finishPlan(
  planned: Iterator<util.JSONType> | AsyncIterator<util.JSONType> | null,
): Promise<void> {
  await planned?.return?.(undefined)
}

/**
 * A failed request's reply: the failure's words, whether it is the store's own,
 * and the condition it names, when the vocabulary names one.
 */
function failure(err: unknown): Record<string, util.JSONType> {
  const errno = classify(err)
  const error = byteView(strerrorOf(err))
  if (err instanceof StoreError) return { error, store: true }
  return errno === null ? { error } : { error, errno }
}

/**
 * The files and commands a mirage-rs stream reaches, through the workspace.
 * An input opens on its first read. An operand still holding its
 * command-line spelling reads through the mount's own reader, the way it
 * was resolved, unless another mount serves it; every other name reads
 * through the dispatcher, as writes go through it. Every stdin reader (`-`,
 * `/dev/stdin` and a command run without input of its own) shares one
 * cursor, so none replays what another read. A write is held until the
 * stream flushes it. `dash`: an operand `-` names stdin (see `isStdin`);
 * `command`: the command a failed operand's line names, worded as
 * `fsErrorLine` words it, and that may create no file one of its operands
 * names, empty leaving both to the stream;
 * `local`: whether the mount serves an operand, every one by default, as it
 * resolved them; `unbuffered`: the stream read no further into standard
 * input than it used, so what it hands back the next command reads;
 * `sized`: an operand's length where a read may open past the bytes it
 * skips (`fileSize`), absent opening every input at its start;
 * `keepsOpen`: the command keeps each file it opened open after reading it
 * to its end, as mawk does, so with standard input never open the first
 * such file holds descriptor 0 and a `-` read after it finds nothing
 * (`stdinUnopened`).
 * Mirrors Python's StreamHost.
 */
export class StreamHost {
  readonly errors = new ByteSpool()
  private readonly stdin: AsyncIterator<Uint8Array>
  private readonly shared: SharedInput | undefined
  private left: Uint8Array = new Uint8Array()
  private readonly caller = currentCaller()
  private readonly inputs = new Map<number, AsyncIterator<Uint8Array>>()
  private readonly named = new Map<number, PathSpec>()
  private readonly spools = new Map<number, ByteSpool>()
  private readonly outputs = new Map<string, ByteWriter>()
  // Files the stream writes and moves or removes before it ends, removed at
  // close when it ends first.
  private readonly scratch = new Set<string>()
  private readonly lengths = new Map<string, number | null>()
  private readonly reuses: boolean
  private taken = false
  private planner: (() => Iterable<util.JSONType> | AsyncIterable<util.JSONType>) | null = null
  private planned: Iterator<util.JSONType> | AsyncIterator<util.JSONType> | null = null

  constructor(
    private readonly operands: readonly PathSpec[],
    private readonly stream: (
      p: PathSpec,
      offset?: number,
      size?: number | null,
    ) => AsyncIterable<Uint8Array>,
    private readonly ctx: Context,
    private readonly dash = true,
    private readonly command = '',
    private readonly local: (path: PathSpec) => boolean = () => true,
    private readonly unbuffered = false,
    private readonly sized?: (p: PathSpec) => Promise<number | null>,
    keepsOpen = false,
  ) {
    this.reuses = keepsOpen && stdinUnopened(ctx.stdin ?? null)
    this.stdin = resolveSource(ctx.stdin)[Symbol.asyncIterator]()
    this.shared = ctx.stdin instanceof SharedInput ? ctx.stdin : undefined
  }

  /**
   * Hand what the command planned to the stream a batch at a time as it
   * asks, each pass from the first member, so neither its config nor its
   * memory holds the whole plan, and a member is made only when its batch
   * is asked for.
   *
   * Args:
   *   members (() => Iterable<util.JSONType> | AsyncIterable<util.JSONType>):
   *     makes the plan, in order, once for each pass the stream takes.
   */
  plan(members: () => Iterable<util.JSONType> | AsyncIterable<util.JSONType>): void {
    this.planner = members
  }

  async *stdinView(name: PathSpec | null = null): AsyncIterable<Uint8Array> {
    if (this.taken) return
    const named = name === null ? null : stdinByName(this.ctx.stdin ?? null, name)
    if (named !== null) {
      yield* named
      return
    }
    const shared = this.shared
    if (shared !== undefined) {
      // Shared input arrives whole and is cut here, so what the stream
      // hands back takes the rest of its chunk with it.
      for (let chunk = await shared.lines.readChunk(); chunk !== null;) {
        for (let offset = 0; offset < chunk.byteLength; offset += CHUNK_SIZE) {
          this.left = chunk.subarray(offset + CHUNK_SIZE)
          yield chunk.subarray(offset, offset + CHUNK_SIZE)
        }
        chunk = await shared.lines.readChunk()
      }
      this.left = new Uint8Array()
      return
    }
    for (;;) {
      const next = await this.stdin.next()
      if (next.done === true) return
      yield next.value
    }
  }

  /** Read a file; `local`: an operand this mount's backend serves. */
  private async *readPath(name: string | PathSpec, local = false): AsyncIterable<Uint8Array> {
    const dispatch = dispatchOf(this.ctx)
    if (dispatch === undefined && !local) throw enoent(name)
    const path = PathSpec.fromStrPath(name, undefined, this.ctx.cwd)
    const source = (
      local || dispatch === undefined
        ? this.stream(path)
        : callerStream(dispatch, this.caller, path)
    )[Symbol.asyncIterator]()
    try {
      const first = await source.next()
      this.taken ||= this.reuses
      if (first.done === true) return
      yield first.value
      for (let next = await source.next(); next.done !== true; next = await source.next()) {
        yield next.value
      }
    } finally {
      await source.return?.()
    }
  }

  /**
   * Open an input by name: `-` or `/dev/stdin` is stdin; `operand` is the
   * operand, from 1, the name came from; `file` is a file a script names,
   * which no spelling of stdin stands for; `asOperand` is a name standing in
   * for an operand (unzip's `X.zip` for `X`), read as an operand is.
   */
  openInput(
    name: string,
    operand: number | null,
    file = false,
    asOperand = false,
  ): AsyncIterable<Uint8Array> {
    if (file) return this.readPath(name)
    const path =
      this.operand(name, operand) ??
      (asOperand ? PathSpec.fromStrPath(name, undefined, this.ctx.cwd) : undefined)
    if (path !== undefined) {
      if (isStdin(path, this.dash)) return this.stdinView(path)
      return this.readPath(path, this.local(path))
    }
    if (STDIN_NAMES.has(name)) return this.stdinView()
    return this.readPath(name)
  }

  /** The operand a name is, when it still holds its spelling. */
  private operand(name: string, operand: number | null): PathSpec | undefined {
    if (operand === null || operand <= 0 || operand > this.operands.length) return undefined
    const path = this.operands[operand - 1]
    return path?.rawPath === name ? path : undefined
  }

  /** Commit one file's writes, or every file's; the first failure stops it, and its reply, naming the file, is returned. */
  async flushOutput(name?: string): Promise<Record<string, util.JSONType> | null> {
    const names = name === undefined ? [...this.outputs.keys()] : [name]
    for (const key of names) {
      const writer = this.outputs.get(key)
      this.outputs.delete(key)
      if (writer === undefined) continue
      try {
        await writer.finish()
      } catch (error) {
        if (!isWalkError(error)) throw error
        return { ...failure(error), path: key }
      }
    }
    return null
  }

  /** Do one request a stream makes. */
  async serve(request: Readonly<Record<string, util.JSONType>>, data: Uint8Array): Promise<Served> {
    const fd = typeof request.fd === 'number' ? request.fd : null
    switch (request.op) {
      case 'read':
        if (fd !== null) return this.read(fd, request)
        break
      case 'close': {
        const source = fd === null ? undefined : this.inputs.get(fd)
        const spool = fd === null ? undefined : this.spools.get(fd)
        if (fd !== null) {
          this.inputs.delete(fd)
          this.spools.delete(fd)
        }
        if (source !== undefined) await close(source)
        if (spool !== undefined) await spool.close()
        return { reply: {} }
      }
      case 'write':
        return this.write(request, data)
      case 'scratch':
        this.scratch.add(request.path as string)
        return { reply: {} }
      case 'unlink':
      case 'mkdir':
      case 'stat':
      case 'rmdir': {
        const path = typeof request.path === 'string' ? request.path : ''
        if (request.op === 'stat' && request.unread === true && !this.mayBePipe(path))
          return { reply: { kind: 'file' } }
        const served = await this.pathOp(request.op, path)
        // A scratch file stays named until it is gone, so a refused or
        // withdrawn unlink is tried again at close.
        const reply = served.reply
        if (request.op === 'unlink' && (!('error' in reply) || reply.errno === 'ENOENT'))
          this.scratch.delete(path)
        return served
      }
      case 'chmod':
        return this.setAttrs(typeof request.path === 'string' ? request.path : '', {
          mode: typeof request.mode === 'number' ? request.mode : 0,
        })
      case 'utime': {
        const seconds = typeof request.mtime === 'number' ? request.mtime : 0
        const at =
          request.local === true ? epochOfLocal(seconds, zoneFromEnv(this.ctx.env)) : seconds
        return this.setAttrs(typeof request.path === 'string' ? request.path : '', {
          mtime: epochToIso(at),
          atime: nowIso(),
        })
      }
      case 'readlink':
        return this.readlink(typeof request.path === 'string' ? request.path : '')
      case 'symlink':
        return this.symlink(
          typeof request.path === 'string' ? request.path : '',
          typeof request.target === 'string' ? request.target : '',
        )
      case 'copy':
      case 'rename':
        return this.move(
          request.op,
          typeof request.path === 'string' ? request.path : '',
          typeof request.to === 'string' ? request.to : '',
        )
      case 'unread':
        this.unread(data)
        return { reply: {} }
      case 'fill':
        if (typeof request.into === 'number') return this.fill(request.into, request)
        break
      case 'flush': {
        const failed = await this.flushOutput(
          typeof request.path === 'string' ? request.path : undefined,
        )
        return { reply: failed ?? {} }
      }
      case 'spool':
        if (fd !== null) {
          let spool = this.spools.get(fd)
          if (spool === undefined) {
            spool = new ByteSpool()
            this.spools.set(fd, spool)
          }
          await spool.append(data)
          return { reply: {} }
        }
        break
      case 'emit':
        if (fd !== null && typeof request.skip === 'number' && typeof request.size === 'number') {
          const held = this.spools.get(fd)
          return { reply: {}, output: held?.stream(request.skip, request.size) ?? null }
        }
        if (fd !== null) {
          const spool = this.spools.get(fd)
          this.spools.delete(fd)
          return { reply: {}, output: spool === undefined ? null : spooled(spool) }
        }
        break
      case 'run':
        return this.run(request)
      case 'clock':
        return { reply: {}, data: clockReply() }
      case 'memory':
        checkMemory(Number(request.size))
        return { reply: {} }
      case 'members': {
        if (request.start === true && this.planner !== null) {
          await finishPlan(this.planned)
          const members = this.planner()
          this.planned =
            Symbol.asyncIterator in members
              ? members[Symbol.asyncIterator]()
              : members[Symbol.iterator]()
        }
        const planned = this.planned
        if (planned === null) throw new Error('the stream asked for a plan the command never gave')
        const batch: util.JSONType[] = []
        let ended = false
        while (!ended && batch.length < MEMBER_BATCH) {
          const next = await planned.next()
          if (next.done === true) ended = true
          else batch.push(next.value)
        }
        return { reply: { end: ended }, data: encodeText(JSON.stringify(batch)) }
      }
      case 'walls': {
        const zone = zoneFromEnv(this.ctx.env)
        const times = Array.isArray(request.times) ? request.times : []
        return { reply: { walls: times.map((at) => localSeconds(Number(at), zone)) } }
      }
    }
    throw new Error(`unknown stream request: ${JSON.stringify(request.op)}`)
  }

  /**
   * The input a read or a fill opens: an operand, a name, or a spool past its
   * first `skip` bytes, where nothing spooled reads as empty.
   */
  private open(
    fd: number,
    request: Readonly<Record<string, util.JSONType>>,
  ): AsyncIterableIterator<Uint8Array> | undefined {
    if (typeof request.spool === 'number') {
      const skip = typeof request.skip === 'number' ? request.skip : 0
      return this.spools.get(request.spool)?.stream(skip)
    }
    if (typeof request.path !== 'string') return undefined
    const operand = typeof request.operand === 'number' ? request.operand : null
    const name = textView(request.path)
    const named = this.command === '' ? undefined : this.operand(name, operand)
    if (named !== undefined) this.named.set(fd, named)
    // Each pull loses to the abort, and a producer left mid-pull is closed
    // without a wait.
    const opened = this.openInput(name, operand, request.file === true, request.as_operand === true)
    return chunks(opened, this.ctx.signal, false)
  }

  /**
   * Open an input for a read. A range (`skip`, at most `size` bytes) opens an
   * operand past the bytes it skips where its length is known, and the reply
   * says how far (`skipped`) and that length (`size`); any other input opens
   * at its start.
   */
  private async start(
    fd: number,
    request: Readonly<Record<string, util.JSONType>>,
  ): Promise<[Record<string, util.JSONType>, AsyncIterableIterator<Uint8Array> | undefined]> {
    const { path, skip, operand, size } = request
    const sized = this.sized
    if (
      sized === undefined ||
      typeof path !== 'string' ||
      typeof skip !== 'number' ||
      typeof operand !== 'number'
    )
      return [{}, this.open(fd, request)]
    const named = this.operand(textView(path), operand)
    if (named === undefined || isStdin(named, this.dash) || !this.local(named))
      return [{}, this.open(fd, request)]
    if (this.command !== '') this.named.set(fd, named)
    if (!this.lengths.has(named.virtual)) this.lengths.set(named.virtual, await sized(named))
    const length = this.lengths.get(named.virtual) ?? null
    if (length === null) return [{}, this.open(fd, request)]
    const start = Math.min(skip, length)
    const end = typeof size === 'number' ? Math.min(length, start + size) : length
    const opened = { skipped: start, size: length }
    if (start >= end) {
      // A skip past the whole file still opens it: one that refuses fails
      // here, and its bytes are not skipped.
      if (start > 0) await drain(rangedStream(this.stream, named, 0, 1))
      this.named.delete(fd)
      return [opened, undefined]
    }
    return [opened, chunks(rangedStream(this.stream, named, start, end), this.ctx.signal, false)]
  }

  /**
   * A failed input's reply, or a throw for what is not the file's own: the
   * failure's words, and the line the command words for an operand.
   */
  private failed(fd: number, err: unknown): Served {
    if (!isFsError(err) && classify(err) === null) throw err
    const reply = failure(err)
    const named = this.named.get(fd)
    this.named.delete(fd)
    if (named !== undefined) reply.line = byteView(fsErrorLine(this.command, named, err))
    return { reply }
  }

  /** Read an input whole into spool `into` and answer its length. */
  private async fill(
    into: number,
    request: Readonly<Record<string, util.JSONType>>,
  ): Promise<Served> {
    let spool = this.spools.get(into)
    if (spool === undefined) {
      spool = new ByteSpool()
      this.spools.set(into, spool)
    }
    const source = this.open(into, request)
    try {
      if (source !== undefined) await spool.fill(source)
    } catch (err) {
      return this.failed(into, err)
    }
    this.named.delete(into)
    return { reply: { size: spool.size } }
  }

  private async read(
    fd: number,
    request: Readonly<Record<string, util.JSONType>>,
  ): Promise<Served> {
    if (typeof request.spool === 'number' && typeof request.size === 'number') {
      // A window comes whole, and nothing stays open.
      const held = this.spools.get(request.spool)
      const skip = typeof request.skip === 'number' ? request.skip : 0
      if (held === undefined || skip >= held.size) return { reply: {} }
      return { reply: {}, data: await held.read(skip, Math.min(request.size, held.size - skip)) }
    }
    let source = this.inputs.get(fd)
    let opened: Record<string, util.JSONType> = {}
    if (source === undefined) {
      try {
        ;[opened, source] = await this.start(fd, request)
      } catch (err) {
        return this.failed(fd, err)
      }
      if (source !== undefined) this.inputs.set(fd, source)
    }
    if (source === undefined) return { reply: { ...opened, end: true } }
    let next: IteratorResult<Uint8Array>
    let data: Uint8Array | Uint8Array[] | undefined
    try {
      next = await source.next()
      if (next.done !== true) {
        const { least } = request
        data = next.value
        if (typeof least !== 'number' || data.byteLength >= least) return { reply: opened, data }
        // Keep full chunks separate, but bound the number of tiny
        // fragments held until Rust takes a whole file.
        const parts = [data]
        let size = data.byteLength
        let start = 0
        let before = 0
        while (size < least) {
          next = await source.next()
          if (next.done === true) break
          parts.push(next.value)
          size += next.value.byteLength
          if (parts.length - start === READ_BATCH) {
            if (size - before <= CHUNK_SIZE) {
              const batch = concat(parts.slice(start))
              parts.length = start
              parts.push(batch)
            }
            start = parts.length
            before = size
          }
        }
        data = parts.length === 1 ? parts[0] : parts
      }
    } catch (err) {
      this.inputs.delete(fd)
      return this.failed(fd, err)
    }
    if (next.done === true) {
      this.inputs.delete(fd)
      this.named.delete(fd)
      opened.end = true
    }
    return data === undefined ? { reply: opened } : { reply: opened, data }
  }

  /**
   * Write to a file: `append` adds to it, otherwise it is emptied first,
   * every held write committed before; `atomic` replaces it whole, once
   * flushed, with what this and later writes carry, and `create` writes it
   * whole as they carry it, `whole` from this write's bytes alone; `spool`
   * writes that spool's bytes past its first `skip` and drops it, or, with
   * `size`, that many of them and keeps it, with `create` the file whole
   * from them.
   */
  private async write(
    request: Readonly<Record<string, util.JSONType>>,
    data: Uint8Array,
  ): Promise<Served> {
    const dispatch = dispatchOf(this.ctx)
    if (dispatch === undefined) return { reply: { fatal: 'file output requires a workspace' } }
    const name = typeof request.path === 'string' ? request.path : ''
    const path = PathSpec.fromStrPath(textView(name), undefined, this.ctx.cwd)
    // GNU split refuses an output that is its input before it empties it;
    // csplit is refused alike, where GNU's empties its input.
    if (request.create === true && this.command !== '') {
      if (this.operands.some((spec) => spec.virtual === path.virtual)) {
        const line = `'${quoteText(textView(name))}' would overwrite input`
        const refused = byteView(`${this.command}: ${line}; aborting\n`)
        return { reply: { error: refused, line: refused } }
      }
    }
    if (request.whole === true) {
      try {
        await dispatch('write', path, [data])
      } catch (error) {
        if (!isWalkError(error)) throw error
        return { reply: failure(error) }
      }
      return { reply: {} }
    }
    const skip = typeof request.skip === 'number' ? request.skip : 0
    const size = typeof request.size === 'number' ? request.size : undefined
    if (request.create === true && typeof request.spool === 'number' && size !== undefined) {
      // A window of a spool is the whole file, written as one call.
      const held = this.spools.get(request.spool)
      try {
        await dispatch('write', path, [held?.stream(skip, size) ?? new Uint8Array()])
      } catch (error) {
        if (!isWalkError(error)) throw error
        return { reply: failure(error) }
      }
      return { reply: {} }
    }
    const spool = typeof request.spool === 'number' ? this.spools.get(request.spool) : undefined
    if (typeof request.spool === 'number' && size === undefined) this.spools.delete(request.spool)
    try {
      const atomic = request.atomic === true
      if (atomic || request.create === true) {
        await this.outputs.get(name)?.abort()
        this.outputs.delete(name)
        // The replacement opens now, so a refusal is reported before the
        // stream reads on.
        const replacement = new ByteWriter(async (source) => {
          await dispatch('write', path, [source], atomic ? { atomic } : {})
        })
        try {
          await replacement.opened()
        } catch (error) {
          await replacement.abort()
          throw error
        }
        this.outputs.set(name, replacement)
      } else if (request.append !== true) {
        const failed = await this.flushOutput()
        if (failed !== null) return { reply: failed }
        await dispatch('write', path, [new Uint8Array()])
      }
      let writer = this.outputs.get(name)
      if (writer === undefined && (data.byteLength > 0 || spool !== undefined)) {
        writer = new ByteWriter(async (source) => {
          await dispatch('append', path, [source])
        })
        this.outputs.set(name, writer)
      }
      if (writer !== undefined && data.byteLength > 0) await writer.write(data)
      if (writer !== undefined && spool !== undefined) {
        for await (const chunk of spool.stream(skip, size)) await writer.write(chunk)
      }
    } catch (error) {
      if (!isWalkError(error)) throw error
      return { reply: failure(error) }
    } finally {
      if (size === undefined) await spool?.close()
    }
    return { reply: {} }
  }

  /** Give a path a mode or a time, as its mount or the workspace's
   * attribute overlay keeps them; a local time is read in the session's
   * zone. */
  private async setAttrs(name: string, fields: SetAttrFields): Promise<Served> {
    if (this.ctx.vfs === undefined) return { reply: { fatal: 'file output requires a workspace' } }
    try {
      await this.ctx.vfs.setattr(
        PathSpec.fromStrPath(textView(name), undefined, this.ctx.cwd),
        fields,
      )
    } catch (error) {
      if (!isWalkError(error)) throw error
      return { reply: failure(error) }
    }
    return { reply: {} }
  }

  /** Unlink, make (one level) or stat a path; a stat answers what stands there, `dir` or `file`, with its permission bits and time, or why it found nothing. */
  /**
   * Remove a scratch file the stream left, as a landing, which goes however
   * the run ended; one already gone is left alone.
   */
  private async remove(name: string): Promise<void> {
    const dispatch = dispatchOf(this.ctx)
    if (dispatch === undefined) return
    const path = PathSpec.fromStrPath(textView(name), undefined, this.ctx.cwd)
    try {
      await runLanding(() => dispatch('unlink', path))
    } catch (error) {
      if (!isWalkError(error)) throw error
      logger.debug?.(`scratch file ${path.virtual} not removed`, error)
    }
  }

  /**
   * Whether a file a stream would leave half read may be a pipe, whose writer
   * would meet a closed reader. Mirrors Python's `_may_be_pipe`.
   */
  private mayBePipe(name: string): boolean {
    const mounts = mountsOf(this.ctx)
    if (mounts?.namedPipes === undefined) return true
    return mounts.namedPipes(PathSpec.fromStrPath(textView(name), undefined, this.ctx.cwd).virtual)
  }

  private async pathOp(op: 'unlink' | 'mkdir' | 'stat' | 'rmdir', name: string): Promise<Served> {
    const dispatch = dispatchOf(this.ctx)
    if (dispatch === undefined) return { reply: { fatal: 'file output requires a workspace' } }
    let found: unknown
    try {
      ;[found] = await dispatch(op, PathSpec.fromStrPath(textView(name), undefined, this.ctx.cwd))
    } catch (error) {
      if (!isWalkError(error)) throw error
      return { reply: failure(error) }
    }
    if (op !== 'stat' || found === null || found === undefined) return { reply: {} }
    const row = found as FileStat
    const kind = row.type === FileType.DIRECTORY ? 'dir' : 'file'
    return {
      reply: {
        kind,
        mode: posixMode(row) & 0o7777,
        ...(kind === 'file' && row.size !== null ? { length: row.size } : {}),
        ...this.stamp(row.modified),
      },
    }
  }

  // A stat's time in UTC and on the session's wall clock, the time a DOS
  // stamp is weighed against. Mirrors Python's `_stamp`.
  private stamp(modified: string | null): Record<string, JsonValue> {
    const mtime = statEpoch(modified)
    if (mtime === null) return { mtime: null }
    return { mtime, wall: localSeconds(mtime, zoneFromEnv(this.ctx.env)) }
  }

  /**
   * Where a name stands as lstat reaches it: every link above its final name
   * followed, the name itself kept.
   */
  private where(path: PathSpec): string {
    const links = linksOf(this.ctx)
    if (links === undefined) return path.virtual
    try {
      return linkLocation(links, path.virtual)
    } catch (error) {
      if (error instanceof CycleError) throw eloop(path)
      throw error
    }
  }

  /**
   * What a link holds, or that the name is no link; a name nothing stands at
   * answers why. The name itself is never followed, the links above it are.
   */
  private async readlink(name: string): Promise<Served> {
    const dispatch = dispatchOf(this.ctx)
    if (dispatch === undefined) return { reply: { fatal: 'file output requires a workspace' } }
    const path = PathSpec.fromStrPath(textView(name), undefined, this.ctx.cwd)
    try {
      const link = linksOf(this.ctx)?.statAt(this.where(path))
      const target = link?.extra[LINK_TARGET_KEY]
      if (link !== null && link !== undefined && typeof target === 'string') {
        await dispatch('readlink', path)
        return { reply: { target: byteView(target), ...this.stamp(link.modified) } }
      }
      const [found] = await dispatch('stat', path)
      if (found === null || found === undefined) throw enoent(path)
    } catch (error) {
      if (!isWalkError(error)) throw error
      return { reply: failure(error) }
    }
    return { reply: {} }
  }

  /** Make a link holding `target`, refused where anything stands. Mirrors Python's `_symlink`. */
  private async symlink(name: string, target: string): Promise<Served> {
    const dispatch = dispatchOf(this.ctx)
    if (dispatch === undefined) return { reply: { fatal: 'file output requires a workspace' } }
    const path = PathSpec.fromStrPath(textView(name), undefined, this.ctx.cwd)
    try {
      let standing = true
      try {
        await dispatch('stat', path, [], { nofollow: true })
      } catch (error) {
        if (classify(error) !== 'ENOENT') throw error
        standing = false
      }
      if (standing) throw eexist(path)
      await dispatch('symlink', path, [], { target: textView(target) })
    } catch (error) {
      if (!isWalkError(error)) throw error
      return { reply: failure(error) }
    }
    return { reply: {} }
  }

  /**
   * Move a name, a link as itself, or keep a copy of a file as a rename would
   * put it there (`keep`).
   */
  private async move(op: 'copy' | 'rename', source: string, target: string): Promise<Served> {
    const dispatch = dispatchOf(this.ctx)
    if (dispatch === undefined) return { reply: { fatal: 'file output requires a workspace' } }
    const src = PathSpec.fromStrPath(textView(source), undefined, this.ctx.cwd)
    const dst = PathSpec.fromStrPath(textView(target), undefined, this.ctx.cwd)
    try {
      if (op === 'rename') {
        await dispatch('rename', src, [dst])
        this.scratch.delete(source)
      } else await this.keep(dispatch, src, dst)
    } catch (error) {
      if (!isWalkError(error)) throw error
      return { reply: failure(error) }
    }
    return { reply: {} }
  }

  /**
   * Keep file `src` under `dst` as rename(2) would move it there: in place of
   * a file or link standing at `dst`, refused onto a directory or another
   * mount, its permission bits kept, and not at all where `dst` names `src`
   * itself. The store copies the bytes where it can; otherwise they stream
   * through.
   */
  private async keep(dispatch: DispatchFn, src: PathSpec, dst: PathSpec): Promise<void> {
    const mounts = mountsOf(this.ctx)
    if (mounts !== undefined && mounts.rootOf(src.virtual) !== mounts.rootOf(dst.virtual)) {
      throw exdev(src)
    }
    if (this.where(src) === this.where(dst)) return
    const [original] = await dispatch('stat', src)
    let standing: unknown
    try {
      ;[standing] = await dispatch('stat', dst, [], { nofollow: true })
    } catch (error) {
      if (classify(error) !== 'ENOENT') throw error
      standing = null
    }
    if (standing !== null && standing !== undefined) {
      if ((standing as FileStat).type === FileType.DIRECTORY) throw eisdir(dst)
      await dispatch('unlink', dst)
    }
    try {
      await dispatch('copy', src, [dst])
    } catch (error) {
      if (classify(error) !== 'ENOTSUP') throw error
      const [data] = await dispatch('read', src, [], { stream: true })
      await dispatch('write', dst, [data])
    }
    const mode = (original as FileStat | null | undefined)?.mode
    if (mode === null || mode === undefined) return
    try {
      await dispatch('setattr', dst, [], { mode })
    } catch (error) {
      if (classify(error) !== 'ENOTSUP') throw error
    }
  }

  /**
   * Give standard input back what the stream read of it and left, so the
   * next command reads on from there: -u read no further than it used, and a
   * file's offset goes back to where the stream stopped.
   */
  private unread(data: Uint8Array): void {
    const shared = this.shared
    if (shared === undefined || !(this.unbuffered || shared.seekable)) return
    const rest = concat([data, this.left])
    this.left = new Uint8Array()
    if (rest.length > 0) shared.lines.unread(rest)
  }

  /**
   * Run a command line in a subshell of the session, as sh -c would; `eval`
   * takes the line whole, so an empty one, a comment or a line ending in a
   * backslash runs as `sh -c` would run it.
   */
  private async run(request: Readonly<Record<string, util.JSONType>>): Promise<Served> {
    const shell = this.ctx.shell
    if (shell === undefined) return { reply: { fatal: 'running a command requires a workspace' } }
    // A pipe nothing was printed to has no spool, and is still its command's whole input.
    const spool =
      typeof request.stdin === 'number'
        ? (this.spools.get(request.stdin) ?? new ByteSpool())
        : undefined
    if (typeof request.stdin === 'number') this.spools.delete(request.stdin)
    // The descriptor itself, so the shell knows whose input it is.
    const source: ByteSource =
      spool === undefined ? (this.shared ?? this.stdinView()) : spool.stream()
    const command = textView(typeof request.command === 'string' ? request.command : '')
    let stdout: ByteSource | null
    let stderr: ByteSource | null
    let status: number
    try {
      const io = await shell(`( ${shellJoin(['eval', command])} )`, source)
      ;[stdout, stderr] = await spooledPair(io.stdout, io.stderr)
      status = io.exitCode
    } finally {
      await spool?.close()
    }
    await this.errors.fill(stderr ?? new Uint8Array())
    if (typeof request.stdout === 'number') {
      this.inputs.set(request.stdout, chunks(stdout ?? new Uint8Array())[Symbol.asyncIterator]())
      return { reply: { status } }
    }
    return { reply: { status }, output: stdout }
  }

  /**
   * Let go of the plan and every input, spool and uncommitted write, and
   * remove every scratch file the stream left, as a run cancelled or failed
   * partway leaves them.
   */
  async close(): Promise<void> {
    const writers = [...this.outputs.values()]
    this.outputs.clear()
    for (const writer of writers) await writer.abort()
    const scratch = [...this.scratch].sort(compareCodePoints)
    this.scratch.clear()
    for (const name of scratch) await this.remove(name)
    const inputs = [...this.inputs.values()]
    this.inputs.clear()
    for (const source of inputs) await close(source)
    const spools = [...this.spools.values()]
    this.spools.clear()
    for (const spool of spools) await spool.close()
    const planned = this.planned
    this.planned = null
    await finishPlan(planned)
  }
}

/**
 * Run a stream that reaches files through `host`, yielding its output as it
 * settles; output closed early, before its next write or where it reads on
 * (`BytePipe.checkReader`), still lets what it wrote to its files land.
 * What it says on stderr goes to a reader keeping errors among the output
 * before the chunk that follows it. `open` opens it on the module that
 * carries it, the main one by default. Mirrors Python's `hosted_stream`.
 */
export async function* hostedStream(
  kind: string,
  config: Readonly<Record<string, util.JSONType>>,
  host: StreamHost,
  io: IOResult,
  signal?: AbortSignal,
  module?: OnDemandModule,
): AsyncIterable<Uint8Array> {
  // The engine opens on the first pull, so output closed before one holds
  // no Wasm handle.
  const engine = await (module === undefined
    ? openStream(kind, config)
    : module.open(kind, config, signal))
  let closed = true
  let reading = false
  let told = 0
  try {
    for await (const chunk of serveRequests(engine, host, signal)) {
      told = await tellErrors(host.errors, told, io)
      yield chunk
    }
    closed = false
  } catch (err) {
    closed = reading = err instanceof PipeClosed
    throw err
  } finally {
    try {
      if (closed && engine.cancel()) {
        if (reading) engine.respond({ end: true }, [])
        await drain(serveRequests(engine, host, signal))
      }
      io.exitCode = engine.status()
    } finally {
      io.stderr = await host.errors.output(told)
      try {
        await host.close()
      } finally {
        engine.close()
      }
    }
  }
}

/**
 * Hand `io` what `errors` gained past `told` when a reader keeps errors among
 * the output; where the bytes still to go start. Mirrors Python's
 * `tell_errors`.
 */
export async function tellErrors(errors: ByteSpool, told: number, io: IOResult): Promise<number> {
  const size = errors.size
  if (io.stderrPieces === null || size === told) return told
  io.addStderr(await errors.read(told, size - told))
  return size
}
