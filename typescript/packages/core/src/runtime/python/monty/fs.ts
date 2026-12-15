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

import { classify } from '../../../errors/index.ts'
import { checkMemory } from '../../../io/memory.ts'
import { isAborting } from '../../../errors/fs.ts'
import { entryName } from '../../../utils/remnants.ts'
import { normDir } from '../../../utils/path.ts'
import { parseMode } from '../../handles/mode.ts'
import type { RuntimeFiles } from '../../files.ts'
import type { VFSEntry } from '../../types.ts'
import { type MontyFsBits, pathFromArg } from './loader.ts'
import { MAX_URANDOM_BYTES, NOT_A_LINK, SCAN_LINK_DEPTH, SCAN_MAX_ENTRIES } from './constants.ts'
import { asGuestError, guestError } from './errors.ts'
import { childPaths } from './list.ts'
import { isDirRow, isRegularRow, statResult } from './stat.ts'
import { boundSystemClock, type Clock } from '../../../utils/clock.ts'
import { zoneFromEnv } from '../../../utils/timezone.ts'
import { getLogger } from '../../../utils/log.ts'

const logger = getLogger('mirage.runtime.python.monty.fs')

function payloadBytes(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) return data
  return new TextEncoder().encode(typeof data === 'string' ? data : '')
}

/** Match Python MontyFs's per-call entropy cap before allocating host memory. */
function urandom(value: unknown): Uint8Array {
  const size = Number(value)
  if (size > MAX_URANDOM_BYTES) {
    throw Object.assign(
      new Error(`os.urandom() size exceeds max_urandom_bytes (${String(MAX_URANDOM_BYTES)})`),
      { name: 'MemoryError' },
    )
  }
  if (!Number.isSafeInteger(size) || size < 0) throw new TypeError('invalid os.urandom size')
  const bytes = new Uint8Array(size)
  // Web Crypto accepts at most 64 KiB per call, including in Node.
  for (let offset = 0; offset < size; offset += 65_536) {
    globalThis.crypto.getRandomValues(bytes.subarray(offset, Math.min(offset + 65_536, size)))
  }
  return bytes
}

// The calls that read or change content: only a path in the runtime's
// view may reach the adapter with one. Structural questions ask of any
// path; a mkdir checks the view itself, after its existence probe.
const CONTENT = new Set([
  'open',
  'Path.read_text',
  'Path.read_bytes',
  'Path.write_text',
  'Path.write_bytes',
  'Path.append_text',
  'Path.append_bytes',
  'Path.write_bytes_at',
  'Path.rmdir',
  'Path.unlink',
  'Path.rename',
])

/**
 * Monty's OS callbacks: every path a guest names is the workspace's.
 *
 * This is monty's tier of the interception taxonomy: the engine calls
 * one host callback per operation and takes back a value (or a promise
 * of one) or NOT_HANDLED, which the sandbox raises as the call's
 * default refusal. Every path goes to the file adapter, and nothing is
 * kept aside: structure is open (a listing, whether a name is a
 * directory or a link) and content goes only through the runtime's
 * view (`RuntimeFiles.serves`: the announced mounts and what a link
 * reaches), so a guest lists what a shell lists and reads and writes
 * nothing the view withholds. The python twin answers the same way.
 * Declining is reserved for an operation these callbacks do not implement.
 *
 * Monty hands the callbacks whole-file calls: an open, then reads of the
 * whole file and appends of each new write. So an open applies its
 * mode's effect on the mount (`RuntimeFiles.open`, closed again at once)
 * and nothing else, and each write after it ships only its own bytes.
 *
 * Args:
 *   bits: the loaded engine's callback pieces (NOT_HANDLED sentinel
 *     and the MontyFileHandle an `open` answer must be).
 *   env: the run's environment, readable both ways python's monty
 *     spells it (`os.getenv` and `os.environ`).
 *   files: the execution's file adapter, or null outside a workspace,
 *     where every path is out of view.
 */
