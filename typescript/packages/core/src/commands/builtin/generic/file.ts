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

import { specOf } from '../../spec/builtins.ts'
import { FlagView } from '../../spec/flag_view.ts'
import type { FlagValue } from '../../spec/types.ts'
import { operandStat } from '../utils/operands.ts'
import { IOResult, materialize, type ByteSource } from '../../../io/types.ts'
import {
  DEVICE_NUMBERS_KEY,
  FileType,
  Follow,
  LineFacts,
  type FileStat,
  type PathSpec,
  type ReadStreamFn,
} from '../../../types.ts'
import type { CommandFnResult, Context } from '../../config.ts'
import { describeFile, formatFileResult } from '../file_sniff.ts'
import {
  FILE_HEADER_BYTES,
  FILE_TAIL_BYTES,
  MIME_BROKEN_SYMLINK,
  MIME_SYMLINK,
} from '../constants.ts'
import { readPrefix } from '../../../io/cooperative.ts'
import { LINK_TARGET_KEY } from '../../../types.ts'
import type { LinkView } from '../../../view/types.ts'
import { CycleError } from '../../../utils/path.ts'
import { hasAborted } from '../../../utils/abort.ts'
import { fsStrerror, isEacces, isFsError, walkRefusal } from '../../../errors/fs.ts'
import { AsyncLineIterator } from '../../../io/async_line_iterator.ts'
import { attachedStat, isStdin, resolveSource } from '../utils/stream.ts'
import { concat } from '../../../utils/bytes.ts'
import { formatRecords } from '../utils/output.ts'
import { linksOf, mountsOf, stdinLink } from '../utils/links.ts'
import { vfsStatPath } from '../utils/paths.ts'
import { getLogger } from '../../../utils/log.ts'

const logger = getLogger('mirage.commands.builtin.generic.file')

const ENC = new TextEncoder()

// What GNU `file` says, `-i` or not, of a non-empty file it may not open; an
// empty one is `empty`, since it is never opened.
const NO_READ_PERMISSION = 'regular file, no read permission'
const EMPTY = 'empty'
// The name GNU file gives standard input: the link it opens.
const STDIN_FILE = '/dev/stdin'

// How `file` describes a symlink operand, or null if it is not one.
//
// GNU names the target verbatim as it was stored, and calls the link
// broken when the target does not resolve to anything. A cycle counts
// as broken: nothing is reachable through it either.
async function linkDescription(path: PathSpec, links: LinkView): Promise<string | null> {
  const row = links.statAt(path.virtual)
  if (row === null) return null
  const target = typeof row.extra[LINK_TARGET_KEY] === 'string' ? row.extra[LINK_TARGET_KEY] : ''
  let resolved: string
  try {
    resolved = links.resolve(path.virtual)
  } catch (err) {
    if (!(err instanceof CycleError)) throw err
    return `broken symbolic link to ${target}`
  }
  if (!(await links.exists(resolved))) return `broken symbolic link to ${target}`
  return `symbolic link to ${target}`
}

/**
 * What `file` was asked to say and how to lay it out: `mime` is which part
 * of a MIME answer it gives, `''` for a description, `'both'` (-i, or both
 * of --mime-type and --mime-encoding), `'type'` or `'encoding'`; `pad` is
 * false under -N, `separator` is -F's, `print0` -0's NUL after each name,
 * `errorExit` -E's, `follow` whether -L, the last of -L and -h, follows a
 * link operand, and `special` whether -s reads a device as a file. Mirrors
 * Python's FileFlags.
 */
interface FileFlags {
  readonly brief: boolean
  readonly mime: '' | 'both' | 'type' | 'encoding'
  readonly pad: boolean
  readonly separator: string
  readonly print0: boolean
  readonly errorExit: boolean
  readonly follow: boolean
  readonly special: boolean
}

function parseFlags(bag: Record<string, FlagValue>): FileFlags {
  const fl = new FlagView(bag, specOf('file'))
  const kind = fl.asBool('mime_type')
  const charset = fl.asBool('mime_encoding')
  const mime =
    fl.asBool('mime') || (kind && charset) ? 'both' : kind ? 'type' : charset ? 'encoding' : ''
  return {
    brief: fl.asBool('brief'),
    mime,
    pad: !fl.asBool('no_pad'),
    separator: fl.asStr('separator') ?? ':',
    print0: fl.asBool('print0'),
    errorExit: fl.asBool('E'),
    follow: fl.typedOrder('dereference', 'no_dereference').at(-1) === 'dereference',
    special: fl.asBool('special_files'),
  }
}

// The part of a MIME answer (`type; charset=name`) `part` asks for: the type
// or the charset, or the whole of it.
function mimePart(desc: string, part: FileFlags['mime']): string {
  const at = desc.indexOf('; charset=')
  if (at === -1) return desc
  if (part === 'type') return desc.slice(0, at)
  if (part === 'encoding') return desc.slice(at + '; charset='.length)
  return desc
}

