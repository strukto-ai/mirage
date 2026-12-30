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
  dispatchStat,
  dotRefusal,
  resolvePathStat,
} from '../../../../commands/builtin/utils/paths.ts'
import { attachedStat, stdinFstat } from '../../../../commands/builtin/utils/stream.ts'
import { stdinLink } from '../../../../commands/builtin/utils/links.ts'
import { effectivePathMode, sessionAccess } from '../../../../context/session_context.ts'
import {
  isEbadf,
  isEfbig,
  isEnoent,
  isFsError,
  isMissError,
  isWalkError,
} from '../../../../errors/fs.ts'
import { readPrefix } from '../../../../io/cooperative.ts'
import type { ByteSource } from '../../../../io/types.ts'
import { PolicyDenied } from '../../../../policy/errors.ts'
import { SET_OPTION_DEFAULTS, SET_OPTION_NAMES, STDIN_PATHS } from '../../../../shell/constants.ts'
import { ArithError } from '../../../../shell/errors.ts'
import { FileType, MountMode, PathSpec, wordText, type FileStat } from '../../../../types.ts'
import { isoTimestamp } from '../../../../utils/dates.ts'
import { dottedSpelling, resolvePath } from '../../../../utils/path.ts'
import { rstripSlash } from '../../../../utils/slash.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import { getLogger } from '../../../../utils/log.ts'
import { elementIsSet, namerefTarget } from '../../../session/state.ts'
import { followPaths } from '../links/links.ts'
import { scopePath } from '../scope.ts'
import { TARGET_RE } from '../constants.ts'
import { absPath } from '../shared.ts'
import {
  FILE_PAIR_BINARY,
  FILE_UNARY,
  INT_COMPARATORS,
  INTEGER_DIGITS,
  INTEGER_MAX,
  INTEGER_MIN,
  INTEGER_RE,
} from './constants.ts'
import { CondError } from './errors.ts'
import { type CondContext } from './types.ts'
import { CycleError } from '../../../../utils/errors.ts'

const logger = getLogger('mirage.workspace.executor.builtins.condition.operators')

/**
 * Resolve a file operand to an addressable scope, its links followed. A
 * builtin's operand never passes the router's pathname walk, so it is walked
 * here, typed or classified alike (a classified one by the spelling its dots
 * need): `-ef` compares where two names lead.
 */
function operandScope(ctx: CondContext, val: string | PathSpec): PathSpec {
  // The walk already refused it (the empty name, a link loop): it names
  // nothing, which the dispatcher answers.
  if (val instanceof PathSpec && val.walkError != null) return val
  const spelled =
    val instanceof PathSpec
      ? (val.dotted ?? val.virtual)
      : (dottedSpelling(val, ctx.session.cwd) ?? resolvePath(val, ctx.session.cwd))
  return PathSpec.fromStrPath(ctx.links !== undefined ? ctx.links.resolve(spelled) : spelled)
}

/** What `pathKind` names a file by. */
type PathKind = 'dir' | 'file' | 'char' | 'fifo' | 'block' | 'socket'

// The kind `pathKind` names each non-regular type by. Mirrors Python's _KINDS.
const KINDS: ReadonlyMap<FileType, PathKind> = new Map<FileType, PathKind>([
  [FileType.DIRECTORY, 'dir'],
  [FileType.CHAR_DEVICE, 'char'],
  [FileType.FIFO, 'fifo'],
  [FileType.BLOCK_DEVICE, 'block'],
  [FileType.SOCKET, 'socket'],
])

/**
 * Whether every `.` and `..` in an operand resolves; a path where one does not
 * names nothing, which every file test reads as false. Mirrors Python's
 * _dots_resolve.
 */
async function dotsResolve(ctx: CondContext, path: PathSpec): Promise<boolean> {
  const refusal = await dotRefusal(
    attachedStat(dispatchStat(ctx.dispatch), ctx.stdin ?? null),
    path,
    (v) => ctx.namespace.sessionLinks(ctx.session).follow(v),
  )
  return refusal === null
}