export class MontyFs {
  private readonly bits: MontyFsBits
  private readonly notHandled: symbol
  private readonly fileHandle: MontyFsBits['MontyFileHandle']
  private readonly env: Record<string, string>
  private readonly files: RuntimeFiles | null
  /**
   * The workspace's system clock the run starts on, null for the host's:
   * the engine calls back from native code, which the line's binding does
   * not reach.
   */
  readonly clock: Clock | null = boundSystemClock()

  constructor(bits: MontyFsBits, env: Record<string, string>, files: RuntimeFiles | null) {
    this.bits = bits
    this.notHandled = bits.NOT_HANDLED
    this.fileHandle = bits.MontyFileHandle
    this.env = env
    this.files = files
  }

  private wall(): number {
    return this.clock === null ? Date.now() / 1000 : this.clock.now()
  }

  /** The session's wall clock, its `TZ` or UTC, as seconds a naive moment reads as UTC. */
  private sessionWall(): number {
    const wall = this.wall()
    return wall + zoneFromEnv(this.env).parts(new Date(wall * 1000)).offsetSec
  }

  /**
   * Now as monty's DateTime marker, which the engine turns into a real
   * guest `datetime`: with no TimeZone marker a naive now on the session's
   * wall clock, with one an aware now in its offset. Mirrors Python's
   * `MontyFs.datetime_now`.
   */
  private datetimeNow(arg: unknown): Record<string, unknown> {
    const tz = arg as { __monty_type__?: unknown; offsetSeconds?: unknown; name?: unknown } | null
    const offset =
      typeof arg === 'object' &&
      tz !== null &&
      tz.__monty_type__ === 'TimeZone' &&
      typeof tz.offsetSeconds === 'number'
        ? tz.offsetSeconds
        : null
    const seconds = offset === null ? this.sessionWall() : this.wall() + offset
    const shifted = new Date(seconds * 1000)
    const fields = {
      __monty_type__: 'DateTime',
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth() + 1,
      day: shifted.getUTCDate(),
      hour: shifted.getUTCHours(),
      minute: shifted.getUTCMinutes(),
      second: shifted.getUTCSeconds(),
      microsecond: shifted.getUTCMilliseconds() * 1000,
    }
    if (offset === null) return fields
    return {
      ...fields,
      offsetSeconds: offset,
      ...(typeof tz?.name === 'string' ? { timezoneName: tz.name } : {}),
    }
  }

  /** Today as monty's Date marker, on the session's wall clock. Mirrors Python's `MontyFs.date_today`. */
  private dateToday(): Record<string, unknown> {
    const today = new Date(this.sessionWall() * 1000)
    return {
      __monty_type__: 'Date',
      year: today.getUTCFullYear(),
      month: today.getUTCMonth() + 1,
      day: today.getUTCDate(),
    }
  }

  readonly handle = (
    name: string,
    args: unknown[],
    kwargs: Record<string, unknown> = {},
  ): unknown => {
    if (name === 'os.getenv') {
      // hasOwn, not `in`: the guest picks the key, so a name like
      // `toString` must miss instead of leaking a host function.
      const key = String(args[0])
      if (Object.hasOwn(this.env, key)) return this.env[key]
      return args.length > 1 ? args[1] : null
    }
    if (name === 'os.environ') {
      // The engine asks for the whole mapping as one call; a plain
      // object arrives in the guest as a dict, so `.get`, `[...]`,
      // `in`, iteration and len all work, and a missing key raises
      // KeyError. A copy, like python's environ: a guest that mutates
      // it cannot reach the session's own env.
      return { ...this.env }
    }
    // The clock callbacks: python's engine defaults these to the host
    // clock, so declining them (a guest RuntimeError) was a divergence
    // for any program that stamps its output.
    if (name === 'datetime.now') return this.datetimeNow(args[0])
    if (name === 'date.today') return this.dateToday()
    // Every `time` module clock asks here, naming itself: the wall clocks
    // read the system clock; monotonic and perf_counter keep the host's.
    if (name === 'time.time') {
      const caller = typeof args[0] === 'string' ? args[0] : 'time.time'
      return caller.startsWith('time.monotonic') || caller.startsWith('time.perf_counter')
        ? performance.now() / 1000
        : this.wall()
    }
    if (name === 'os.urandom') return urandom(args[0])
    // Everything below serves a path; the callbacks above need none.
    const path = pathFromArg(args[0])
    if (path === null) return this.notHandled
    // Lexical questions need no mount: resolve() is absolute() and '/'
    // is the working directory, which is also what python's engine
    // answers (a str, on both hosts).
    if (name === 'Path.resolve' || name === 'Path.absolute') {
      return path.startsWith('/') ? path : '/' + path
    }
    const files = this.files
    if (files === null) return this.unbound(name, path)
    const out =
      CONTENT.has(name) && !files.serves(path)
        ? Promise.reject(guestError('ENOENT', path))
        : this.op(name, path, args, kwargs, files)
    if (!(out instanceof Promise)) return out
    // A mount words its refusals its own way; the guest catches the
    // builtin CPython raises and may print its message.
    const target = name === 'Path.rename' ? (pathFromArg(args[1]) ?? undefined) : undefined
    return out.catch((caught: unknown) => {
      throw asGuestError(caught, path, target)
    })
  }