/**
 * Standard input's first bytes, as many as `file` sniffs, the rest left to a
 * later `-`. Mirrors Python's _stdin_header.
 */
async function stdinHeader(reader: AsyncLineIterator): Promise<Uint8Array> {
  const parts: Uint8Array[] = []
  let got = 0
  while (got < FILE_HEADER_BYTES) {
    const chunk = await reader.readChunk()
    if (chunk === null) break
    const keep = chunk.subarray(0, FILE_HEADER_BYTES - got)
    if (keep.byteLength < chunk.byteLength) reader.unread(chunk.subarray(keep.byteLength))
    parts.push(keep)
    got += keep.byteLength
  }
  return concat(parts)
}

/**
 * Each operand's line: its name, the separator, padding to the longest
 * operand as typed (`width`, which `-` is though it shows as `/dev/stdin`;
 * null for the longest name shown), then what it is; under -b what it is
 * alone, as for an empty name. Mirrors Python's file_lines.
 */
function fileLines(
  rows: readonly (readonly [string, string])[],
  flags: FileFlags,
  width: number | null = null,
): string[] {
  width ??= Math.max(0, ...rows.map(([name]) => Array.from(name).length))
  return rows.map(([name, desc]) => {
    if (flags.brief || name === '') return desc
    const pad = flags.pad ? ' '.repeat(Math.max(0, width - Array.from(name).length)) : ''
    return `${name}${flags.print0 ? '\0' : ''}${flags.separator}${pad} ${desc}`
  })
}

/**
 * How `file` describes a file it must not read, in libmagic's words: a
 * character device, or a FIFO, whose read would drain it (`fifo (named
 * pipe)`); null for any other file. Mirrors Python's _special_description.
 */
function specialDescription(s: FileStat, mime: boolean): string | null {
  if (s.type === FileType.FIFO) return mime ? 'inode/fifo; charset=binary' : 'fifo (named pipe)'
  if (s.type !== FileType.CHAR_DEVICE) return null
  if (mime) return 'inode/chardevice; charset=binary'
  const raw = s.extra[DEVICE_NUMBERS_KEY]
  const device = Array.isArray(raw) && raw.length === 2 ? raw : null
  return device !== null
    ? `character special (${String(device[0])}/${String(device[1])})`
    : 'character special'
}

/**
 * The first bytes of a file, the most `file` sniffs: one ranged read where the
 * mount has one, else the stream, closed once they are in. Mirrors Python's
 * _header.
 */
async function header(
  stream: (p: PathSpec) => AsyncIterable<Uint8Array>,
  readRange: ReadStreamFn<[PathSpec, number, number]> | null,
  p: PathSpec,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (readRange !== null) return materialize(readRange(p, 0, FILE_HEADER_BYTES))
  return readPrefix(stream(p), FILE_HEADER_BYTES, signal)
}

/**
 * The last bytes of a file longer than FILE_HEADER_BYTES, where a gzip member
 * keeps its length; null for a shorter file, or a mount with no ranged read.
 * Mirrors Python's _tail.
 */
async function tail(
  readRange: ReadStreamFn<[PathSpec, number, number]> | null,
  p: PathSpec,
  size: number | null,
): Promise<Uint8Array | null> {
  if (readRange === null || size === null || size <= FILE_HEADER_BYTES) return null
  try {
    return await materialize(readRange(p, size - FILE_TAIL_BYTES, FILE_TAIL_BYTES))
  } catch (err) {
    if (!isFsError(err)) throw err
    logger.debug?.(`file: may not read the end of ${p.virtual}: ${String(err)}`)
    return null
  }
}