/**
 * Whether the store under `where` reports a link there itself (a host link on
 * a disk mount), as an lstat answers. Mirrors Python's `_store_link`.
 */
async function storeLink(ctx: CondContext, where: string): Promise<boolean> {
  try {
    const [row] = await ctx.dispatch('stat', PathSpec.fromStrPath(where), [], { nofollow: true })
    return (row as FileStat | null)?.type === FileType.SYMLINK
  } catch (err) {
    if (!isMissError(err) && !isWalkError(err)) throw err
    logger.debug?.(`file test: no link at ${where}: ${String(err)}`)
    return false
  }
}

/**
 * Resolve an operand to 'dir' / 'file' / 'char' / 'fifo' / 'block' /
 * 'socket' / null plus its stat. Symlinks are followed first, then resolvePathStat answers what is
 * there. That probe is shared with find and tree's start point, so `test -d`
 * and a traversal cannot disagree about whether a path exists. A FIFO is no
 * regular file and stores nothing, so `-f` and `-s` are false for one (GNU:
 * `[ -s <(printf x) ]`).
 */
async function pathKind(
  ctx: CondContext,
  val: string | PathSpec,
): Promise<[PathKind | null, FileStat | null]> {
  const walk = PathSpec.fromStrPath(val, undefined, ctx.session.cwd)
  let stat: FileStat | null
  try {
    if (!(await dotsResolve(ctx, walk))) return [null, null]
    if (STDIN_PATHS.has(walk.virtual)) {
      // bash fstats the descriptor rather than open its link, so the test
      // answers what standard input is attached to, and false for none at all
      // (`<&-`).
      let attached: FileStat
      try {
        attached = await stdinFstat(ctx.stdin ?? null)
      } catch (err) {
        if (isEbadf(err)) return [null, null]
        throw err
      }
      return [kindOf(attached), attached]
    }
    let scope: PathSpec
    try {
      scope = operandScope(ctx, val)
    } catch (err) {
      // A link loop names nothing: stat fails with ELOOP and bash reads
      // that as absent (`[ loop -ef loop ]` and `[ -e loop ]` are false),
      // so a file test answers false rather than erroring.
      if (err instanceof CycleError) return [null, null]
      throw err
    }
    stat = await resolvePathStat(ctx.dispatch, scope)
  } catch (err) {
    if (err instanceof PolicyDenied) throw err
    if (!isFsError(err)) throw err
    // bash reads a file test whose stat, or a stat on the way to it, fails
    // as false.
    logger.debug?.(`file test: no stat for ${walk.virtual}: ${String(err)}`)
    return [null, null]
  }
  if (stat === null) return [null, null]
  return [kindOf(stat), stat]
}

/** The kind `pathKind` names a stat by. Mirrors Python's _kind_of. */
function kindOf(stat: FileStat): PathKind {
  return KINDS.get(stat.type) ?? 'file'
}

/** Evaluate a unary operator. A string operator reads the word as typed
 * (`wordText`); only a file operator reads the path it names. */