  /**
   * Outside a workspace there is no filesystem: the predicates answer false,
   * and the other calls this adapter serves refuse.
   */
  private unbound(name: string, path: string): unknown {
    if (/^Path\.(exists|is_file|is_dir|is_symlink)$/.test(name)) return false
    if (CONTENT.has(name) || /^Path\.(mkdir|iterdir|scan|stat)$/.test(name)) {
      throw guestError('ENOENT', path)
    }
    return this.notHandled
  }

  private op(
    name: string,
    path: string,
    args: unknown[],
    kwargs: Record<string, unknown>,
    files: RuntimeFiles,
  ): unknown {
    switch (name) {
      case 'open':
        return this.open(path, typeof args[1] === 'string' ? args[1] : 'r', files)
      case 'Path.read_bytes':
        return this.readWhole(path, files)
      case 'Path.read_text':
        return this.readWhole(path, files).then((b) => {
          try {
            return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(b)
          } catch (cause) {
            throw Object.assign(new Error('invalid UTF-8', { cause }), {
              name: 'UnicodeDecodeError',
              guestCondition: 'unicode',
            })
          }
        })
      case 'Path.write_bytes':
      case 'Path.write_text':
        return this.write(path, args[1], files)
      case 'Path.append_bytes':
      case 'Path.append_text':
        return this.append(path, args[1], files)
      case 'Path.write_bytes_at':
        return this.writeAt(path, Number(args[1]), args[2], files)
      case 'Path.mkdir':
        return this.mkdir(path, kwargs, files)
      case 'Path.rmdir':
        return files.rmdir(path).then(() => null)
      case 'Path.unlink':
        return files.unlink(path).then(() => null)
      case 'Path.rename': {
        const dst = pathFromArg(args[1])
        if (dst === null) return this.notHandled
        return files.rename(path, dst).then(() => null)
      }
      case 'Path.iterdir':
        return files.readdir(normDir(path), false).then((entries) =>
          childPaths(
            path,
            entries.map((e) => e.path),
          ),
        )
      case 'Path.scan':
        return this.scan(path, kwargs, files)
      // The predicates read the row the view shows: the mount's own,
      // or a directory the workspace lists.
      case 'Path.is_dir':
        return files.viewStat(path).then((st) => st !== null && isDirRow(st))
      case 'Path.is_symlink':
        return this.isLink(path, files)
      case 'Path.is_file':
        return files.viewStat(path).then((st) => st !== null && isRegularRow(st))
      case 'Path.exists':
        return files.viewStat(path).then((st) => st !== null)
      case 'Path.stat':
        return files.viewStat(path).then((st) => {
          if (st === null) throw guestError('ENOENT', path)
          return statResult(this.bits, st)
        })
      default:
        return this.notHandled
    }
  }