export async function fileGeneric(
  paths: PathSpec[],
  ctx: Context,
  stat: (p: PathSpec) => Promise<FileStat>,
  stream: (p: PathSpec) => AsyncIterable<Uint8Array>,
  readRange: ReadStreamFn<[PathSpec, number, number]> | null = null,
): Promise<CommandFnResult> {
  if (paths.length === 0) {
    return [null, new IOResult({ exitCode: 1, stderr: ENC.encode('file: missing operand\n') })]
  }
  const flags = parseFlags(ctx.flags)
  const mime = flags.mime !== ''
  const io = new IOResult()
  // GNU always names the operand exactly as typed, never a resolved or
  // absolutised form, so every row is labelled with rawPath.
  const rows: [string, string][] = []
  const said = (
    p: PathSpec,
    result: Parameters<typeof formatFileResult>[1],
    asMime: boolean,
  ): void => {
    rows.push([p.rawPath, mimePart(formatFileResult(p.rawPath, result, true, asMime), flags.mime)])
  }
  // Without -L the operand arrives unfollowed, so a link is described
  // as a link rather than sniffed as its target.
  const links = linksOf(ctx) ?? null
  const statOperand = attachedStat(
    (p) => operandStat(p, stat, vfsStatPath(ctx.vfs), mountsOf(ctx), linksOf(ctx)),
    ctx.stdin ?? null,
  )
  const stdin = new AsyncLineIterator(resolveSource(ctx.stdin ?? null))
  for (const p of paths) {
    if (p.rawPath === '-') {
      // GNU reads standard input, whatever is attached, and names it by the
      // link it opens; one it cannot read fails the run.
      let head: Uint8Array
      try {
        head = await stdinHeader(stdin)
      } catch (err) {
        if (!isFsError(err)) throw err
        io.exitCode = 1
        const reason = fsStrerror(err) ?? String(err)
        rows.push([STDIN_FILE, `ERROR: cannot read \`${STDIN_FILE}' (${reason})`])
        continue
      }
      rows.push([STDIN_FILE, mimePart(describeFile(head, null, null, mime), flags.mime)])
      continue
    }
    const attached = isStdin(p, false)
    const standing = attached ? stdinLink(p, ctx.stdin ?? null) : null
    if (standing !== null && !flags.follow) {
      // /dev/stdin is Linux's link to the descriptor's own entry, and that
      // entry a link to what the descriptor has open.
      const target = String(standing.extra[LINK_TARGET_KEY])
      said(p, mime ? MIME_SYMLINK : `symbolic link to ${target}`, false)
      continue
    }
    if (links !== null) {
      const described = await linkDescription(p, links)
      if (described !== null) {
        const linkMime = described.startsWith('broken ') ? MIME_BROKEN_SYMLINK : MIME_SYMLINK
        said(p, mime ? linkMime : described, false)
        continue
      }
    }
    let s: FileStat
    try {
      if (p.walkError !== null) throw walkRefusal(p)
      s = await statOperand(p)
    } catch (err) {
      if (!isFsError(err)) throw err
      // GNU says what it cannot open as that file's line and goes on; -E
      // makes it an error that fails the run.
      const reason = fsStrerror(err) ?? String(err)
      if (flags.errorExit) {
        io.exitCode = 1
        rows.push([p.rawPath, `ERROR: cannot stat \`${p.rawPath}' (${reason})`])
      } else {
        rows.push([p.rawPath, `cannot open \`${p.rawPath}' (${reason})`])
      }
      continue
    }
    if (s.type === FileType.DIRECTORY) {
      said(p, FileType.DIRECTORY, mime)
      continue
    }
    if (s.type === FileType.SYMLINK) {
      // A link its store reports is never followed, so its target is as
      // unreachable as a broken link's.
      const target = typeof s.extra[LINK_TARGET_KEY] === 'string' ? s.extra[LINK_TARGET_KEY] : ''
      said(p, mime ? MIME_BROKEN_SYMLINK : `broken symbolic link to ${target}`, false)
      continue
    }
    if (flags.special && s.type === FileType.FIFO) {
      // file 5.46 reads no FIFO, and has no reason to name.
      io.exitCode = 1
      rows.push([p.rawPath, 'ERROR: (null)'])
      continue
    }
    const special = flags.special ? null : specialDescription(s, mime)
    if (special !== null) {
      said(p, special, false)
      continue
    }
    if (s.size === 0 && !flags.special) {
      said(p, EMPTY, mime)
      continue
    }
    let head: Uint8Array
    try {
      head = attached ? await stdinHeader(stdin) : await header(stream, readRange, p, ctx.signal)
    } catch (err) {
      if (hasAborted(ctx.signal)) throw err
      if (isEacces(err)) {
        said(p, NO_READ_PERMISSION, false)
        continue
      }
      logger.debug?.(`file: failed to read header for ${p.virtual}: ${String(err)}`)
      head = new Uint8Array(0)
    }
    if (head.byteLength === 0 && !flags.special) {
      said(p, EMPTY, mime)
      continue
    }
    const end = attached ? null : await tail(readRange, p, s.size)
    rows.push([p.rawPath, mimePart(describeFile(head, s.size, end, mime), flags.mime)])
  }
  const width = Math.max(0, ...paths.map((p) => Array.from(p.rawPath).length))
  const out: ByteSource = formatRecords(fileLines(rows, flags, width))
  return [out, io]
}

/**
 * A file line describes a link itself unless the last of `-L` and `-h` is
 * `-L` (file 5.46). Mirrors Python's `facts`.
 */
export function facts(fl: FlagView, _operands: readonly (string | PathSpec)[]): LineFacts {
  return new LineFacts({
    follows:
      fl.typedOrder('dereference', 'no_dereference').at(-1) === 'dereference'
        ? Follow.LAST
        : Follow.NONE,
  })
}