export async function applyUnary(
  ctx: CondContext,
  op: string,
  val: string | PathSpec,
): Promise<boolean> {
  const text = wordText(val)
  if (op === '-n') return text !== ''
  if (op === '-z') return text === ''
  if (op === '-v') {
    const target = TARGET_RE.exec(text)
    const subscript = target?.[2]
    let ref = text
    let expanded = false
    if (subscript !== undefined && ctx.subscripts !== undefined) {
      ref = `${target?.[1] ?? ''}[${await ctx.subscripts(subscript)}]`
      expanded = true
    }
    try {
      return await elementIsSet(ctx.session, ref, expanded)
    } catch (err) {
      // bash aborts the line on `[[ -v a[1/0] ]]` with `1/0: division by
      // 0`, a test's grammar error being the only other thing that ends it.
      if (err instanceof ArithError) throw err.signal('', true)
      throw err
    }
  }
  if (op === '-R') return namerefTarget(ctx.session, text) !== null
  if (op === '-o') {
    return (
      SET_OPTION_NAMES.has(text) &&
      (ctx.session.shellOptions[text] ?? SET_OPTION_DEFAULTS.get(text) ?? false)
    )
  }
  // No descriptor of a mirage line is a terminal.
  if (op === '-t') return false
  if (op === '-L' || op === '-h') {
    if (!(val instanceof PathSpec) && text === '') return false
    // A builtin's operand never passes the router's pathname walk, so it is
    // walked here as the router walks one whose last name lstat(2) keeps: a
    // link above it resolves, and so does the last name of one typed with a
    // trailing slash.
    const spec =
      val instanceof PathSpec ? val : PathSpec.fromStrPath(val, undefined, ctx.session.cwd)
    // A final `.` or `..` is a directory, never a link.
    const last = text.replace(/\/+$/, '').split('/').pop() ?? ''
    if (last === '.' || last === '..' || !(await dotsResolve(ctx, spec))) return false
    const links = ctx.namespace.sessionLinks(ctx.session)
    const walked = followPaths(links, [spec], false)[0] ?? spec
    if (walked instanceof PathSpec && walked.walkError !== null) return false
    if (
      walked instanceof PathSpec &&
      STDIN_PATHS.has(walked.virtual) &&
      !walked.rawPath.endsWith('/')
    ) {
      // Standard input's names are Linux's links to its descriptor, and the
      // descriptor's own entry is gone with none open.
      try {
        return stdinLink(walked, ctx.stdin ?? null) !== null
      } catch (err) {
        if (isEnoent(err)) return false
        throw err
      }
    }
    const where = absPath(walked, ctx.session.cwd)
    if (ctx.links !== undefined && ctx.links.statAt(where) !== null) return true
    return !text.endsWith('/') && (await storeLink(ctx, where))
  }
  if (FILE_UNARY.has(op)) {
    if (!(val instanceof PathSpec) && text === '') return false
    const [kind, stat] = await pathKind(ctx, val)
    if (op === '-e' || op === '-a') return kind !== null
    if (op === '-f') return kind === 'file'
    if (op === '-d') return kind === 'dir'
    if (op === '-c') return kind === 'char'
    if (op === '-p') return kind === 'fifo'
    if (op === '-b') return kind === 'block'
    if (op === '-S') return kind === 'socket'
    // Mirage has one user, who owns every entry it reaches, as every entry it
    // reaches is readable (`-r`).
    if (op === '-O' || op === '-G') return kind !== null
    if (op === '-u' || op === '-g' || op === '-k') {
      const bit = op === '-u' ? 0o4000 : op === '-g' ? 0o2000 : 0o1000
      return stat !== null && stat.mode !== null && (stat.mode & bit) !== 0
    }
    if (op === '-N') {
      // Modified since last read: a write later than the last access, which
      // only a store that keeps both times can say.
      if (stat === null) return false
      const written = isoTimestamp(stat.modified)
      const read = isoTimestamp(stat.atime)
      return written !== null && read !== null && written > read
    }
    if (op === '-s') {
      if (kind === 'dir') return true
      if (kind !== 'file' || stat === null) return false
      if (stat.size !== null) return stat.size > 0
      // API backends (dropbox, gdrive, box) stat freshly written empty
      // files as size-unknown; only a read can answer, and its first
      // byte does.
      try {
        const [data] = await ctx.dispatch('read', operandScope(ctx, val), [], { stream: true })
        return (await readPrefix((data as ByteSource | null) ?? new Uint8Array(), 1)).length > 0
      } catch (err) {
        // a file its mount refuses to render whole (an airtable table past
        // maxReadRecords) is certainly not empty
        if (isEfbig(err)) return true
        throw err
      }
    }
    if (op === '-r') {
      // Mirage has no per-user access model: whatever exists in a
      // mount is readable through it.
      return kind !== null
    }
    if (op === '-w') return kind !== null && writable(ctx, val)
    if (op === '-x') {
      if (kind === 'dir') return true
      if ((kind !== 'file' && kind !== 'fifo') || stat === null) return false
      return stat.mode !== null && (stat.mode & 0o111) !== 0
    }
  }
  throw new CondError(`${ctx.name}: ${op}: unary operator expected`)
}