  /**
   * The subtree under `path` in one call, for walk, scandir and glob.
   *
   * One listing per directory, each entry kinded by the stat that
   * listing already made, so a walk costs what `find` costs instead of
   * the three probes per entry monty's default asks. The glob's pattern
   * is only a hint, since monty filters the tree itself. A directory
   * below `path` that will not list reads as empty, as it does on
   * monty's own mounts; a tree past SCAN_MAX_ENTRIES raises
   * RuntimeError, because a walk would swallow an OSError.
   *
   * Args:
   *   path: the directory to scan, or a file to describe.
   *   kwargs: `max_depth` (the deepest level to return, none for the
   *     whole tree) and `follow_symlinks` (descend into linked
   *     directories).
   *   files: the execution's file adapter.
   */
  private async scan(
    path: string,
    kwargs: Record<string, unknown>,
    files: RuntimeFiles,
  ): Promise<[string, boolean, boolean, boolean][]> {
    const root = await files.viewStat(path)
    if (root === null) throw guestError('ENOENT', path)
    const tree: [string, boolean, boolean, boolean][] = [
      ['', isDirRow(root), isRegularRow(root), await this.isLink(path, files)],
    ]
    const follow = kwargs.follow_symlinks === true
    const maxDepth =
      typeof kwargs.max_depth === 'number' ? kwargs.max_depth : follow ? SCAN_LINK_DEPTH : null
    const pending: [string, string, number][] = isDirRow(root) ? [[path, '', 0]] : []
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      const [directory, relative, depth] = next
      if (maxDepth !== null && depth >= maxDepth) continue
      let rows: VFSEntry[]
      try {
        rows = await files.readdir(normDir(directory))
      } catch (err) {
        if (depth === 0 || isAborting(err)) throw err
        logger.debug?.(`monty scan: ${directory} did not list: ${String(err)}`)
        continue
      }
      for (const row of rows) {
        const name = entryName(row.path)
        const child = directory === '/' ? '/' + name : directory + '/' + name
        const entry = relative === '' ? name : relative + '/' + name
        const [isDir, isFile] = await this.kind(child, row, files)
        const isLink = row.isLink === true
        tree.push([entry, isDir, isFile, isLink])
        if (tree.length > SCAN_MAX_ENTRIES) {
          throw Object.assign(
            new Error(`directory scan exceeded ${String(SCAN_MAX_ENTRIES)} entries`),
            {
              name: 'RuntimeError',
              guestCondition: 'scan',
            },
          )
        }
        if (isDir && (follow || !isLink)) pending.push([child, entry, depth + 1])
      }
    }
    return tree
  }

  /**
   * Whether a listed entry is a directory and whether a regular file.
   * The listing's own stat answers for a path in the view, except for a
   * link, whose row is the link's and not what it reaches, and a row the
   * listing could not stat. Those, and every path outside the view, ask
   * the view as `Path.is_dir` would, so a file the view withholds (the
   * history beside the mounts) is not offered as one. A stat that fails
   * leaves the entry neither, CPython's rule inside `os.walk`.
   */
  private async kind(
    path: string,
    row: VFSEntry,
    files: RuntimeFiles,
  ): Promise<[boolean, boolean]> {
    if (row.isLink !== true && files.serves(path)) {
      if (row.mode !== undefined) {
        const st = { size: row.size, isDir: row.isDir, mode: row.mode }
        return [isDirRow(st), isRegularRow(st)]
      }
      if (row.isDir) return [true, false]
    }
    try {
      const reached = await files.viewStat(path)
      return reached === null ? [false, false] : [isDirRow(reached), isRegularRow(reached)]
    } catch (err) {
      if (isAborting(err)) throw err
      logger.debug?.(`monty scan: ${path} did not stat: ${String(err)}`)
      return [false, false]
    }
  }

  /**
   * Whether the name plane holds a symlink at `path`, asked through
   * readlink. A refusal the backend did not mean as "no link here"
   * comes out as itself (NOT_A_LINK), which is what CPython's own
   * `Path.is_symlink` does.
   */
  private isLink(path: string, files: RuntimeFiles): Promise<boolean> {
    return files.readlink(path).then(
      () => true,
      (caught: unknown) => {
        const condition = classify(caught)
        if (condition === null || !NOT_A_LINK.has(condition)) throw caught
        return false
      },
    )
  }

  /**
   * A file's bytes for a guest, which Monty reads whole, read(1) included: one
   * past the workspace's memory room is refused before it is fetched, as the
   * guest's MemoryError. Mirrors Python's `path_read_bytes`.
   */
  private async readWhole(path: string, files: RuntimeFiles): Promise<Uint8Array> {
    const row = await files.viewStat(path).catch((err: unknown) => {
      logger.debug?.(`monty read: ${path} did not stat: ${String(err)}`)
      return null
    })
    checkMemory(row?.size ?? 0)
    const data = await files.read(path)
    checkMemory(data.byteLength)
    return data
  }

  private async open(path: string, mode: string, files: RuntimeFiles): Promise<unknown> {
    // Handle first, as monty's own engine does: a malformed mode must
    // raise before any side effect lands on the mount.
    const handle = new this.fileHandle(path, mode)
    const parsed = parseMode(mode)
    const fd = await files.open(path, parsed)
    let size = 0
    try {
      if (parsed.append) size = (await files.fstat(fd)).size
    } finally {
      await files.close(fd)
    }
    return parsed.append ? new this.fileHandle(path, mode, { position: size }) : handle
  }

  /**
   * Replace a file; the return is python's: characters for text, counted as
   * its `len` counts them (code points, not UTF-16 units), bytes for bytes.
   */
  private async write(path: string, data: unknown, files: RuntimeFiles): Promise<number> {
    const bytes = payloadBytes(data)
    await files.write(path, bytes)
    return typeof data === 'string' ? Array.from(data).length : bytes.length
  }

  /**
   * Send only the appended bytes; monty hands an append nothing else.
   * Re-sending everything written so far turns a write loop quadratic,
   * so a mount with its own append op carries just these bytes, and the
   * adapter falls back to a whole-file write only for the mount without
   * one. The return is python's, as `write`'s.
   */
  private async append(path: string, data: unknown, files: RuntimeFiles): Promise<number> {
    const tail = payloadBytes(data)
    await files.append(path, tail)
    return typeof data === 'string' ? Array.from(data).length : tail.length
  }

  /**
   * Write only these bytes, where monty says they go: it hands a binary
   * write its position and nothing else, and resending the file for each
   * turns a write loop quadratic. So does a positioned write on a mount
   * with no op for one, which reads and rewrites the file: bytes that
   * start at the end go as an append, which more mounts carry as these
   * bytes alone. Bytes that start past the end are refused, as the
   * engine asks, or one byte at a huge offset would grow the file by the
   * whole offset; an empty write lands nowhere, so it is never refused
   * for where it starts. Mirrors Python's `path_write_bytes_at`.
   */
  private async writeAt(
    path: string,
    offset: number,
    data: unknown,
    files: RuntimeFiles,
  ): Promise<number> {
    const bytes = payloadBytes(data)
    const fd = await files.open(path, { ...parseMode('wb'), truncate: false, create: false })
    let size: number
    try {
      size = (await files.fstat(fd)).size
      if (bytes.length > 0 && offset < size) await files.pwrite(fd, offset, bytes)
    } finally {
      await files.close(fd)
    }
    if (bytes.length > 0 && offset === size) await files.append(path, bytes)
    if (bytes.length > 0 && offset > size) {
      throw Object.assign(new Error('write offset is past the end of the file'), {
        name: 'ValueError',
        guestCondition: 'value',
      })
    }
    return bytes.length
  }

  /**
   * Create a directory, keeping pathlib's flags: `parents` rides through
   * to the backend op, which takes it; `exist_ok` is answered here,
   * since the op has no such argument and backends differ on whether
   * creating an existing directory raises at all. `exist_ok` forgives
   * an existing directory only — a file at the target still raises,
   * pathlib's own rule.
   */
  private async mkdir(
    path: string,
    kwargs: Record<string, unknown>,
    files: RuntimeFiles,
  ): Promise<null> {
    const row = await files.viewStat(path)
    if (row !== null && !isDirRow(row)) throw guestError('EEXIST', path)
    if (row !== null) {
      if (kwargs.exist_ok === true) return null
      throw guestError('EEXIST', path)
    }
    if (!files.serves(path)) throw guestError('ENOENT', path)
    await files.mkdir(path, kwargs.parents === true)
    return null
  }
}