/**
 * Whether a write at an operand would be admitted by mode: the mode in
 * force there for the session (`effectivePathMode`), which is what the
 * write itself meets, so `test -w` never says yes to a write that then
 * answers EROFS, as access(2) answers on a read-only file system. A path
 * no mount owns takes no write. Mirrors Python's `writable`.
 */
function writable(ctx: CondContext, val: string | PathSpec): boolean {
  const virtual = operandScope(ctx, val).virtual
  const mount = ctx.namespace.tryMountFor(virtual)
  if (mount === null) return false
  const access = sessionAccess(ctx.session)
  return effectivePathMode(virtual, mount.prefix, mount.mode, access) !== MountMode.READ
}

function toInt(ctx: CondContext, text: string): bigint {
  const read = INTEGER_RE.exec(text)
  const sign = read?.[1] ?? ''
  // With the leading zeros off, a run too long for 64 bits is refused
  // without converting it, however long the operand is.
  const digits = (read?.[2] ?? '').replace(/^0+/, '')
  if (read !== null && digits.length <= INTEGER_DIGITS) {
    const value = BigInt(`${sign}${digits === '' ? '0' : digits}`)
    if (value >= INTEGER_MIN && value <= INTEGER_MAX) return value
  }
  throw new CondError(`${ctx.name}: ${text}: integer expression expected`)
}

/** Evaluate a test/[ binary operator. Strings and integers compare the
 * words as typed, so two spellings of one file differ (`[ ./a = a ]` is
 * false, as in bash) and a glob's match compares by the name it expanded
 * to; only `-nt`, `-ot` and `-ef` read the paths. */
export async function applyBinary(
  ctx: CondContext,
  left: string | PathSpec,
  op: string,
  right: string | PathSpec,
): Promise<boolean> {
  const lt = wordText(left)
  const rt = wordText(right)
  if (op === '=' || op === '==') return lt === rt
  if (op === '!=') return lt !== rt
  if (op === '<') return compareCodePoints(lt, rt) < 0
  if (op === '>') return compareCodePoints(lt, rt) > 0
  const compare = INT_COMPARATORS.get(op)
  if (compare !== undefined) {
    return compare(toInt(ctx, lt), toInt(ctx, rt))
  }
  if (FILE_PAIR_BINARY.has(op)) return applyFilePair(ctx, op, left, right)
  throw new CondError(`${ctx.name}: ${op}: binary operator expected`)
}

/** Stat one file-pair operand, null when it names nothing. An empty word
 * names nothing, as it does for the unary file tests. */
async function pairStat(ctx: CondContext, val: string | PathSpec): Promise<FileStat | null> {
  if (!(val instanceof PathSpec) && scopePath(val) === '') return null
  const [, stat] = await pathKind(ctx, val)
  return stat
}

/**
 * Evaluate `-nt`, `-ot` and `-ef`, with bash's absence rules.
 *
 * `-nt` is true when the left file exists and either the right does not
 * or the left's mtime is strictly later; `-ot` is the mirror. Equal
 * mtimes, or one the backend does not report, make both false. `-ef` is
 * true when both exist and resolve, symlinks followed, to the same
 * virtual path: mirage has no device and inode pair, and a path names
 * exactly one entry across the mount table, so the resolved spelling is
 * the identity. Pinned against GNU bash 5.2.
 */
export async function applyFilePair(
  ctx: CondContext,
  op: string,
  left: string | PathSpec,
  right: string | PathSpec,
): Promise<boolean> {
  let lstat = await pairStat(ctx, left)
  let rstat = await pairStat(ctx, right)
  if (op === '-ef') {
    if (lstat === null || rstat === null) return false
    return (
      rstripSlash(operandScope(ctx, left).virtual) === rstripSlash(operandScope(ctx, right).virtual)
    )
  }
  if (op === '-ot') [lstat, rstat] = [rstat, lstat]
  if (lstat === null) return false
  if (rstat === null) return true
  const lt = isoTimestamp(lstat.modified)
  const rt = isoTimestamp(rstat.modified)
  return lt !== null && rt !== null && lt > rt
}
