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

import { ByteSpool } from '../../../io/spool.ts'
import { asyncChain, closeQuietly, primeStream } from '../../../io/stream.ts'

import { respelled } from '../../../utils/key_prefix.ts'
import { AsyncLineIterator } from '../../../io/async_line_iterator.ts'
import { IOResult, type ByteSource } from '../../../io/types.ts'
import {
  FileType,
  LINK_TARGET_KEY,
  LineFacts,
  PathSpec,
  type CopyDeref,
  type CopyStrategy,
  type FileStat,
  type NativeCopy,
  type NativeMove,
  type PrimitiveCopy,
  type PrimitiveMove,
  type ReaddirFn,
  type ReadStreamFn,
  type StatFn,
} from '../../../types.ts'
import { UsageError } from '../../errors.ts'
import type { Context } from '../../config.ts'
import { encodeText } from '../../../shell/bytes.ts'
import { beforeFullWalk } from '../utils/tree.ts'
import { wordRefusalError, extraOperandError, usageHint } from '../../spec/usage.ts'
import { matchWord } from '../../spec/word_choice.ts'
import { FlagView } from '../../spec/flag_view.ts'
import { specOf } from '../../spec/builtins.ts'
import type { ParsedFlagValue } from '../../spec/types.ts'
import { modifiedTs } from '../../../core/generic/find.ts'
import { backupControl, backupTarget } from '../utils/backup.ts'
import { DEFAULT_BACKUP_SUFFIX } from '../utils/constants.ts'
import {
  STAT_REFUSALS,
  backendKeyDefault,
  copyTargets,
  isDirectory,
  pathExists,
  typedName,
} from '../utils/copy.ts'
import { posixPhrase } from '../../../errors/posix.ts'
import {
  enoent,
  errorVirtualPath,
  fsStrerror,
  isDotWalkError,
  isEacces,
  isEnoent,
  isRefusal,
  isAborting,
  isEnotdir,
  isFsError,
  isMissingPath,
  strerrorOf,
} from '../../../errors/fs.ts'
import { nameLocation, stdinLink, typedLink } from '../utils/links.ts'
import { attachedStat, isStdin, resolveSource, stdinByName } from '../utils/stream.ts'
import { followedStat } from '../../../view/namespace_view.ts'
import {
  absentDestError,
  descendantPath,
  entryKind,
  followedTarget,
  nearestAncestor,
  spelledFrom,
} from '../utils/paths.ts'
import { rstripSlash, stripSlash } from '../../../utils/slash.ts'
import { compareCodePoints } from '../../../utils/sort.ts'
import type { LinkView, MountRoot } from '../../../view/types.ts'
import { ConcurrencyLimiter } from '../../../concurrency/limiter.ts'
import { WALK_ROWS } from '../../../workspace/planner/constants.ts'
import { SiblingReads } from '../../../workspace/planner/walk.ts'
import type { DispatchFn } from '../../../runtime/types.ts'
import { CycleError, parent, resolvePath } from '../../../utils/path.ts'
import { shellQuoteAlways } from '../../../utils/quote.ts'
import type { FsCondition, WalkDeclinedError } from '../../../errors/types.ts'
import { classify } from '../../../errors/classify.ts'
import { copying, DEFAULT_UMASK, sessionUmask } from '../../../context/session_context.ts'
import { DEFAULT_DIR_MODE, DEFAULT_FILE_MODE } from '../../../utils/mode.ts'
import { getLogger } from '../../../utils/log.ts'

const logger = getLogger('mirage.commands.builtin.generic.cp')

const UPDATE_MODES = ['all', 'none', 'none-fail', 'older'] as const
// What --sparse and --reflink take, in the order cp lists each.
const SPARSE_MODES = ['never', 'auto', 'always'] as const
const REFLINK_MODES = ['auto', 'always', 'never'] as const
const CONTEXT_IGNORED = 'cp: warning: ignoring --context; it requires an SELinux-enabled kernel'
// What --preserve and --no-preserve name, in the order cp lists them.
const PRESERVE_ATTRS = [
  'mode',
  'timestamps',
  'ownership',
  'links',
  'context',
  'xattr',
  'all',
] as const
// What -p and a bare --preserve keep; -a keeps every one.
const DEFAULT_KEEP: ReadonlySet<string> = new Set(['mode', 'ownership', 'timestamps'])
const ALL_KEEP: ReadonlySet<string> = new Set(PRESERVE_ATTRS.filter((word) => word !== 'all'))
const NO_SELINUX = 'cp: cannot preserve security context without an SELinux-enabled kernel'
// What cp's option loop checks as it takes each option, in the order typed.
const LOOP_CHECKED = [
  'update',
  'sparse',
  'reflink',
  'context',
  'preserve',
  'no_preserve',
  'target_directory',
]
const SPECIAL_FILE_NOUNS: ReadonlyMap<FileType, string> = new Map([
  [FileType.FIFO, 'fifo'],
  [FileType.CHAR_DEVICE, 'special file'],
  [FileType.BLOCK_DEVICE, 'special file'],
  [FileType.SOCKET, 'special file'],
])

/**
 * The cp flag bag, parsed once. From `preserve` on: the attributes -p, -a,
 * --preserve and --no-preserve keep, in the order typed; --parents, each
 * source landing under the destination at the name it was typed as; `link`,
 * `hard` for -l and `symbolic` for -s; --remove-destination, a file at the
 * destination removed before the copy, a link standing there replaced rather
 * than written through; --attributes-only, no bytes moving; -f, which
 * under -s replaces a file at the destination with the link; --sparse's
 * word, which only changes what --debug reports, since no mount keeps
 * holes; --reflink's word, `always` refusing every file it would copy, since
 * no mount clones one; and what the options earned before any file was
 * looked at, in the order typed.
 */
export interface CpFlags {
  recursive: boolean
  noClobber: boolean
  interactive: boolean
  verbose: boolean
  debug: boolean
  update: string | null
  backup: string | null
  suffix: string
  targetDir: PathSpec | null
  noTargetDir: boolean
  dereference: CopyDeref
  preserve: ReadonlySet<string>
  // A --no-preserve took the mode away: a new copy is made with the default
  // mode under the umask, not its source's.
  defaultMode: boolean
  parents: boolean
  link: 'hard' | 'symbolic' | null
  removeDestination: boolean
  attributesOnly: boolean
  force: boolean
  sparse: string
  reflink: string
  warnings: readonly string[]
}

/**
 * Namespace symlink facts and dispatcher primitives for cp and mv.
 * Links live above every backend, so no copy strategy lists one and a tree
 * copy has to recreate each by name. `relay` and `relayStat` are the dispatcher's
 * own transfer primitives, which copy what a followed link leads to on
 * whatever mount it lives. Mirrors Python's TransferLinks.
 */
export interface TransferLinks {
  links: LinkView
  dispatch: DispatchFn
  cwd: string
  relay: PrimitiveCopy
  relayStat: StatFn
  /** Whether the mount the copy runs on serves a path; absent where every path
   * is its own. */
  owns?: (virtual: string) => boolean
  /** What copies the bytes the relay would, under --attributes-only none;
   * absent for the relay. A backup always goes through the relay. */
  content?: PrimitiveCopy
}

// Each option of cp's link policy, and what it asks for; the last typed wins
// (coreutils 9.7: `-L -P` copies the link, `-P -L` what it names).
const DEREF_OPTIONS: Readonly<Record<string, CopyDeref>> = {
  dereference: 'always',
  no_dereference: 'never',
  H: 'command_line',
  d: 'never',
  archive: 'never',
}

export function cpFlags(init: Partial<CpFlags> = {}): CpFlags {
  return {
    recursive: init.recursive ?? false,
    noClobber: init.noClobber ?? false,
    interactive: init.interactive ?? false,
    verbose: init.verbose ?? false,
    debug: init.debug ?? false,
    update: init.update ?? null,
    backup: init.backup ?? null,
    suffix: init.suffix ?? DEFAULT_BACKUP_SUFFIX,
    targetDir: init.targetDir ?? null,
    noTargetDir: init.noTargetDir ?? false,
    dereference: init.dereference ?? 'always',
    preserve: init.preserve ?? new Set(),
    defaultMode: init.defaultMode ?? false,
    parents: init.parents ?? false,
    link: init.link ?? null,
    removeDestination: init.removeDestination ?? false,
    attributesOnly: init.attributesOnly ?? false,
    force: init.force ?? false,
    sparse: init.sparse ?? 'auto',
    reflink: init.reflink ?? 'auto',
    warnings: init.warnings ?? [],
  }
}

// Per-entry overwrite policy shared by cp and mv: the command name for
// error prefixes, -n, the --update mode, the canonical backup control, the
// simple-backup suffix, -i's question for one target, and what renames a file
// aside on its own mount for its backup, as GNU's cp does, so the backup keeps
// its times and mode and the copy makes a new file (none copies it).
export interface TransferPolicy {
  cmdName: string
  noClobber: boolean
  update: string | null
  backup: string | null
  suffix: string
  ask?: ((target: PathSpec) => Promise<boolean>) | null
  rename?: ((src: PathSpec, dst: PathSpec) => Promise<void>) | null
}

/**
 * What a copy carries from its source, set through the dispatcher from the
 * source's stat: what -p, -a and --preserve keep and, where no mode is kept,
 * the mode a new copy is made with. A file's attributes are set once its copy
 * is made. A directory's wait for the end of the line and go the deepest
 * first, so the copies made into it do not move its times again, set on the
 * way out of the directory. A field the source does not report is
 * left as the copy has it, and one the destination refuses is left too.
 * Without a kept mode, a file or directory the copy makes takes the source's
 * permission bits under the umask, as open and mkdir make it, and one that
 * stood there keeps its own; only a mode that differs from what a new one
 * shows costs a call. Mirrors Python's `Keeper`.
 */
export class Keeper {
  // Each directory made or merged into and its source, in the order met.
  readonly dirs: [PathSpec, PathSpec][] = []
  // The mode each new copy is owed, by its path.
  readonly fresh = new Map<string, number>()

  // `keep`: mode, ownership, timestamps and xattr, those asked for; `stat`,
  // the sources' stat; `dispatch`, which sets the attributes; `umask`, the
  // creation mask a new copy's mode is under, null to leave every new copy
  // as its store makes it; `defaultMode`, a new copy is owed the default mode
  // under the umask, not its source's (--no-preserve=mode).
  constructor(
    readonly keep: ReadonlySet<string>,
    readonly stat: StatFn,
    readonly dispatch: DispatchFn,
    readonly umask: number | null = null,
    readonly defaultMode = false,
  ) {}

  /**
   * Whether a copy must go entry by entry: for what this keeps, or for a
   * umask other than the default, which a store's one-call tree copy, made
   * under its own, would not apply.
   */
  get perEntry(): boolean {
    return this.keep.size > 0 || (this.umask !== null && this.umask !== DEFAULT_UMASK)
  }

  /** Note the mode a copy about to be made is owed: its source's under the
   * umask, where that is not what a new one shows and nothing stands at the
   * destination yet; `made` says the copy is a directory known to be new. */
  async prepare(src: PathSpec, dst: PathSpec, made = false): Promise<void> {
    if (this.umask === null || this.keep.has('mode')) return
    let mode: number
    try {
      const info = await this.stat(src)
      const isDir = info.type === FileType.DIRECTORY
      let bits: number
      if (this.defaultMode) bits = isDir ? 0o777 : 0o666
      else if (info.mode === null) return
      else bits = info.mode
      mode = bits & 0o777 & ~this.umask
      const shown = isDir ? DEFAULT_DIR_MODE : DEFAULT_FILE_MODE
      if (mode === shown || (!made && (await pathExists(this.stat, dst)))) return
    } catch (err) {
      if (!isFsError(err)) throw err
      logger.debug?.(`cp: mode of ${src.virtual} not read: ${String(err)}`)
      return
    }
    this.fresh.set(dst.virtual, mode)
  }

  /** Note a directory the copy made, whose attributes are set on the way out
   * of it. */
  async madeDir(src: PathSpec, dst: PathSpec): Promise<void> {
    await this.prepare(src, dst, true)
    this.dirs.push([src, dst])
  }

  /** Set a copy's kept attributes from its source, or the mode a new one is
   * owed. */
  async copied(src: PathSpec, dst: PathSpec): Promise<void> {
    const owed = this.fresh.get(dst.virtual)
    this.fresh.delete(dst.virtual)
    if (this.keep.size === 0 && owed === undefined) return
    try {
      if (owed !== undefined) await this.dispatch('setattr', dst, [], { mode: owed })
      if (this.keep.size === 0) return
      const info = await this.stat(src)
      const fields: Record<string, unknown> = {}
      if (this.keep.has('mode') && info.mode !== null) fields.mode = info.mode & 0o7777
      if (this.keep.has('ownership')) {
        fields.uid = info.uid
        fields.gid = info.gid
      }
      if (this.keep.has('timestamps')) {
        fields.mtime = info.modified
        fields.atime = info.atime
      }
      const kept = Object.fromEntries(
        Object.entries(fields).filter(
          ([, value]) => value !== null && value !== undefined && value !== '',
        ),
      )
      if (Object.keys(kept).length > 0) await this.dispatch('setattr', dst, [], kept)
      if (this.keep.has('xattr')) {
        const [names] = (await this.dispatch('listxattr', src)) as [string[], unknown]
        for (const name of names) {
          const [value] = (await this.dispatch('getxattr', src, [], { name })) as [
            Uint8Array,
            unknown,
          ]
          await this.dispatch('setxattr', dst, [], { name, value })
        }
      }
    } catch (err) {
      if (!isFsError(err)) throw err
      logger.debug?.(`cp: attributes of ${src.virtual} not kept on ${dst.virtual}: ${String(err)}`)
    }
  }

  /** Set the directories' attributes, the deepest first, a folder several
   * sources merge into from the last of them. */
  async finish(): Promise<void> {
    const done = new Set<string>()
    for (const [src, dst] of [...this.dirs].reverse()) {
      if (done.has(dst.virtual)) continue
      done.add(dst.virtual)
      await this.copied(src, dst)
    }
  }
}

// No bytes, for a copy --attributes-only makes without reading.
function nothing(_path: PathSpec): AsyncIterable<Uint8Array> {
  return asyncChain([])
}

// Make an empty file where none stands, and say whether it did; one that
// stands keeps its bytes, as --attributes-only leaves them. Mirrors Python's
// `_made_empty`.
async function madeEmpty(stat: StatFn, dispatch: DispatchFn, dst: PathSpec): Promise<boolean> {
  if (await pathExists(stat, dst)) return false
  await dispatch('write', dst, [new Uint8Array()])
  return true
}

// A copy under --attributes-only, which makes an empty file where none
// stands; its mode is the keeper's, as any new copy's is. Mirrors Python's
// `_empty_copy`.
async function emptyCopy(
  stat: StatFn,
  dispatch: DispatchFn,
  _src: PathSpec,
  dst: PathSpec,
): Promise<void> {
  await madeEmpty(stat, dispatch, dst)
}

// A primitive write under --attributes-only.
async function emptyWrite(stat: StatFn, dispatch: DispatchFn, dst: PathSpec): Promise<void> {
  await madeEmpty(stat, dispatch, dst)
}

/**
 * The copy --attributes-only makes: no bytes are read or moved, a destination
 * file that is not there is made empty with the mode a new copy gets, and
 * directories are made as any copy makes them. A primitive copy makes each
 * file through its store-to-store `copy`, which goes first, so its read and
 * write stay empty. Mirrors Python's `attributes_only`.
 */
export function attributesOnly(
  strategy: PrimitiveCopy,
  stat: StatFn,
  dispatch: DispatchFn,
): PrimitiveCopy
export function attributesOnly(
  strategy: CopyStrategy,
  stat: StatFn,
  dispatch: DispatchFn,
): CopyStrategy
export function attributesOnly(
  strategy: CopyStrategy,
  stat: StatFn,
  dispatch: DispatchFn,
): CopyStrategy {
  const copy = (src: PathSpec, dst: PathSpec): Promise<void> => emptyCopy(stat, dispatch, src, dst)
  if (isPrimitiveCopy(strategy)) {
    return {
      read: nothing,
      write: (dst: PathSpec) => emptyWrite(stat, dispatch, dst),
      mkdir: strategy.mkdir,
      readdir: strategy.readdir,
      copy,
    }
  }
  return {
    copy,
    find: strategy.find,
    ...(strategy.mkdir === undefined ? {} : { mkdir: strategy.mkdir }),
  }
}

/**
 * --parents: each source lands under the destination at the name it was typed
 * as, `cp --parents a/b/f d` at `d/a/b/f`. Mirrors Python's
 * `parented_targets`.
 */
export function parentedTargets(sources: PathSpec[], dst: PathSpec): [PathSpec, PathSpec][] {
  return sources.map((src) => [
    src,
    respelled(
      PathSpec.fromStrPath(resolvePath(`${rstripSlash(dst.virtual)}/${src.rawPath}`, '/')),
      `${rstripSlash(dst.rawPath)}/${src.rawPath}`,
    ),
  ])
}

/**
 * Make the directories --parents puts a source under, each named as the
 * source was typed and resolved against `cwd`; false when one could not be
 * made. A backend without `mkdir` has its directories implied; `keeper` notes
 * each one made, whose attributes -p takes from the source's own. Mirrors
 * Python's `made_parents`.
 */
export async function madeParents(
  strategy: CopyStrategy,
  stat: StatFn,
  src: PathSpec,
  dst: PathSpec,
  cwd: string,
  errors: string[],
  lines: string[] | undefined,
  keeper: Keeper | null,
): Promise<boolean> {
  const words = src.rawPath.split('/').slice(0, -1)
  for (let depth = 1; depth <= words.length; depth++) {
    const typed = words.slice(0, depth).join('/')
    if (typed.replace(/[/.]/g, '') === '') continue
    const named = `${rstripSlash(dst.rawPath)}/${typed}`
    const made = respelled(
      PathSpec.fromStrPath(resolvePath(`${rstripSlash(dst.virtual)}/${typed}`, '/')),
      named,
    )
    const { exists, isDir } = await entryKind(stat, made)
    if (isDir || strategy.mkdir === undefined) continue
    if (exists) {
      errors.push(`cp: '${named}' exists but is not a directory`)
      return false
    }
    try {
      await strategy.mkdir(made)
    } catch (err) {
      if (!isFsError(err)) throw err
      errors.push(`cp: cannot make directory '${named}': ${String(fsStrerror(err))}`)
      return false
    }
    lines?.push(`${typed} -> ${named}`)
    await keeper?.madeDir(respelled(PathSpec.fromStrPath(resolvePath(typed, cwd)), typed), made)
  }
  return true
}

/**
 * The refusal of -s with a relative source, which it can only link from the
 * working directory. Mirrors Python's `relative_link_error`.
 */
export function relativeLinkError(src: PathSpec, target: PathSpec): string | null {
  if (src.rawPath.startsWith('/')) return null
  const cut = target.rawPath.lastIndexOf('/')
  const folder = cut === -1 ? '' : target.rawPath.slice(0, cut)
  if (folder === '' || folder === '.') return null
  return `cp: ${target.rawPath}: can make relative symbolic links only in current directory`
}

/**
 * -s: link a source rather than copy it, the link reading the source as
 * typed. The link goes at the destination's own name, a link standing there
 * included, once the overwrite gates, a backup and --remove-destination have
 * run; a file still at the name stays, with `File exists`, unless -f replaces
 * it. -v names the link before it is made, so a refused one is named too, and
 * a relative source is refused only into a directory that exists: into a
 * missing one the link itself fails (coreutils 9.7). Mirrors Python's
 * `symlinked`.
 */
export async function symlinked(
  dispatch: DispatchFn,
  stat: StatFn,
  src: PathSpec,
  target: PathSpec,
  flags: CpFlags,
  policy: TransferPolicy,
  copies: TransferLinks | undefined,
  errors: string[],
  lines: string[] | undefined,
): Promise<void> {
  const refusal = relativeLinkError(src, target)
  if (refusal !== null && (await isDirectory(stat, PathSpec.fromStrPath(target.directory)))) {
    lines?.push(transferLine(src, target, null))
    errors.push(refusal)
    return
  }
  const name = (copies === undefined ? null : linkName(copies, target)) ?? target
  if (!(await overwriteGate(policy, stat, src, name, errors))) return
  if (await isDirectory(stat, name)) {
    errors.push(ontoDirectory('cp', src, name, flags.backup))
    return
  }
  const { backup, ok } = await makeBackup(
    policy,
    { rename: (a: PathSpec, b: PathSpec) => renamed(dispatch, a, b) },
    stat,
    undefined,
    name,
    errors,
    copies,
    src,
  )
  if (!ok) return
  if (
    flags.removeDestination &&
    !(await removedFirst((path) => unlinked(dispatch, path), stat, name, errors, lines))
  ) {
    return
  }
  lines?.push(transferLine(src, target, backup))
  try {
    if (await pathExists(stat, name)) {
      if (!flags.force) throw Object.assign(new Error('File exists'), { code: 'EEXIST' })
      await dispatch('unlink', name)
    }
    await dispatch('symlink', name, [], { target: src.rawPath })
  } catch (err) {
    if (!isFsError(err)) throw err
    errors.push(
      `cp: cannot create symbolic link '${target.rawPath}' to '${src.rawPath}': ${String(fsStrerror(err))}`,
    )
  }
}

/**
 * -s -r: make a source tree's directories and link each file in it, each entry
 * spelled under the source as typed, so a relative source is refused file by
 * file, as a single file is. A destination inside the source is left out of
 * the walk. Mirrors Python's `symlinked_tree`.
 */
export async function symlinkedTree(
  dispatch: DispatchFn,
  stat: StatFn,
  readdir: ReaddirFn,
  src: PathSpec,
  target: PathSpec,
  flags: CpFlags,
  policy: TransferPolicy,
  copies: TransferLinks | undefined,
  errors: string[],
  lines: string[] | undefined,
): Promise<void> {
  const stack: [PathSpec, PathSpec][] = [[src, target]]
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const [here, there] = next
    let names: string[]
    try {
      if (!(await pathExists(stat, there))) {
        await dispatch('mkdir', there)
        lines?.push(transferLine(here, there, null))
      }
      names = [...(await readdir(here))].sort(compareCodePoints)
    } catch (err) {
      if (!isFsError(err)) throw err
      errors.push(`cp: cannot create directory '${there.rawPath}': ${String(fsStrerror(err))}`)
      continue
    }
    for (const name of [...names].reverse()) {
      const entry = spelledFrom(PathSpec.fromStrPath(name), here)
      if (within(entry.virtual, target.virtual)) continue
      const leaf = rstripSlash(name).split('/').at(-1) ?? ''
      const landing = respelled(
        PathSpec.fromStrPath(`${rstripSlash(there.virtual)}/${leaf}`),
        `${rstripSlash(there.rawPath)}/${leaf}`,
      )
      let source
      try {
        source = await sourceKind(stat, entry)
      } catch (err) {
        if (isAborting(err)) throw err
        errors.push(`cp: cannot stat '${entry.rawPath}': ${strerrorOf(err)}`)
        continue
      }
      if (source.condition !== null && source.condition !== 'ENOENT') {
        errors.push(`cp: cannot stat '${entry.rawPath}': ${posixPhrase(source.condition)}`)
        continue
      }
      if (source.kind === FileType.DIRECTORY) stack.push([entry, landing])
      else await symlinked(dispatch, stat, entry, landing, flags, policy, copies, errors, lines)
    }
  }
}

// Unlink one path through the dispatcher, a link itself.
async function unlinked(dispatch: DispatchFn, path: PathSpec): Promise<void> {
  await dispatch('unlink', path)
}

// Remove, under -f, a file the copy may not open, which -v names as cp does.
async function forced(
  dispatch: DispatchFn,
  lines: string[] | undefined,
  path: PathSpec,
): Promise<void> {
  await dispatch('unlink', path)
  lines?.push(`removed '${path.rawPath}'`)
}

// Rename one path through the dispatcher, a link itself.
export async function renamed(dispatch: DispatchFn, src: PathSpec, dst: PathSpec): Promise<void> {
  await dispatch('rename', src, [dst])
}

/**
 * --remove-destination: remove a file at the destination before the copy, a
 * link standing there itself rather than what it leads to; false when it
 * could not be removed. Mirrors Python's `removed_first`.
 */
export async function removedFirst(
  unlink: (path: PathSpec) => Promise<void>,
  stat: StatFn,
  dst: PathSpec,
  errors: string[],
  lines: string[] | undefined,
): Promise<boolean> {
  if (!(await pathExists(stat, dst))) return true
  try {
    await unlink(dst)
  } catch (err) {
    if (!isFsError(err)) throw err
    errors.push(`cp: cannot remove '${dst.rawPath}': ${String(fsStrerror(err))}`)
    return false
  }
  lines?.push(`removed '${dst.rawPath}'`)
  return true
}

/**
 * Refuse a -l copy that link(2) would refuse; false for one that goes ahead.
 *
 * A link that would leave its source's mount is EXDEV. GNU's order, pinned on
 * coreutils 9.7 over a tmpfs: -n and --update have skipped already,
 * --remove-destination removes the name first, an occupied name is `File
 * exists` unless -f, -i or -b got past it (none of them touches it), and -v
 * names the copy before the refusal.
 *
 * On one mount a taken name, a link standing there included, is `File
 * exists`, unless -i, -b or --remove-destination deal with it, or -f, which
 * removes it first, a link itself rather than what it leads to (coreutils
 * 9.7). Mirage keeps no hard links, so a name an earlier -l copy made is
 * taken too, where GNU finds the source's own inode there and says nothing.
 * Mirrors Python's `hard_link_refused`.
 */
export async function hardLinkRefused(
  flags: CpFlags,
  deviceOf: ((path: string) => string) | null,
  stat: StatFn,
  unlink: ((path: PathSpec) => Promise<void>) | null,
  free: ((path: PathSpec) => Promise<void>) | null,
  errors: string[],
  lines: string[] | undefined,
  src: PathSpec,
  dst: PathSpec,
): Promise<boolean> {
  if (flags.link !== 'hard') return false
  if (deviceOf === null || deviceOf(src.virtual) === deviceOf(dst.virtual)) {
    if (
      unlink !== null ||
      flags.interactive ||
      backupDisplaces(flags.backup) ||
      !(await pathExists(stat, dst))
    ) {
      return false
    }
    if (flags.force && free !== null)
      return !(await removedFirst(free, stat, dst, errors, undefined))
    lines?.push(transferLine(src, dst, null))
    errors.push(
      `cp: cannot create hard link '${dst.rawPath}' to '${src.rawPath}': ${posixPhrase('EEXIST')}`,
    )
    return true
  }
  let why: FsCondition = 'EXDEV'
  if (unlink !== null) {
    if (!(await removedFirst(unlink, stat, dst, errors, lines))) return true
  } else if (
    !(flags.force || flags.interactive || backupDisplaces(flags.backup)) &&
    (await entryKind(stat, dst)).exists
  ) {
    why = 'EEXIST'
  }
  lines?.push(transferLine(src, dst, null))
  errors.push(
    `cp: cannot create hard link '${dst.rawPath}' to '${src.rawPath}': ${posixPhrase(why)}`,
  )
  return true
}

/**
 * GNU's -i: ask on stderr before replacing a target and read one line of
 * stdin as the answer. Only a line starting with `y` or `Y` is yes (rpmatch
 * in the C locale); the end of input is no. A yes is recorded in `accepted`,
 * since it is no failure. Mirrors Python's prompter.
 */
export function prompter(
  cmdName: string,
  stdin: ByteSource | null,
  errors: string[],
  accepted: string[],
): (target: PathSpec) => Promise<boolean> {
  const replies = stdin !== null ? new AsyncLineIterator(stdin) : null
  return async (target: PathSpec): Promise<boolean> => {
    errors.push(`${cmdName}: overwrite ${shellQuoteAlways(target.rawPath)}? `)
    const reply = replies !== null ? await replies.readline() : null
    const first = reply?.[0]
    if (first !== 0x79 && first !== 0x59) return false
    accepted.push(target.virtual)
    return true
  }
}

// The collected messages as stderr: one per line, except that a question
// leaves the cursor after it, as a terminal prompt does. Mirrors Python's
// stderr_of.
export function stderrOf(errors: readonly string[]): Uint8Array | null {
  if (errors.length === 0) return null
  return encodeText(errors.map((line) => (line.endsWith('? ') ? line : `${line}\n`)).join(''))
}

function isPrimitiveCopy(strategy: CopyStrategy): strategy is PrimitiveCopy {
  return 'read' in strategy
}

// Whether an --update mode can skip or fail an individual entry. 'all'
// copies unconditionally, so it needs no per-entry decision and must not
// cost a target probe or forfeit a whole-tree dirCopy.
export function updateGates(mode: string | null): boolean {
  return mode !== null && mode !== 'all'
}

// Whether a backup control actually moves an existing target aside. 'none'
// is a no-op control, so it needs no per-entry decision.
export function backupDisplaces(control: string | null): boolean {
  return control !== null && control !== 'none'
}

// Resolve -u/--update[=UPDATE] to a GNU update mode.
export function updateMode(cmdName: string, fl: FlagView): string | null {
  const value: unknown = fl.raw('update')
  if (value === undefined || value === false) return null
  if (value === true) return 'older'
  const shown = typeof value === 'string' ? value : ''
  const match = matchWord(shown, UPDATE_MODES)
  if (match.matched) return match.word
  throw wordRefusalError(cmdName, '--update', shown, UPDATE_MODES, 1, match.kind)
}

// The --suffix value, an empty one reading as absent: GNU 9.7
// `cp --backup --suffix= f g` writes the default `g~`, not a backup whose
// name is the original's. Python's twin is cp.suffix_flag.
export function suffixFlag(fl: FlagView): string | null {
  const value = fl.asStr('suffix')
  return value === undefined || value === '' ? null : value
}

// The raw -b/--backup value, absent shapes reading as undefined. The parser
// lands both spellings on the canonical `backup` dest, so the key already
// carries GNU's last-occurrence-wins value.
export function backupRaw(fl: FlagView): string | boolean | undefined {
  const value: unknown = fl.raw('backup')
  if (typeof value === 'string' || typeof value === 'boolean') return value
  return undefined
}

// -t arrives as the PathSpec of the word that spelled it. Mirrors Python.
export function targetFlags(cmdName: string, fl: FlagView): [PathSpec | null, boolean] {
  const raw: unknown = fl.raw('target_directory')
  const targetDir = raw instanceof PathSpec ? raw : null
  const noTarget = fl.asBool('no_target_directory')
  if (targetDir !== null && noTarget) {
    throw new UsageError(
      `${cmdName}: cannot combine --target-directory (-t) and --no-target-directory (-T)`,
      1,
    )
  }
  return [targetDir, noTarget]
}

// Parse the cp flag bag once into a frozen struct. -f/-i are accepted
// no-ops (non-interactive control plane: overwrite always proceeds unless
// -n/--update say otherwise), and --strip-trailing-slashes is a no-op
// because PathSpec already normalizes trailing slashes.
// The attributes one --preserve or --no-preserve value names, comma-separated,
// each word or a prefix of one; and whether it names `context` itself, which
// `all` does not. Mirrors Python's `_attr_words`.
function attrWords(option: string, text: string): [Set<string>, boolean] {
  const named = new Set<string>()
  let context = false
  for (const word of text.split(',')) {
    const match = matchWord(word, PRESERVE_ATTRS)
    if (!match.matched) throw wordRefusalError('cp', option, word, PRESERVE_ATTRS, 1, match.kind)
    if (match.word === 'all') for (const kept of ALL_KEEP) named.add(kept)
    else {
      named.add(match.word)
      context ||= match.word === 'context'
    }
  }
  return [named, context]
}

/**
 * What -p, -a, --preserve and --no-preserve keep, read in the order typed, a
 * later one adding to or taking from what the earlier ones kept. A security
 * context named outright is refused, as it is without SELinux, unless
 * a later option drops it; one -a or `all` keeps is left out quietly. Hard
 * links (`links`) have nothing to keep here. Mirrors Python's `preserved`.
 */
export function preserved(fl: FlagView): ReadonlySet<string> {
  const kept = new Set<string>()
  let required = false
  for (const [name, value] of fl.occurrences('p', 'archive', 'preserve', 'no_preserve')) {
    if (value === false) continue
    if (name === 'archive') for (const word of ALL_KEEP) kept.add(word)
    else if (name === 'p' || value === true) for (const word of DEFAULT_KEEP) kept.add(word)
    else if (name === 'preserve') {
      const [named, context] = attrWords('--preserve', String(value))
      for (const word of named) kept.add(word)
      required ||= context
    } else {
      const [named] = attrWords('--no-preserve', String(value))
      for (const word of named) kept.delete(word)
      required &&= !named.has('context')
    }
  }
  if (required) throw new UsageError(NO_SELINUX, 1)
  return kept
}

/**
 * Whether a --no-preserve named the mode, so a new copy takes the default mode
 * under the umask rather than its source's (GNU). Mirrors Python's
 * `mode_dropped`.
 */
export function modeDropped(fl: FlagView): boolean {
  return fl
    .occurrences('no_preserve')
    .some(
      ([, value]) => typeof value === 'string' && attrWords('--no-preserve', value)[0].has('mode'),
    )
}

/**
 * What cp's option loop checks, read in the order typed: the update mode, the
 * sparse and reflink words, and the warning each `--context=CTX` earns on the
 * way. `occurrences` are the options in LOOP_CHECKED, in the order typed.
 *
 * cp refuses a word as it reads it, so the first one typed is the one
 * reported, after the warnings typed before it: an `--update`, `--sparse` or
 * `--reflink` word, an attribute `--preserve` or `--no-preserve` names, or a
 * second `-t`. A bare `--reflink` is `always`; `-Z` and a bare `--context`
 * ask for the default context, which changes nothing without SELinux. Mirrors
 * Python's `_typed_modes`.
 */
function typedModes(
  occurrences: readonly [string, ParsedFlagValue][],
): [string | null, string, string, string[]] {
  let update: string | null = null
  const words = { sparse: 'auto', reflink: 'auto' }
  const choices = { sparse: SPARSE_MODES, reflink: REFLINK_MODES }
  const warnings: string[] = []
  let targets = 0
  for (const [name, value] of occurrences) {
    if (value === false) continue
    try {
      if (name === 'context') {
        if (typeof value === 'string') warnings.push(CONTEXT_IGNORED)
      } else if (name === 'target_directory') {
        targets += 1
        if (targets > 1) throw new UsageError('cp: multiple target directories specified', 1)
      } else if (name === 'preserve' || name === 'no_preserve') {
        if (value !== true) attrWords(`--${name.replace('_', '-')}`, String(value))
      } else if (name === 'update') {
        if (typeof value !== 'string') {
          update = 'older'
          continue
        }
        const match = matchWord(value, UPDATE_MODES)
        if (!match.matched) {
          throw wordRefusalError('cp', '--update', value, UPDATE_MODES, 1, match.kind)
        }
        update = match.word
      } else if (name === 'sparse' || name === 'reflink') {
        if (typeof value !== 'string') {
          words[name] = 'always'
          continue
        }
        const allowed = choices[name]
        const match = matchWord(value, allowed)
        if (!match.matched) {
          throw wordRefusalError('cp', `--${name}`, value, allowed, 1, match.kind)
        }
        words[name] = match.word
      }
    } catch (refused) {
      if (!(refused instanceof UsageError)) throw refused
      throw after(warnings, refused)
    }
  }
  return [update, words.sparse, words.reflink, warnings]
}

/**
 * What cp refuses or warns of among the options typed before a refused word:
 * its stderr and exit status, or null when nothing before the word is refused
 * or warned of. `refusals` are the parser's, each as how many tape entries it
 * read before it and the line getopt printed for it; cp's loop stops at the
 * first.
 *
 * GNU cp checks each word as its getopt loop takes it and warns of an ignored
 * `--context` there, and the loop stops at the first word getopt refuses, so
 * `cp --reflink=bogus --nope a b` refuses the word, and `cp --context=x
 * --nope a b` warns before getopt's line. What cp checks once the loop is done
 * (`--backup`'s word, an SELinux context to preserve) is never reached.
 * Mirrors loop_refusal in cp.py.
 */
export function loopRefusal(
  ctx: Context,
  refusals: readonly (readonly [number, string])[],
): [Uint8Array, number] | null {
  const [read, line] = refusals[0] ?? [0, '']
  const fl = new FlagView(ctx.flags, specOf('cp'))
  let modes: [string | null, string, string, string[]]
  try {
    modes = typedModes(fl.occurrencesBefore(read, ...LOOP_CHECKED))
  } catch (refused) {
    if (!(refused instanceof UsageError)) throw refused
    return [encodeText(`${refused.message}\n`), refused.exitCode]
  }
  const warnings = modes[3]
  if (warnings.length === 0) return null
  return [encodeText(`${[...warnings, line, usageHint('cp')].join('\n')}\n`), 1]
}

// A refusal with the warnings the options earned ahead of it. Mirrors
// Python's `_after`.
function after(warnings: readonly string[], refused: UsageError): UsageError {
  if (warnings.length === 0) return refused
  return new UsageError([...warnings, refused.message].join('\n'), refused.exitCode)
}

export function parseFlags(fl: FlagView): CpFlags {
  const [update, sparse, reflink, warnings] = typedModes(fl.occurrences(...LOOP_CHECKED))
  try {
    return checkedFlags(fl, update, sparse, reflink, warnings)
  } catch (refused) {
    if (!(refused instanceof UsageError)) throw refused
    throw after(warnings, refused)
  }
}

// The flags once every word is read: what cp refuses of the options
// together, in its order, then the struct. Mirrors Python's `_checked_flags`.
function checkedFlags(
  fl: FlagView,
  update: string | null,
  sparse: string,
  reflink: string,
  warnings: readonly string[],
): CpFlags {
  if (fl.asBool('link') && fl.asBool('symbolic_link')) {
    throw new UsageError(`cp: cannot make both hard and symbolic links\n${usageHint('cp')}`, 1)
  }
  const suffix = suffixFlag(fl)
  // A backup type cp cannot read is refused after the options that cannot
  // go together, so its refusal waits for those.
  let badBackup: UsageError | null = null
  let control: string | null = null
  try {
    control = backupControl('cp', backupRaw(fl), suffix)
  } catch (refused) {
    if (!(refused instanceof UsageError)) throw refused
    badBackup = refused
  }
  // -i and -n set one answer, so the later of the two wins.
  const asking = fl.typedOrder('interactive', 'no_clobber').at(-1)
  const noClobber = asking === 'no_clobber'
  if (control !== null && control !== 'none' && (noClobber || update === 'none-fail')) {
    throw new UsageError(
      `cp: --backup is mutually exclusive with -n or --update=none-fail\n${usageHint('cp')}`,
      1,
    )
  }
  if (reflink === 'always' && sparse !== 'auto') {
    throw new UsageError(`cp: --reflink can be used only with --sparse=auto\n${usageHint('cp')}`, 1)
  }
  if (badBackup !== null) throw badBackup
  const [targetDir, noTargetDir] = targetFlags('cp', fl)
  const recursive = fl.asBool('recursive') || fl.asBool('archive')
  const last = fl.typedOrder(...Object.keys(DEREF_OPTIONS)).at(-1)
  // With no link option a recursive copy copies links as links and any other
  // copy follows them (GNU cp 9.7 with none of -H, -L, -P, -d).
  const dereference: CopyDeref =
    last !== undefined ? (DEREF_OPTIONS[last] ?? 'always') : recursive ? 'never' : 'always'
  return cpFlags({
    recursive,
    noClobber,
    interactive: asking === 'interactive',
    verbose: fl.asBool('verbose') || fl.asBool('debug'),
    debug: fl.asBool('debug'),
    update,
    backup: control,
    suffix: suffix ?? DEFAULT_BACKUP_SUFFIX,
    targetDir,
    noTargetDir,
    dereference,
    preserve: preserved(fl),
    defaultMode: !preserved(fl).has('mode') && modeDropped(fl),
    parents: fl.asBool('parents'),
    link: fl.asBool('symbolic_link') ? 'symbolic' : fl.asBool('link') ? 'hard' : null,
    removeDestination: fl.asBool('remove_destination'),
    attributesOnly: fl.asBool('attributes_only'),
    force: fl.asBool('force'),
    sparse,
    reflink,
    warnings,
  })
}

// What stands at a path, asked through the dispatcher; null where nothing does,
// which is where a new link goes. Mirrors Python's _entry_at.
async function entryAt(dispatch: DispatchFn, spec: PathSpec): Promise<FileStat | null> {
  try {
    const [there] = await dispatch('stat', spec)
    return there !== null && typeof there === 'object' && 'type' in there
      ? (there as FileStat)
      : null
  } catch (err) {
    if (isMissingPath(err) || isEnotdir(err) || (err as { code?: string }).code === 'ELOOP')
      return null
    throw err
  }
}

/** Stat the entry itself for overwrite and backup decisions. */
export async function linkStat(copies: TransferLinks, path: PathSpec): Promise<FileStat> {
  return copies.links.statAt(path.virtual) ?? (await copies.relayStat(path))
}

export async function renameLink(
  copies: TransferLinks,
  src: PathSpec,
  target: PathSpec,
): Promise<void> {
  await copies.dispatch('rename', src, [target])
}

/**
 * stat(2) of a destination, over a table whose stat is lstat(2). cp opens its
 * destination the way open(2) does, through a link at the name: a link to a
 * directory is that directory, one to a file is the file it writes through, and
 * one that leads nowhere is no destination at all (cp then refuses to write
 * through it). Mirrors Python's dest_stat.
 */
export function destStat(stat: StatFn, copies: TransferLinks | undefined): StatFn {
  return async (path: PathSpec) => {
    const row = await followedStat(stat, copies?.links, path)
    if (row.type === FileType.SYMLINK) throw enoent(path)
    return row
  }
}

/**
 * The destination as the link standing at its name, null where none does. The
 * router follows a destination to what its link leads to, which is what a plain
 * copy writes, through the link. GNU's backup renames the destination itself, a
 * link included, and the copy then lands at the name, so a backup is made of
 * this and the copy goes here: through the mount's own copy, which keeps the
 * source's mode, or through the dispatcher where the name sits on another mount
 * (`owns`). Mirrors Python's link_name.
 */
export function linkName(copies: TransferLinks, target: PathSpec): PathSpec | null {
  const where = nameLocation(copies.links, target, copies.cwd)
  if (where === null || copies.links.statAt(where) === null) return null
  if (where === target.virtual) return target
  return new PathSpec({
    virtual: where,
    directory: where.slice(0, where.lastIndexOf('/') + 1) || '/',
    vfsPath: stripSlash(where),
    rawPath: target.rawPath,
  })
}

/**
 * What backs up a link standing at a tree entry's destination: a rename of the
 * link itself, as GNU's backup moves the name aside (coreutils 9.7); null
 * where no link stands there. Mirrors Python's `link_mover`.
 */
export function linkMover(copies: TransferLinks | undefined, path: PathSpec): NativeMove | null {
  if (copies?.links.statAt(path.virtual) == null) return null
  return { rename: (a: PathSpec, b: PathSpec) => renameLink(copies, a, b) }
}

/**
 * GNU's refusal of a tree entry whose destination holds a link the copy would
 * write through: one leading back to the entry is the same file, and one
 * leading nowhere is not written through, -v naming the copy first; null where
 * the copy goes ahead (coreutils 9.7). A copy that meets the name rather than
 * writing through it, a -l link, a backup or --remove-destination, deals with
 * the link itself and is never refused here. Mirrors Python's
 * `link_in_the_way`.
 */
export async function linkInTheWay(
  copies: TransferLinks | undefined,
  entry: PathSpec,
  entryDst: PathSpec,
  meetsName: boolean,
  lines: string[] | undefined,
): Promise<string | null> {
  if (meetsName || copies?.links.statAt(entryDst.virtual) == null) return null
  if (copies.links.resolve(entryDst.virtual) === copies.links.resolve(entry.virtual)) {
    return sameFileError('cp', entry, entryDst)
  }
  try {
    if ((await copies.links.targetStat(entryDst.virtual)) !== null) return null
  } catch (err) {
    // A target it may not stat leads somewhere: the copy's own gates meet the
    // refusal and name it.
    if (!isFsError(err)) throw err
    return null
  }
  lines?.push(transferLine(entry, entryDst, null))
  return `cp: not writing through dangling symlink '${entryDst.rawPath}'`
}

/** Copy a symlink through the shared overwrite and backup policy. */
export async function makeLink(
  copies: TransferLinks,
  src: PathSpec,
  target: PathSpec,
  text: string,
  policy: TransferPolicy,
  errors: string[],
  lines: string[] | undefined,
  // Refuses a -l link of the symlink itself that would leave its mount,
  // once the overwrite gates let it through.
  refuseLink: ((src: PathSpec, dst: PathSpec) => Promise<boolean>) | null = null,
): Promise<boolean> {
  const stat: StatFn = (path) => linkStat(copies, path)
  const targetLink = copies.links.statAt(target.virtual)
  const there = targetLink ?? (await entryAt(copies.dispatch, target))
  if (there?.type === FileType.DIRECTORY) {
    // A backup moves no directory aside, so the link's own create meets it
    // (coreutils 9.7).
    errors.push(
      backupDisplaces(policy.backup)
        ? `${policy.cmdName}: cannot create symbolic link '${target.rawPath}': ${posixPhrase('EEXIST')}`
        : typeMismatchError(policy.cmdName, src, target, false),
    )
    return false
  }
  if (!(await overwriteGate(policy, stat, src, target, errors))) return false
  if (refuseLink !== null && (await refuseLink(src, target))) return false
  const made = await makeBackup(
    policy,
    targetLink === null ? copies.relay : { rename: (a, b) => renameLink(copies, a, b) },
    stat,
    copies.relay.readdir,
    target,
    errors,
    copies,
    src,
  )
  if (!made.ok) return false
  lines?.push(transferLine(src, target, made.backup, policy.cmdName))
  try {
    if (await pathExists(stat, target)) await copies.dispatch('unlink', target)
    await copies.dispatch('symlink', target, [], { target: text })
  } catch (err) {
    if (!isFsError(err)) throw err
    errors.push(
      `${policy.cmdName}: cannot create symbolic link '${target.rawPath}': ${String(fsStrerror(err))}`,
    )
    return false
  }
  return true
}

/**
 * Recreate the links below a copied directory, which its copy could not see.
 * Without -L each lands as a link with its target verbatim, dangling and
 * looping ones included. Under -L each is what it leads to: a file's bytes, a
 * directory's whole tree (the links below it included), and `cannot stat` for
 * one that leads nowhere or loops (coreutils 9.7). A link that leads back into
 * a tree being copied is refused as GNU names it, `cannot copy cyclic symbolic
 * link`, rather than copied until the name is too long, which is where GNU
 * stops. `refuseLink` refuses a -l link, of a link or of what it leads to,
 * that would leave its mount, and `clone` a followed file --reflink=always
 * wants cloned. Mirrors Python's copy_tree_links.
 */
export async function copyTreeLinks(
  copies: TransferLinks,
  deref: CopyDeref,
  src: PathSpec,
  target: PathSpec,
  errors: string[],
  lines: string[] | undefined,
  policy: TransferPolicy,
  seen: readonly string[] = [],
  blocked: readonly string[] = [],
  refuseLink: ((src: PathSpec, dst: PathSpec) => Promise<boolean>) | null = null,
  keeper: Keeper | null = null,
  clone: ((src: PathSpec, dst: PathSpec) => Promise<void>) | null = null,
): Promise<void> {
  const base = rstripSlash(src.virtual) || '/'
  const dstBase = rstripSlash(target.virtual)
  // Under --attributes-only a backup renames the destination aside, so the
  // copy then makes a new empty file, as the line's own copy does.
  const aside: NativeMove | null =
    copies.content !== undefined
      ? { rename: (a: PathSpec, b: PathSpec) => renameLink(copies, a, b) }
      : null
  const shownSrc = rstripSlash(src.rawPath) || src.rawPath
  const shownDst = rstripSlash(target.rawPath) || target.rawPath
  const below = [...copies.links.subtree(base)].sort((a, b) => compareCodePoints(a[0], b[0]))
  for (const [virtual, row] of below) {
    // A source directory whose tree the copy left out keeps its links out too.
    if (blocked.some((root) => within(virtual, root))) continue
    const rel = virtual.slice(rstripSlash(base).length + 1)
    const landing = `${dstBase}/${rel}`
    const shown = `${shownSrc}/${rel}`
    if (deref !== 'always') {
      const raw = row.extra[LINK_TARGET_KEY]
      const text = typeof raw === 'string' ? raw : ''
      await makeLink(
        copies,
        respelled(PathSpec.fromStrPath(virtual), shown),
        respelled(PathSpec.fromStrPath(landing), `${shownDst}/${rel}`),
        text,
        policy,
        errors,
        lines,
        refuseLink,
      )
      continue
    }
    let resolved: string
    try {
      resolved = copies.links.resolve(virtual)
    } catch (err) {
      if (!(err instanceof CycleError)) throw err
      errors.push(`cp: cannot stat '${shown}': ${posixPhrase('ELOOP')}`)
      continue
    }
    const leads = await copies.links.targetStat(virtual)
    if (leads === null) {
      errors.push(`cp: cannot stat '${shown}': ${posixPhrase('ENOENT')}`)
      continue
    }
    const placed = respelled(PathSpec.fromStrPath(landing), `${shownDst}/${rel}`)
    if (leads.type !== FileType.DIRECTORY) {
      const entry = respelled(PathSpec.fromStrPath(resolved), shown)
      await copyEntries(
        'cp',
        copies.content ?? copies.relay,
        copies.relayStat,
        entry,
        placed,
        [{ path: entry.virtual, kind: leads.type }],
        errors,
        { policy, lines, copies, ...(aside === null ? {} : { aside }), refuseLink, keeper, clone },
      )
      continue
    }
    const inside = rstripSlash(resolved) || '/'
    const followed = respelled(PathSpec.fromStrPath(inside), shown)
    // A directory that leads to its own destination is one file, unless the
    // copy deals with each name below it instead: -n and
    // --update=none[-fail] skip them, and -l finds each its own link
    // (coreutils 9.7).
    if (
      inside === rstripSlash(landing) &&
      !(
        policy.noClobber ||
        policy.update === 'none' ||
        policy.update === 'none-fail' ||
        refuseLink !== null
      )
    ) {
      errors.push(sameFileError('cp', followed, placed))
      continue
    }
    // A link into a directory it stands below, or into one being copied above
    // this tree, leads back into the copy.
    if (
      virtual.startsWith(`${rstripSlash(inside)}/`) ||
      [...seen, base].some((d) => d === inside || d.startsWith(`${rstripSlash(inside)}/`))
    ) {
      errors.push(`cp: cannot copy cyclic symbolic link '${shown}'`)
      continue
    }
    // A link standing at the directory's name is no directory to copy into:
    // a backup moves it aside, and nothing else gets past it.
    if (
      linkName(copies, placed) !== null &&
      (await clearForDirectory(
        policy,
        copies,
        copies.relayStat,
        followed,
        placed,
        errors,
        lines,
      )) === null
    ) {
      continue
    }
    const entries = await walk(
      copies.relay.readdir,
      copies.relayStat,
      followed,
      'cp',
      errors,
      copies.links,
    )
    const roots: string[] = []
    await copyEntries(
      'cp',
      copies.content ?? copies.relay,
      copies.relayStat,
      followed,
      placed,
      entries,
      errors,
      {
        policy,
        ...(lines !== undefined ? { lines } : {}),
        copies,
        blocked: roots,
        ...(aside === null ? {} : { aside }),
        refuseLink,
        keeper,
        clone,
      },
    )
    await copyTreeLinks(
      copies,
      deref,
      followed,
      placed,
      errors,
      lines,
      policy,
      [...seen, base],
      roots,
      refuseLink,
      keeper,
      clone,
    )
  }
}

// Split operands into sources and destination, GNU arity errors. With -t
// every operand is a source and the target directory is the destination.
// -T requires exactly two operands.
export function splitOperands(
  cmdName: string,
  paths: PathSpec[],
  targetDir: PathSpec | null,
  noTargetDir: boolean,
): [PathSpec[], PathSpec] {
  const hint = usageHint(cmdName)
  const first = paths[0]
  if (first === undefined) {
    throw new UsageError(`${cmdName}: missing file operand\n${hint}`, 1)
  }
  if (targetDir !== null) return [[...paths], targetDir]
  if (paths.length === 1) {
    throw new UsageError(
      `${cmdName}: missing destination file operand after '${first.rawPath}'\n${hint}`,
      1,
    )
  }
  if (noTargetDir && paths.length > 2) {
    throw extraOperandError(cmdName, paths[2]?.rawPath ?? '')
  }
  return [paths.slice(0, -1), paths[paths.length - 1] ?? first]
}

// The error line when a -t operand is missing or not a directory.
export async function targetDirError(
  cmdName: string,
  stat: StatFn,
  target: PathSpec,
): Promise<string | null> {
  let condition: FsCondition
  try {
    const info = await stat(target)
    if (info.type === FileType.DIRECTORY) return null
    condition = 'ENOTDIR'
  } catch (err) {
    if (isEnotdir(err)) condition = 'ENOTDIR'
    else if ((err as { code?: unknown }).code === 'ELOOP') condition = 'ELOOP'
    else if (isRefusal(err)) condition = 'EACCES'
    else if (isMissingPath(err)) condition = 'ENOENT'
    else throw err
  }
  return `${cmdName}: target directory '${target.rawPath}': ${posixPhrase(condition)}`
}

// Probe a destination for {exists, isDir, condition}. cp and mv are not
// `mkdir -p`: neither creates the destination's parent, so a missing or
// non-directory component is a per-operand failure, and GNU surfaces the two
// at different phases. A non-directory fails the destination stat itself:
// `reg/x` at any depth, and `reg/` typed with a slash over a plain file, are
// both "cannot stat 'DST': Not a directory". A merely absent parent fails the
// create or the rename ("cannot create regular file" for cp, "cannot move"
// for mv), so the condition comes back bare and each caller words it in its
// own voice. null means the destination exists or its parent is a usable
// directory.
//
// The backends answer ENOENT for a path under a plain file just as they do
// for a genuinely absent one (only a slashed operand makes the stat itself
// say ENOTDIR), so the chain is walked upward until something exists
// (absentDestError); the common case (the parent is there) costs a
// single stat.
export async function destKind(
  stat: StatFn,
  target: PathSpec,
): Promise<{ exists: boolean; isDir: boolean; condition: FsCondition | null }> {
  let info: FileStat | null = null
  try {
    info = await stat(target)
  } catch (err) {
    const code = (err as { code?: unknown }).code
    if (code === 'ENOTDIR') return { exists: false, isDir: false, condition: 'ENOTDIR' }
    if (code === 'ELOOP') return { exists: false, isDir: false, condition: 'ELOOP' }
    // Its `..` passes a name that is not there: the chain of the path it
    // simplifies to says nothing about this one.
    if (isDotWalkError(err)) return { exists: false, isDir: false, condition: 'ENOENT' }
    if (isRefusal(err)) return { exists: false, isDir: false, condition: 'EACCES' }
    if (!isMissingPath(err)) throw err
  }
  if (info !== null)
    return { exists: true, isDir: info.type === FileType.DIRECTORY, condition: null }
  try {
    return { exists: false, isDir: false, condition: await absentDestError(stat, target) }
  } catch (err) {
    if (!isRefusal(err)) throw err
    return { exists: false, isDir: false, condition: 'EACCES' }
  }
}

// Whether a slash-terminated destination refuses a non-directory. POSIX
// resolves `missing/` as `missing/.`, so the name may only ever be a
// directory: rename(2) and open(2) refuse to put a file there with ENOTDIR
// where a bare `missing` would take it. GNU 9.7 words it at the create
// ("mv: cannot move 'f' to 'missing/': Not a directory", "cp: cannot create
// regular file 'missing/': Not a directory"); a directory source passes,
// since the slash asked for exactly what it is. An existing destination
// never reaches this: a directory receives the move inside it, and a
// non-directory has already failed the stat.
export function slashRefusesFile(
  target: PathSpec,
  targetExists: boolean,
  srcIsDir: boolean,
): boolean {
  return !targetExists && target.rawPath.endsWith('/') && !srcIsDir
}

// Probe a source operand, keeping the errno the kernel reports: `cp /plain/child /dst`
// is `cannot stat 'X': Not a directory`, not "No such file or directory". The
// backends cannot supply that distinction, because stat answers ENOENT for a
// path under a plain file just as it does for a genuinely absent one (only
// readdir splits the two). So the chain is walked the way destKind walks
// a destination's: the first component that does exist decides, and a plain
// file there means ENOTDIR. Walking happens only on the failure path.
export async function sourceKind(
  stat: StatFn,
  path: PathSpec,
): Promise<{ kind: FileType | null; condition: FsCondition | null }> {
  let info: FileStat | null = null
  try {
    info = await stat(path)
  } catch (err) {
    const code = (err as { code?: unknown }).code
    if (code === 'ENOTDIR') return { kind: null, condition: 'ENOTDIR' }
    if (code === 'ELOOP') return { kind: null, condition: 'ELOOP' }
    if (isRefusal(err)) return { kind: null, condition: 'EACCES' }
    if (!isMissingPath(err)) throw err
  }
  if (info !== null) return { kind: info.type, condition: null }
  let isDir: boolean
  try {
    ;[, isDir] = await nearestAncestor(stat, path)
  } catch (err) {
    if (!isRefusal(err)) throw err
    return { kind: null, condition: 'EACCES' }
  }
  return { kind: null, condition: isDir ? 'ENOENT' : 'ENOTDIR' }
}

// GNU's line for a special file that a recursive copy cannot make, null for a
// kind copied as bytes. Under -R GNU recreates a FIFO or a device instead of
// reading it. No mount can store one, so the create fails as mknod would,
// with ENOTSUP, and the source is never read: a live pipe keeps its bytes.
// Mirrors Python's `_special_file_error`.
function specialFileError(cmdName: string, kind: FileType | null, dst: PathSpec): string | null {
  const noun = kind === null ? undefined : SPECIAL_FILE_NOUNS.get(kind)
  if (noun === undefined) return null
  return `${cmdName}: cannot create ${noun} '${dst.rawPath}': ${posixPhrase('ENOTSUP')}`
}

// GNU dir/non-dir overwrite mismatch line, or null when compatible.
export function overwriteTypeError(
  cmdName: string,
  src: PathSpec,
  srcIsDir: boolean,
  target: PathSpec,
  targetExists: boolean,
  targetIsDir: boolean,
): string | null {
  if (!targetExists || srcIsDir === targetIsDir) return null
  return typeMismatchError(cmdName, src, target, srcIsDir)
}

// GNU's line for a directory and a non-directory meeting at one name.
export function typeMismatchError(
  cmdName: string,
  src: PathSpec,
  target: PathSpec,
  srcIsDir: boolean,
): string {
  if (srcIsDir) {
    return `${cmdName}: cannot overwrite non-directory '${target.rawPath}' with directory '${src.rawPath}'`
  }
  return `${cmdName}: cannot overwrite directory '${target.rawPath}' with non-directory '${src.rawPath}'`
}

// GNU's line for a source that is its own destination.
export function sameFileError(cmdName: string, src: PathSpec, target: PathSpec): string {
  return `${cmdName}: '${src.rawPath}' and '${target.rawPath}' are the same file`
}

// GNU's line for a destination this line already wrote.
export function justCreatedError(cmdName: string, src: PathSpec, target: PathSpec): string {
  return `${cmdName}: will not overwrite just-created '${target.rawPath}' with '${src.rawPath}'`
}

// Whether a directory stands where a file is about to be copied. A probe the
// backend refuses answers false, so the create that follows reports the
// refusal in its own words, as it did before the probe. Mirrors Python's
// _holds_directory.
async function holdsDirectory(stat: StatFn, path: PathSpec): Promise<boolean> {
  try {
    return await isDirectory(stat, path)
  } catch (err) {
    if (!isFsError(err)) throw err
    logger.debug?.(`cp: destination probe of ${path.virtual} failed: ${String(err)}`)
    return false
  }
}

// GNU's line for a file a directory stands in the way of, met once the
// overwrite gates let the file through (-n and -u skip it, -i asks first).
// Under a backup cp tries the create, which the directory refuses; otherwise
// it refuses the overwrite itself (coreutils 9.7). Mirrors Python's
// _onto_directory.
function ontoDirectory(
  cmdName: string,
  src: PathSpec,
  target: PathSpec,
  backup: string | null,
): string {
  if (backupDisplaces(backup)) {
    return `${cmdName}: cannot create regular file '${target.rawPath}': ${posixPhrase('EISDIR')}`
  }
  return typeMismatchError(cmdName, src, target, false)
}

// Free a non-directory's name for a directory copied onto it. GNU refuses the
// overwrite unless a backup moves the entry aside, and then renames it to its
// backup name. A source typed as `.` or `..` is never backed up, so the entry
// is removed instead, which -v reports. No gate or -i question applies to a
// directory source (coreutils 9.7). Outside a workspace nothing can rename
// the entry, so the overwrite is refused as it is without a backup. A link at
// the name is the entry moved or removed, not what it leads to, and the tree
// then lands at its name (linkName). Returns the name freed for the
// directory, null when it stays taken. Mirrors Python's _clear_for_directory.
async function clearForDirectory(
  policy: TransferPolicy,
  copies: TransferLinks | undefined,
  stat: StatFn,
  src: PathSpec,
  dest: PathSpec,
  errors: string[],
  lines: string[] | undefined,
): Promise<PathSpec | null> {
  if (copies === undefined || !backupDisplaces(policy.backup)) {
    errors.push(typeMismatchError(policy.cmdName, src, dest, true))
    return null
  }
  const target = linkName(copies, dest) ?? dest
  const typed = typedName(src)
  if (typed === '.' || typed === '..') {
    try {
      await copies.dispatch('unlink', target)
    } catch (err) {
      if (!isFsError(err)) throw err
      errors.push(
        `${policy.cmdName}: cannot remove '${target.rawPath}': ${String(fsStrerror(err))}`,
      )
      return null
    }
    lines?.push(`removed '${target.rawPath}'`)
    return target
  }
  const made = await makeBackup(
    policy,
    { rename: (a: PathSpec, b: PathSpec) => renameLink(copies, a, b) },
    stat,
    undefined,
    target,
    errors,
    copies,
    src,
  )
  return made.ok ? target : null
}

// Decide whether an existing target may be replaced. -n and --update=none
// skip silently; --update=none-fail records GNU's `not replacing` error;
// --update=older replaces only when the source is strictly newer. A source
// or target with no usable mtime always replaces (freshness cannot be
// proven). A copy that writes through a link at the target's name compares
// the source with what the link leads to; one whose backup moves the link
// aside compares with the link itself (GNU cp 9.7). `copies` is given for a
// copy that writes through such a link, and left out for one that renames
// onto it or copies a link as a link.
export async function overwriteGate(
  policy: TransferPolicy,
  stat: StatFn,
  src: PathSpec,
  target: PathSpec,
  errors: string[],
  copies?: TransferLinks,
): Promise<boolean> {
  // No gating flag: skip the target probe entirely so API-backed mounts
  // pay no extra stat per entry.
  const ask = policy.ask ?? null
  if (!policy.noClobber && !updateGates(policy.update) && ask === null) return true

  const afterStatError = (path: PathSpec, err: unknown): boolean => {
    if (isAborting(err)) throw err
    if (isMissingPath(err) || isEnotdir(err)) return true
    errors.push(`${policy.cmdName}: cannot stat '${path.rawPath}': ${strerrorOf(err)}`)
    return false
  }

  let targetInfo: FileStat
  try {
    targetInfo = await stat(target)
  } catch (err) {
    return afterStatError(target, err)
  }
  if (policy.noClobber || policy.update === 'none') return false
  if (policy.update === 'none-fail') {
    errors.push(`${policy.cmdName}: not replacing '${target.rawPath}'`)
    return false
  }
  if (policy.update === 'older') {
    let srcInfo: FileStat
    try {
      srcInfo = await stat(src)
    } catch (err) {
      return afterStatError(src, err)
    }
    if (copies !== undefined && policy.backup === null) {
      try {
        targetInfo = await destStat(stat, copies)(target)
      } catch (err) {
        return afterStatError(target, err)
      }
    }
    const srcTs = modifiedTs(srcInfo.modified)
    const targetTs = modifiedTs(targetInfo.modified)
    if (srcTs !== null && targetTs !== null && srcTs <= targetTs) return false
  }
  // -i asks last, once the target survived the update checks.
  return ask !== null ? ask(target) : true
}

// Materialize the backup: mv renames the target away, cp copies it. A
// directory target needs a tree transfer, not a byte copy: the primitive
// (cross-mount) strategies walk it entry by entry and a native copy defers to
// dirCopy, while a native rename already carries a whole subtree. Returns
// true when the backup landed in full.
async function duplicateForBackup(
  strategy: CopyStrategy | PrimitiveMove | NativeMove,
  stat: StatFn,
  target: PathSpec,
  backup: PathSpec,
  errors: string[],
  cmdName: string,
  rename: ((src: PathSpec, dst: PathSpec) => Promise<void>) | null = null,
): Promise<boolean> {
  if ('rename' in strategy) {
    await strategy.rename(target, backup)
    return true
  }
  const targetIsDir = await isDirectory(stat, target)
  if (rename !== null && !targetIsDir) {
    try {
      await rename(target, backup)
      return true
    } catch (err) {
      const why = classify(err)
      if (why !== 'ENOTSUP' && why !== 'EXDEV') throw err
    }
  }
  if ('read' in strategy) {
    if (!targetIsDir) {
      const data = await primeStream(strategy.read(target))
      try {
        await strategy.write(backup, data)
      } finally {
        await closeQuietly(data)
      }
      return true
    }
    const entries = await walk(strategy.readdir, stat, target)
    const copiedAll = await copyEntries(cmdName, strategy, stat, target, backup, entries, errors)
    return copiedAll
  }
  if (!targetIsDir) {
    await strategy.copy(target, backup)
    return true
  }
  if (strategy.dirCopy === undefined) {
    errors.push(`${cmdName}: cannot backup '${target.rawPath}': ${posixPhrase('ENOTSUP')}`)
    return false
  }
  await strategy.dirCopy(target, backup)
  return true
}

async function restoreBackupLink(
  copies: TransferLinks,
  backup: PathSpec,
  link: FileStat,
  cmdName: string,
  errors: string[],
): Promise<void> {
  try {
    if (await pathExists((path) => linkStat(copies, path), backup)) {
      await copies.dispatch('unlink', backup)
    }
    const raw = link.extra[LINK_TARGET_KEY]
    await copies.dispatch('symlink', backup, [], { target: typeof raw === 'string' ? raw : '' })
  } catch (err) {
    if (!isFsError(err)) throw err
    errors.push(`${cmdName}: cannot restore backup '${backup.rawPath}': ${String(fsStrerror(err))}`)
  }
}

// Back up an existing target before it is overwritten. Returns the backup
// path (null when no backup was needed) and whether the transfer may
// proceed.
export async function makeBackup(
  policy: TransferPolicy,
  strategy: CopyStrategy | PrimitiveMove | NativeMove,
  stat: StatFn,
  readdir: ReaddirFn | undefined,
  target: PathSpec,
  errors: string[],
  copies?: TransferLinks,
  // The source, which a backup named like it would destroy, so that transfer
  // is refused.
  src?: PathSpec,
): Promise<{ backup: PathSpec | null; ok: boolean }> {
  if (policy.backup === null) return { backup: null, ok: true }
  // A link standing at the name is backed up too, one leading nowhere
  // included, which a stat that follows links misses.
  if (!(await pathExists(stat, target)) && copies?.links.statAt(target.virtual) == null) {
    return { backup: null, ok: true }
  }
  let backup: PathSpec | null
  try {
    // A failed version scan must not degrade to `.~1~`/the simple suffix:
    // that would overwrite existing backup history.
    backup = await backupTarget(
      copies?.relay.readdir ?? readdir,
      target,
      policy.backup,
      policy.suffix,
    )
  } catch (err) {
    if (!isFsError(err)) throw err
    errors.push(`${policy.cmdName}: cannot backup '${target.rawPath}': ${String(fsStrerror(err))}`)
    return { backup: null, ok: false }
  }
  if (backup === null) return { backup: null, ok: true }
  if (src !== undefined && backendKeyDefault(backup) === backendKeyDefault(src)) {
    const verb = policy.cmdName === 'mv' ? 'moved' : 'copied'
    errors.push(
      `${policy.cmdName}: backing up '${target.rawPath}' might destroy source;  '${src.rawPath}' not ${verb}`,
    )
    return { backup: null, ok: false }
  }
  const backupLink =
    copies !== undefined && !('rename' in strategy) ? copies.links.statAt(backup.virtual) : null
  let removedLink = false
  let made = false
  try {
    if (copies !== undefined && backupLink !== null) {
      await copies.dispatch('unlink', backup)
      removedLink = true
    }
    made = await duplicateForBackup(
      strategy,
      stat,
      target,
      backup,
      errors,
      policy.cmdName,
      policy.rename ?? null,
    )
  } catch (err) {
    if (!isFsError(err)) throw err
    errors.push(`${policy.cmdName}: cannot backup '${target.rawPath}': ${String(fsStrerror(err))}`)
    return { backup: null, ok: false }
  } finally {
    if (removedLink && !made && copies !== undefined && backupLink !== null) {
      await restoreBackupLink(copies, backup, backupLink, policy.cmdName, errors)
    }
  }
  if (!made) return { backup: null, ok: false }
  return { backup, ok: true }
}

/** What --debug says of one file it copied, pinned on the reference image's
 * files: nothing for a copy that moved no bytes, `unsupported` for bytes read
 * and written here, as across filesystems, and `yes` or, for an empty file,
 * `unknown` for a copy the backend made. A --sparse or --reflink word other
 * than `auto` says how the copy was to be made instead, and --reflink=always
 * that nothing is known of a clone that was refused. */
async function debugLine(
  flags: CpFlags,
  copier: CopyStrategy,
  stat: (path: PathSpec) => Promise<FileStat>,
  src: PathSpec,
): Promise<string[]> {
  if (!flags.debug || flags.attributesOnly || flags.link !== null) return []
  if (flags.reflink === 'always') {
    return ['copy offload: unknown, reflink: unsupported, sparse detection: unknown']
  }
  if (flags.sparse === 'always') {
    const cloned = flags.reflink === 'never' ? 'no' : 'unsupported'
    return [`copy offload: avoided, reflink: ${cloned}, sparse detection: zeros`]
  }
  if (flags.sparse === 'never' || flags.reflink === 'never') {
    return ['copy offload: avoided, reflink: no, sparse detection: no']
  }
  let offload = 'unsupported'
  if (!isPrimitiveCopy(copier)) {
    offload = 'yes'
    try {
      if ((await stat(src)).size === 0) offload = 'unknown'
    } catch (err) {
      if (!isFsError(err)) throw err
      logger.debug?.(`cp: no size for ${src.virtual}: ${String(err)}`)
    }
  }
  return [`copy offload: ${offload}, reflink: unsupported, sparse detection: no`]
}

// The verbose line for one copied entry, with GNU's backup note. GNU prints
// it before the create, so a create that fails still shows it; mv words a
// copy across mounts `copied`. Mirrors Python's transfer_line.
export function transferLine(
  src: PathSpec,
  target: PathSpec,
  backup: PathSpec | null,
  cmdName = 'cp',
): string {
  let line = `'${src.rawPath}' -> '${target.rawPath}'`
  if (backup !== null) line += ` (backup: '${backup.rawPath}')`
  return cmdName === 'mv' ? `copied ${line}` : line
}

/**
 * GNU's verdict on a source this cp already began to copy, as the stderr line
 * and whether it is only a warning, or null to copy it. Copied again to the
 * same place, it is a warning and is skipped. A directory meeting a second
 * place would be a hard link to a directory, which cp refuses unless -L or -H
 * followed it there; a file is copied again (coreutils 9.7). A file under a
 * backup that moves the first copy aside goes on to the just-created rule.
 * Mirrors Python's _repeated_source.
 */
function repeatedSource(
  earlier: PathSpec | undefined,
  src: PathSpec,
  target: PathSpec,
  srcIsDir: boolean,
  flags: CpFlags,
  keyOf: (path: PathSpec) => string,
): [string, boolean] | null {
  if (earlier === undefined) return null
  if (keyOf(earlier) === keyOf(target)) {
    if (!srcIsDir && backupDisplaces(flags.backup)) return null
    const noun = srcIsDir ? 'directory' : 'file'
    return [`cp: warning: source ${noun} '${src.rawPath}' specified more than once`, true]
  }
  if (srcIsDir && flags.dereference === 'never') {
    return [
      `cp: will not create hard link '${target.rawPath}' to directory '${earlier.rawPath}'`,
      false,
    ]
  }
  return null
}

// GNU -v lines for a tree about to be copied natively, parents first. GNU
// `cp -rv` reports every file and every directory it creates, including the
// source root itself; a directory already at the destination is merged into
// without a line. Read before the copy, so the destination still shows which
// directories exist. Deliberate divergence: GNU's sibling order follows
// readdir, which no backend can reproduce, so entries are sorted
// lexicographically instead. That keeps every parent ahead of its children
// (GNU's only load-bearing ordering guarantee) and is stable across backends.
async function treeLines(
  strategy: NativeCopy,
  stat: StatFn,
  src: PathSpec,
  target: PathSpec,
  srcBase: string,
  dstBase: string,
  flags: CpFlags,
): Promise<string[]> {
  const dirs = new Set([srcBase, ...(await strategy.find(src, { type: 'd' }))])
  const files = await strategy.find(src, { type: 'f' })
  const unique = [...new Set([...dirs, ...files])].sort(compareCodePoints)
  const lines: string[] = []
  for (const entryMount of unique) {
    const entry = spelledFrom(PathSpec.fromStrPath(entryMount), src)
    const entryDst = spelledFrom(
      PathSpec.fromStrPath(dstBase + entryMount.slice(srcBase.length)),
      target,
    )
    if (dirs.has(entryMount) && (await isDirectory(stat, entryDst))) continue
    lines.push(`'${entry.rawPath}' -> '${entryDst.rawPath}'`)
    if (!dirs.has(entryMount)) lines.push(...(await debugLine(flags, strategy, stat, entry)))
  }
  return lines
}

// Copy one entry natively, or by bytes where a link leads elsewhere. The
// dispatcher follows a link standing at the destination name, so a native
// copy whose link leads onto another mount answers EXDEV; that entry goes
// through the relay's read and write instead, which follow the link wherever
// it lands. Every other entry keeps the backend's copy (a Drive document
// stays a document). Mirrors Python's _copy_entry.
async function copyEntry(
  strategy: NativeCopy,
  copies: TransferLinks | undefined,
  src: PathSpec,
  dst: PathSpec,
): Promise<void> {
  try {
    await strategy.copy(src, dst)
  } catch (err) {
    if (
      copies === undefined ||
      ((err as { code?: string }).code !== 'EXDEV' &&
        (err as Partial<WalkDeclinedError>).declined !== true)
    )
      throw err
    await copying(async () => {
      const data = await primeStream(copies.relay.read(src))
      try {
        await copies.relay.write(dst, data)
      } finally {
        await closeQuietly(data)
      }
    })
  }
}

// Whether `path` is `root` or below it. Mirrors Python's within.
export function within(path: string, root: string): boolean {
  const base = rstripSlash(root)
  return rstripSlash(path) === base || path.startsWith(`${base}/`)
}

// The sources no copy on the line can change: none is, or is inside, a path a
// copy makes, by its name, by what links lead to or by the store that holds
// it, nor spelled through one (`dotted`). Then those among them whose tree no
// copy can change either: none holds such a path, and no link below one leads a
// copy elsewhere. One named twice counts once. Mirrors Python's _apart_sources.
function apartSources(
  pairs: readonly (readonly [PathSpec, PathSpec])[],
  links: LinkView | undefined,
  keyOf: (path: PathSpec) => string,
): [PathSpec[], PathSpec[]] {
  const named = (path: PathSpec): string[] => {
    let real = path.virtual
    try {
      real = links?.resolve(real) ?? real
    } catch (err) {
      if (!(err instanceof CycleError)) throw err
    }
    return [path.virtual, real, keyOf(path)].map((name) => rstripSlash(name))
  }
  const made = new Set(pairs.flatMap(([, target]) => named(target)))
  const above = (name: string): string => name.slice(0, Math.max(0, name.lastIndexOf('/')))
  const holding = new Set(made)
  for (let name of made)
    while (name !== '') {
      name = above(name)
      holding.add(name)
    }
  const elsewhere =
    links !== undefined && pairs.some(([, target]) => links.subtree(target.virtual).length > 0)
  const apart = (path: PathSpec): boolean =>
    named(path).every((name) => {
      let at = name
      while (!made.has(at)) {
        // The root, which every path is inside, is the empty name.
        if (at === '') return true
        at = above(at)
      }
      return false
    })
  const kept = pairs
    .map(([src]) => src)
    .filter((src) => src.walkError === null && src.dotted === null && apart(src))
  const whole = new Map<string, PathSpec>()
  for (const src of kept)
    if (!elsewhere && !whole.has(src.virtual) && !named(src).some((name) => holding.has(name)))
      whole.set(src.virtual, src)
  return [kept, [...whole.values()]]
}

// Recreate a source tree's directories under the destination root, for the
// per-entry path. A directory that cannot be made, or whose name a
// non-directory holds that no backup moves aside, is GNU's line and its tree
// is left out; its siblings still copy, as GNU's walk goes on (coreutils
// 9.7). Returns the source directories whose trees the file pass leaves out,
// and the destination directories this made, whose entries cannot be taken
// yet (null where the backend has no directories). Mirrors Python's
// _mirror_dirs.
async function mirrorDirs(
  strategy: NativeCopy,
  stat: StatFn,
  src: PathSpec,
  target: PathSpec,
  srcBase: string,
  dstBase: string,
  errors: string[],
  policy: TransferPolicy,
  copies: TransferLinks | undefined,
  intoItself: boolean,
  lines?: string[],
  // Collects the source directories the walk may not open, which are still
  // made at the destination; absent lets the refusal propagate.
  unreadable?: string[],
  // Notes each directory made, whose attributes -p sets at the end.
  keeper: Keeper | null = null,
): Promise<{ blocked: string[]; made: Set<string> | null }> {
  if (strategy.mkdir === undefined) return { blocked: [], made: null }
  // A destination inside the source leaves its own subtree out, as the
  // file pass does.
  const listed = await strategy.find(src, {
    type: 'd',
    ...(unreadable === undefined ? {} : { unreadable }),
  })
  const mounts = [srcBase, ...listed].filter((found) => !(intoItself && within(found, dstBase)))
  // Shortest first so a parent is created before its children, then by name:
  // sorting on length alone leaves equal-length siblings in whatever order
  // the Set happened to hold, which is insertion order here and hash order in
  // Python. Same key on both sides, same output.
  const unique = [...new Set(mounts)].sort((a, b) => a.length - b.length || compareCodePoints(a, b))
  const blocked: string[] = []
  const made = new Set<string>()
  for (const entryMount of unique) {
    if (blocked.some((root) => within(entryMount, root))) continue
    const dstMount = dstBase + entryMount.slice(srcBase.length)
    const entryDst = spelledFrom(PathSpec.fromStrPath(dstMount), target)
    const entry = spelledFrom(PathSpec.fromStrPath(entryMount), src)
    try {
      // A directory meets a link at its name as the link itself, where a file
      // writes through it (GNU's lstat for a directory source, coreutils 9.7).
      const { exists, isDir } = await entryKind(stat, entryDst)
      if (isDir) {
        keeper?.dirs.push([entry, entryDst])
        continue
      }
      if (
        !exists ||
        (await clearForDirectory(policy, copies, stat, entry, entryDst, errors, lines)) !== null
      ) {
        await strategy.mkdir(entryDst)
        made.add(dstMount)
        await keeper?.madeDir(entry, entryDst)
        if (lines !== undefined) lines.push(`'${entry.rawPath}' -> '${entryDst.rawPath}'`)
        continue
      }
    } catch (err) {
      if (!isFsError(err)) throw err
      errors.push(`cp: cannot create directory '${entryDst.rawPath}': ${String(fsStrerror(err))}`)
    }
    blocked.push(entryMount)
  }
  return { blocked, made }
}

// List a tree as {path, kind} pairs, parents before children. The kind is
// captured while the tree is intact so a caller that deletes as it goes (mv)
// never re-stats a path whose virtual parent has since vanished, and a copy
// knows a FIFO from a file without opening it. Mirrors the Python cp `walk`;
// used only by the primitive (no native copy) path. A folder a backend lists
// with a trailing slash (box, dropbox, gdrive) is walked without it. A
// directory the session may not open, or an entry it may not stat (a rule
// refused it below the operand), is GNU's `cannot access` / `cannot stat`
// line when `errors` is given and the walk goes on without its contents;
// with no channel the refusal propagates rather than leave a silent gap.
// `concurrentReads` is how many folders the mount serving a path lists at
// once; left off, one. `kind` is what the caller found the root to be; left
// off, it is stat'ed here.
export async function walk(
  readdir: ReaddirFn,
  stat: StatFn,
  root: PathSpec,
  cmdName = 'cp',
  errors?: string[],
  links?: LinkView,
  concurrentReads?: (path: string) => number,
  kind?: FileType,
): Promise<{ path: string; kind: FileType }[]> {
  const found = kind ?? (await stat(root)).type
  if (found !== FileType.DIRECTORY) return [{ path: root.virtual, kind: found }]
  const entries: { path: string; kind: FileType }[] = [
    { path: root.virtual, kind: FileType.DIRECTORY },
  ]
  // An array iterator reaches what is pushed while it runs: the walk's queue.
  const queue: PathSpec[] = [root]
  const width = concurrentReads ?? (() => 1)
  let answers: Promise<string[]>[] = []
  for (const [at, directory] of queue.entries()) {
    if (answers.length === 0) {
      const batch: PathSpec[] = []
      let next: PathSpec | undefined = directory
      // Each folder's own mount says how many it may go out with.
      while (next !== undefined && batch.length < Math.floor(width(next.virtual))) {
        batch.push(next)
        next = queue[at + batch.length]
      }
      answers = batch.map((each) => readdir(each))
      // A walk that ends on one leaves the later ones to settle unread.
      void Promise.allSettled(answers)
    }
    let children: string[] | undefined
    try {
      children = await answers.shift()
    } catch (err) {
      if (errors === undefined || !isEacces(err)) throw err
      errors.push(`${cmdName}: cannot access '${directory.rawPath}': ${String(fsStrerror(err))}`)
      continue
    }
    for (const listed of children ?? []) {
      const child = rstripSlash(listed)
      const childSpec = descendantPath(root, child)
      if (links?.statAt(childSpec.virtual) != null) continue
      let childInfo
      try {
        childInfo = await stat(childSpec)
      } catch (err) {
        if (errors === undefined || !isEacces(err)) throw err
        errors.push(`${cmdName}: cannot stat '${childSpec.rawPath}': ${String(fsStrerror(err))}`)
        continue
      }
      entries.push({ path: child, kind: childInfo.type })
      if (childInfo.type === FileType.DIRECTORY) queue.push(childSpec)
    }
  }
  return entries
}

/**
 * The trees a copy goes through file by file, each walked as the copy comes to
 * it, beside the next of those no copy on the line can change (`ahead`, in line
 * order). One is walked ahead, then twice as many each time, up to how many
 * listings their mount reads at once (`concurrentReads`; undefined walks none
 * ahead), and one again past a tree of `WALK_ROWS` entries, so few are held at
 * a time.
 *
 * A source that fails ahead of its turn is asked again on it, where the
 * failure is the copy's to report.
 *
 * `walker` gives the listing and the stat of one walk, a pair for each; `look`
 * stats a source, following it; `guard` lets a source's mount refuse its tree;
 * a walk skips the namespace's `links`; and `rootOf` is the mount serving a
 * path, undefined where one serves every source. Mirrors Python's
 * `SourceTrees`.
 */
class SourceTrees {
  private readonly kinds = new Map<PathSpec, Awaited<ReturnType<typeof sourceKind>>>()
  private readonly walked = new Map<PathSpec, [{ path: string; kind: FileType }[], string[]]>()
  private readonly named = new Set<PathSpec>()
  private readonly at: ReadonlyMap<PathSpec, number>
  private room = 1

  constructor(
    private readonly walker: () => readonly [ReaddirFn, StatFn],
    private readonly look: StatFn,
    private readonly guard: (src: PathSpec) => Promise<void>,
    private readonly links: LinkView | undefined,
    private readonly ahead: readonly PathSpec[],
    private readonly concurrentReads: ((path: string) => number) | undefined,
    private readonly rootOf: MountRoot | undefined,
  ) {
    this.at = new Map(ahead.map((src, at) => [src, at]))
  }

  /** What a source is (`sourceKind`), or why it is nothing. */
  async kind(src: PathSpec): ReturnType<typeof sourceKind> {
    const known = this.kinds.get(src)
    this.kinds.delete(src)
    return known ?? sourceKind(this.look, src)
  }

  /**
   * Let a source's mount refuse its tree before the copy touches the
   * destination. One no copy on the line can change is walked at once, beside
   * the next of them, which a refusal stops.
   */
  async admit(src: PathSpec, kind: FileType | null): Promise<void> {
    if (this.walked.has(src)) return
    const batch = this.after(src)
    if (batch.length === 0) return this.guard(src)
    const limiter = new ConcurrencyLimiter(Math.floor(this.concurrentReads?.(src.virtual) ?? 1))
    const stop = new AbortController()
    const early = batch.map((each) => this.early(each, limiter, stop.signal))
    try {
      await this.walkAdmitted(src, kind, limiter)
    } catch (err) {
      stop.abort()
      throw err
    }
    await Promise.all(early)
    const large = [src, ...batch].some(
      (each) => (this.walked.get(each)?.[0].length ?? 0) >= WALK_ROWS,
    )
    this.room = large ? 1 : 2 * this.room
  }

  /**
   * An admitted source's tree (`walk`), and the files of the trees walked ahead
   * with it, in the order the copy reads them; null for one whose own files an
   * earlier source's answer named.
   */
  async entries(
    src: PathSpec,
    kind: FileType | null,
    errors: string[],
  ): Promise<[{ path: string; kind: FileType }[], PathSpec[] | null]> {
    const held = this.walked.get(src)
    this.walked.delete(src)
    const tree = held?.[0] ?? (await this.walk(src, kind, errors))
    for (const error of held?.[1] ?? []) errors.push(error)
    if (this.named.has(src)) return [tree, null]
    const place = (each: PathSpec): number => this.at.get(each) ?? 0
    const after = [...this.walked]
      .filter(([each]) => !this.named.has(each))
      .sort(([a], [b]) => place(a) - place(b))
    const files: PathSpec[] = []
    for (const [each, [entries]] of after) {
      this.named.add(each)
      for (const file of filesOf(each, entries)) files.push(file)
    }
    return [tree, files]
  }

  /** The sources walked ahead with this one, all on its mount. */
  private after(src: PathSpec): readonly PathSpec[] {
    const at = this.at.get(src)
    if (at === undefined || this.concurrentReads === undefined) return []
    const most = Math.min(this.room, Math.floor(this.concurrentReads(src.virtual)) - 1)
    const batch = this.ahead.slice(at + 1, at + 1 + Math.max(0, most))
    const { rootOf } = this
    if (rootOf === undefined) return batch
    const root = rootOf(src.virtual)
    const other = batch.findIndex((each) => rootOf(each.virtual) !== root)
    return other < 0 ? batch : batch.slice(0, other)
  }

  /** One source's tree, listed under `limiter` beside the walks it runs with,
   * no further once `stop` has fired. */
  private walk(
    src: PathSpec,
    kind: FileType | null,
    errors: string[],
    limiter?: ConcurrencyLimiter,
    stop?: AbortSignal,
  ): Promise<{ path: string; kind: FileType }[]> {
    const [readdir, stat] = this.walker()
    const listed: ReaddirFn = async (path) => {
      const release = await limiter?.acquire()
      try {
        stop?.throwIfAborted()
        return await readdir(path)
      } finally {
        release?.()
      }
    }
    return walk(
      listed,
      (path) => {
        stop?.throwIfAborted()
        return stat(path)
      },
      src,
      'cp',
      errors,
      this.links,
      this.concurrentReads,
      kind ?? undefined,
    )
  }

  /** Hold a source's tree, once its mount has let it be walked. */
  private async walkAdmitted(
    src: PathSpec,
    kind: FileType | null,
    limiter: ConcurrencyLimiter,
    stop?: AbortSignal,
  ): Promise<void> {
    await this.guard(src)
    stop?.throwIfAborted()
    const errors: string[] = []
    const tree = await this.walk(src, kind, errors, limiter, stop)
    this.walked.set(src, [tree, errors])
  }

  /** Walk a source ahead of its turn, where it is a tree. */
  private async early(
    src: PathSpec,
    limiter: ConcurrencyLimiter,
    stop: AbortSignal,
  ): Promise<void> {
    try {
      const found = await this.kind(src)
      this.kinds.set(src, found)
      stop.throwIfAborted()
      if (found.kind === FileType.DIRECTORY) await this.walkAdmitted(src, found.kind, limiter, stop)
    } catch (err) {
      logger.debug?.(`${src.virtual} is not walked ahead: ${String(err)}`)
    }
  }
}

/** The files among a walked tree's entries, in the order they are copied.
 * Mirrors Python's files_of. */
export function filesOf(
  root: PathSpec,
  entries: readonly { path: string; kind: FileType }[],
): PathSpec[] {
  return entries
    .filter(({ kind }) => kind !== FileType.DIRECTORY)
    .map(({ path }) => descendantPath(root, path))
}

// Copy a walked source tree entry by entry with GNU per-entry errors: the
// shared primitive-transfer loop of cp and mv. A directory that cannot be
// made, or whose name a non-directory holds that no backup moves aside,
// leaves its own tree out; a failed read or write is reported; either way the
// remaining entries still copy, like GNU cp/mv on a cross-device transfer.
// Every error line carries fsStrerror, so a backend missing the needed op
// reports `Operation not supported` instead of aborting the command. A FIFO
// or device is GNU's failed recreate (specialFileError), never read. `policy`
// applies -n/--update/--backup per file entry, like GNU during a recursive
// merge (null overwrites unconditionally); `lines` is an optional per-entry
// sink, a file's line written before its create; `rootBackup` is the backup
// the caller made of the target, which the source's own line notes. Returns
// whether every entry landed.
export async function copyEntries(
  cmdName: string,
  strategy: PrimitiveCopy | PrimitiveMove,
  stat: StatFn,
  src: PathSpec,
  target: PathSpec,
  entries: { path: string; kind: FileType }[],
  errors: string[],
  opts: {
    policy?: TransferPolicy
    lines?: string[] | undefined
    copies?: TransferLinks | undefined
    rootBackup?: PathSpec | null
    blocked?: string[]
    // Sets each copy's kept attributes.
    keeper?: Keeper | null
    // Under --remove-destination, what removes a file standing at an entry's
    // destination first.
    removeFirst?: ((path: PathSpec) => Promise<void>) | null
    // Under -f, what removes a file at an entry's destination the copy may
    // not open (transferFile).
    removeRefused?: ((path: PathSpec) => Promise<void>) | null
    // Under --attributes-only, what moves a destination aside for its backup.
    aside?: NativeMove | null
    // What follows each copied file's verbose line, --debug's report.
    copiedLines?: readonly string[]
    // Refuses a file whose -l link would leave its mount, true when it did
    // (hardLinkRefused).
    refuseLink?: ((src: PathSpec, dst: PathSpec) => Promise<boolean>) | null
    // Under --reflink=always, what refuses each file in place of copying it
    // (refuseClone).
    clone?: ((src: PathSpec, dst: PathSpec) => Promise<void>) | null
  } = {},
): Promise<boolean> {
  const srcBase = rstripSlash(src.virtual)
  const dstBase = rstripSlash(target.virtual)
  let copiedAll = true
  const blocked = opts.blocked ?? []
  const made = new Set<string>()
  const entryPolicy: TransferPolicy = opts.policy ?? {
    cmdName,
    noClobber: false,
    update: null,
    backup: null,
    suffix: DEFAULT_BACKUP_SUFFIX,
  }
  for (const { path: entry, kind } of entries) {
    if (blocked.some((root) => within(entry, root))) continue
    const entrySpec = descendantPath(src, entry)
    const entryDstSpec = descendantPath(target, dstBase + entry.slice(srcBase.length))
    if (kind === FileType.DIRECTORY) {
      try {
        const { exists, isDir } = await entryKind(stat, entryDstSpec)
        if (isDir) {
          opts.keeper?.dirs.push([entrySpec, entryDstSpec])
          continue
        }
        const free =
          !exists ||
          (await clearForDirectory(
            entryPolicy,
            opts.copies,
            stat,
            entrySpec,
            entryDstSpec,
            errors,
            opts.lines,
          )) !== null
        if (free) {
          await strategy.mkdir(entryDstSpec)
          made.add(entryDstSpec.virtual)
          await opts.keeper?.madeDir(entrySpec, entryDstSpec)
          opts.lines?.push(
            cmdName === 'mv'
              ? `created directory '${entryDstSpec.rawPath}'`
              : `'${entrySpec.rawPath}' -> '${entryDstSpec.rawPath}'`,
          )
          continue
        }
      } catch (err) {
        if (!isFsError(err)) throw err
        errors.push(
          `${cmdName}: cannot create directory '${entryDstSpec.rawPath}': ${String(fsStrerror(err))}`,
        )
      }
      copiedAll = false
      blocked.push(entry)
      continue
    }
    const link = opts.copies?.links.statAt(entry)
    if (opts.copies !== undefined && link != null) {
      const errorCount = errors.length
      const raw = link.extra[LINK_TARGET_KEY]
      await makeLink(
        opts.copies,
        entrySpec,
        entryDstSpec,
        typeof raw === 'string' ? raw : '',
        entryPolicy,
        errors,
        opts.lines,
        opts.refuseLink ?? null,
      )
      if (errors.length > errorCount) copiedAll = false
      continue
    }
    if (cmdName === 'cp' && entrySpec.virtual === entryDstSpec.virtual) {
      // A followed link that leads to its own destination is one file: -n
      // and --update=none[-fail] deal with the name first, a file is its own
      // hard link already, and nothing else may touch it (coreutils 9.7).
      const errorCount = errors.length
      const gate = opts.policy
      if (
        gate !== undefined &&
        (gate.noClobber || gate.update === 'none' || gate.update === 'none-fail')
      ) {
        await overwriteGate(gate, stat, entrySpec, entryDstSpec, errors)
      } else if (opts.refuseLink == null) {
        errors.push(sameFileError('cp', entrySpec, entryDstSpec))
      }
      if (errors.length > errorCount) copiedAll = false
      continue
    }
    const frees =
      (opts.removeFirst ?? null) !== null ||
      (opts.policy !== undefined && backupDisplaces(opts.policy.backup))
    const standing =
      cmdName === 'cp'
        ? await linkInTheWay(
            opts.copies,
            entrySpec,
            entryDstSpec,
            opts.refuseLink != null || frees,
            opts.lines,
          )
        : null
    if (standing !== null) {
      errors.push(standing)
      copiedAll = false
      continue
    }
    const errorCount = errors.length
    if (
      opts.policy !== undefined &&
      !(await overwriteGate(
        opts.policy,
        stat,
        entrySpec,
        entryDstSpec,
        errors,
        'unlink' in strategy ? undefined : opts.copies,
      ))
    ) {
      if (errors.length > errorCount) copiedAll = false
      continue
    }
    if (
      entry !== src.virtual &&
      !made.has(parent(entryDstSpec.virtual)) &&
      (await holdsDirectory(stat, entryDstSpec))
    ) {
      errors.push(ontoDirectory(cmdName, entrySpec, entryDstSpec, opts.policy?.backup ?? null))
      copiedAll = false
      continue
    }
    const refusal = specialFileError(cmdName, kind, entryDstSpec)
    if (refusal !== null) {
      opts.lines?.push(transferLine(entrySpec, entryDstSpec, null, cmdName))
      errors.push(refusal)
      copiedAll = false
      continue
    }
    if (opts.refuseLink != null && (await opts.refuseLink(entrySpec, entryDstSpec))) {
      copiedAll = false
      continue
    }
    if (opts.clone != null) {
      await opts.clone(entrySpec, entryDstSpec)
      copiedAll = false
      continue
    }
    let backup: PathSpec | null = entry === src.virtual ? (opts.rootBackup ?? null) : null
    if (opts.policy !== undefined) {
      const made = await makeBackup(
        opts.policy,
        (cmdName === 'cp' ? linkMover(opts.copies, entryDstSpec) : null) ?? opts.aside ?? strategy,
        stat,
        strategy.readdir,
        entryDstSpec,
        errors,
        opts.copies,
        entrySpec,
      )
      if (!made.ok) {
        copiedAll = false
        continue
      }
      backup = made.backup
    }
    const removeFirst = opts.removeFirst ?? null
    if (
      removeFirst !== null &&
      !(await removedFirst(removeFirst, stat, entryDstSpec, errors, opts.lines))
    ) {
      copiedAll = false
      continue
    }
    opts.lines?.push(transferLine(entrySpec, entryDstSpec, backup, cmdName))
    await opts.keeper?.prepare(entrySpec, entryDstSpec)
    if (
      !(await transferFile(
        strategy,
        entrySpec,
        entryDstSpec,
        cmdName,
        errors,
        opts.removeRefused ?? null,
      ))
    ) {
      copiedAll = false
      continue
    }
    opts.lines?.push(...(opts.copiedLines ?? []))
    await opts.keeper?.copied(entrySpec, entryDstSpec)
  }
  return copiedAll
}

// cp's line for a file --reflink=always could not clone. Mirrors Python's
// clone_failed.
function cloneFailed(src: PathSpec, dst: PathSpec, why: 'EXDEV' | 'ENOTSUP'): string {
  return `cp: failed to clone '${dst.rawPath}' from '${src.rawPath}': ${posixPhrase(why)}`
}

// Whether a file opens for reading, as cp opens its source before it touches
// the destination; one that does not is that file's failure, in cp's words.
// Mirrors Python's source_opens.
async function sourceOpens(
  copies: TransferLinks,
  src: PathSpec,
  errors: string[],
): Promise<boolean> {
  if (isStdin(src, false)) return true
  let data: ByteSource
  try {
    data = await primeStream(copies.relay.read(src))
  } catch (err) {
    if (!isFsError(err)) throw err
    errors.push(`cp: cannot open '${src.rawPath}' for reading: ${String(fsStrerror(err))}`)
    return false
  }
  await closeQuietly(data)
  return true
}

/**
 * Refuse a file --reflink=always wants cloned, leaving what cp leaves once
 * the clone fails (coreutils 9.7). A backup cp made is put back, so what
 * stood at the destination stays, and -v names both moves. Under
 * --remove-destination it is removed, a link standing there itself, and
 * nothing takes its place. cp then opens the source, and one that does not
 * open is the failure it names, with the destination as those steps left it.
 * Otherwise a file standing there is left empty, as
 * cp's open leaves it; one the mount will not open is that file's failure,
 * which -f removes instead. No mount clones a file, and one on another mount,
 * a followed link's included, is EXDEV. Mirrors Python's refuse_clone.
 */
async function refuseClone(
  deviceOf: ((path: string) => string) | null,
  policy: TransferPolicy,
  stat: StatFn,
  readdir: ReaddirFn | undefined,
  dispatch: DispatchFn | undefined,
  unlink: ((path: PathSpec) => Promise<void>) | null,
  removeRefused: ((path: PathSpec) => Promise<void>) | null,
  copies: TransferLinks | undefined,
  errors: string[],
  lines: string[] | undefined,
  src: PathSpec,
  target: PathSpec,
): Promise<void> {
  const stands = (await pathExists(stat, target)) || copies?.links.statAt(target.virtual) != null
  let backup: PathSpec | null = null
  if (policy.backup !== null && stands) {
    try {
      backup = await backupTarget(
        copies?.relay.readdir ?? readdir,
        target,
        policy.backup,
        policy.suffix,
      )
    } catch (err) {
      if (!isFsError(err)) throw err
      errors.push(`cp: cannot backup '${target.rawPath}': ${String(fsStrerror(err))}`)
      return
    }
  }
  if (backup !== null) {
    lines?.push(transferLine(src, target, backup))
    lines?.push(`'${backup.rawPath}' -> '${target.rawPath}' (unbackup)`)
  } else {
    if (unlink !== null && !(await removedFirst(unlink, stat, target, errors, lines))) return
    lines?.push(transferLine(src, target, null))
  }
  if (copies !== undefined && !(await sourceOpens(copies, src, errors))) return
  if (backup === null && unlink === null && dispatch !== undefined && stands) {
    try {
      await dispatch('write', target, [new Uint8Array()])
    } catch (err) {
      if (!isFsError(err)) throw err
      const said = [copyFailed('cp', src, target, err)]
      if (!(await removedForRetry(removeRefused, target, err, 'cp', errors, said))) return
    }
  }
  const owns = copies?.owns
  const crosses =
    deviceOf !== null
      ? deviceOf(src.virtual) !== deviceOf(target.virtual)
      : owns !== undefined && owns(src.virtual) !== owns(target.virtual)
  errors.push(cloneFailed(src, target, crosses ? 'EXDEV' : 'ENOTSUP'))
}

/**
 * GNU's line for a file copy that failed: the source's open when the error
 * names the source, else the destination's create. Mirrors Python's
 * copy_failed.
 */
function copyFailed(cmdName: string, src: PathSpec, dst: PathSpec, err: unknown): string {
  if ((err as { virtualPath?: unknown }).virtualPath === src.virtual) {
    return `${cmdName}: cannot open '${src.rawPath}' for reading: ${String(fsStrerror(err))}`
  }
  return `${cmdName}: cannot create regular file '${dst.rawPath}': ${String(fsStrerror(err))}`
}

/**
 * Copy one file between the strategy's mounts, reporting a failure in GNU's
 * words; false when it failed. Under -f a file at `dst` the copy may not open
 * is removed (`removeRefused`) and the copy tried once more, as GNU does; a file it
 * cannot remove is named so, and with nothing there the refusal stands.
 * Mirrors Python's transfer_file.
 */
export async function transferFile(
  strategy: PrimitiveCopy | PrimitiveMove,
  src: PathSpec,
  dst: PathSpec,
  cmdName: string,
  errors: string[],
  removeRefused: ((path: PathSpec) => Promise<void>) | null = null,
): Promise<boolean> {
  // Standard input reads once, so the second try is given again what the
  // first took of it and reads on from there.
  const spool = removeRefused !== null && isStdin(src, false) ? new ByteSpool() : null
  const live = spool === null ? null : strategy.read(src)[Symbol.asyncIterator]()
  const tried =
    spool === null || live === null ? strategy : { ...strategy, read: () => held(spool, live) }
  const said: string[] = []
  try {
    const [landed, refused] = await transferOnce(tried, src, dst, cmdName, said)
    if (landed) return true
    if (!(await removedForRetry(removeRefused, dst, refused, cmdName, errors, said))) return false
    return await transferFile(tried, src, dst, cmdName, errors)
  } finally {
    await live?.return?.()
    await spool?.close()
  }
}

/** What an earlier read took of `live`, then `live` from where that read
 * left it. Each piece is kept in `spool` as it is handed on, so the source is
 * read as it arrives, and once: a read that stops leaves `live` open for the
 * next, which a `for await` over it would close. Mirrors Python's _held. */
async function* held(
  spool: ByteSpool,
  live: AsyncIterator<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  yield* spool.stream()
  for (;;) {
    const next = await live.next()
    if (next.done === true) return
    await spool.append(next.value)
    yield next.value
  }
}

/**
 * Whether -f removed a file at `dst` the copy was refused, so the copy goes
 * again; otherwise the failure is reported: the copy's own lines, or GNU's
 * `cannot remove` when the file stays. Mirrors Python's _removed_for_retry.
 */
async function removedForRetry(
  removeRefused: ((path: PathSpec) => Promise<void>) | null,
  dst: PathSpec,
  refused: unknown,
  cmdName: string,
  errors: string[],
  said: readonly string[],
): Promise<boolean> {
  const why = refused === null ? null : classify(refused)
  if (removeRefused === null || (why !== 'EACCES' && why !== 'EPERM')) {
    errors.push(...said)
    return false
  }
  try {
    await removeRefused(dst)
  } catch (err) {
    if (!isFsError(err)) throw err
    if (isEnoent(err)) errors.push(...said)
    else errors.push(`${cmdName}: cannot remove '${dst.rawPath}': ${String(fsStrerror(err))}`)
    return false
  }
  return true
}

/**
 * One try at copying a file between the strategy's mounts: whether it landed,
 * and the refusal of the destination when that is why not. A store-to-store
 * copy goes first where the strategy has one: the destination's store copies
 * from the source's without the bytes passing through mirage. EXDEV from it
 * says the stores cannot, as ENOTSUP does from a store with no copy of its
 * own, and a declined walk says a hide or rule wants the copy made by parts;
 * either way the bytes move through a read and a write, the file
 * materialized in between. Mirrors Python's _transfer_once.
 */
async function transferOnce(
  strategy: PrimitiveCopy | PrimitiveMove,
  src: PathSpec,
  dst: PathSpec,
  cmdName: string,
  errors: string[],
): Promise<[boolean, unknown]> {
  if (strategy.copy !== undefined) {
    try {
      await strategy.copy(src, dst)
      return [true, null]
    } catch (err) {
      const cannot = classify(err) === 'EXDEV' || classify(err) === 'ENOTSUP'
      if ((err as Partial<WalkDeclinedError>).declined !== true && !cannot) {
        if (!isFsError(err)) throw err
        errors.push(copyFailed(cmdName, src, dst, err))
        const theirs = (err as { virtualPath?: string }).virtualPath === src.virtual
        return [false, theirs ? null : err]
      }
    }
  }
  return copying(async (): Promise<[boolean, unknown]> => {
    let data: ByteSource
    const reading = { failed: false }
    try {
      data = await primeStream(strategy.read(src), () => {
        reading.failed = true
      })
    } catch (err) {
      if (!isFsError(err)) throw err
      errors.push(
        `${cmdName}: cannot open '${src.rawPath}' for reading: ${String(fsStrerror(err))}`,
      )
      return [false, null]
    }
    try {
      await strategy.write(dst, data)
    } catch (err) {
      if (!isFsError(err)) throw err
      errors.push(
        reading.failed
          ? `${cmdName}: error reading '${src.rawPath}': ${String(fsStrerror(err))}`
          : copyFailed(cmdName, src, dst, err),
      )
      return [false, reading.failed ? null : err]
    } finally {
      await closeQuietly(data)
    }
    return [true, null]
  })
}

/**
 * A source's bytes, standard input's for one naming it, as open(2) of its
 * link opens what the descriptor has open. Mirrors Python's _attached_read.
 */
function attachedRead(
  read: ReadStreamFn,
  stdin: ByteSource | null,
  path: PathSpec,
): AsyncIterable<Uint8Array> {
  if (!isStdin(path, false)) return read(path)
  return stdinByName(stdin, path) ?? resolveSource(stdin)
}

// Copy sources to a destination, fanning out into a directory. NativeCopy
// uses backend copy/find operations for an efficient same-store copy.
// PrimitiveCopy handles cross-mount copies by walking via readdir/stat and
// applying mkdir or write(read(...)) to each entry. --update/--backup
// force the per-entry native loop (a whole-tree dirCopy cannot honor
// per-file decisions).
export async function cpGeneric(
  paths: PathSpec[],
  stat: StatFn,
  strategy: CopyStrategy,
  flags: CpFlags,
  backendKey?: (path: PathSpec) => string,
  readdir?: ReaddirFn,
  // The link standing at the name a destination was typed as, its own row,
  // null where none stands (the router has followed the operand by the time
  // cp runs); undefined outside a workspace. Mirrors Python's link_at.
  linkAt?: (path: PathSpec) => FileStat | null,
  // The namespace's links and the dispatcher that makes them, so a link is copied
  // as a link where the policy says to; undefined outside a workspace, where
  // no link can stand.
  copies?: TransferLinks,
  // Where -i reads its answers.
  stdin?: ByteSource | null,
  // The command's dispatcher, which lets a source's mount refuse a tree
  // copied file by file; undefined outside a workspace.
  dispatch?: DispatchFn,
  // The session's creation mask, which a new copy's mode is under; the live
  // session's when undefined.
  umask?: number,
  // The working directory a typed --parents prefix resolves against.
  cwd = '/',
  // The mount a path lives on, which a -l link cannot leave; undefined where
  // one mount holds every path.
  deviceOf?: (path: string) => string,
  // Whether a source's mount copies it to its target by itself, so nothing
  // reads it; undefined where every source may be read.
  duplicates?: (src: PathSpec, target: PathSpec) => boolean,
  // Told the files a copy that skips none is about to read, in order.
  reads?: (files: readonly PathSpec[]) => void,
  // How many folders the mount serving a path lists at once, and how many
  // sources it is asked for together.
  concurrentReads?: (path: string) => number,
  // The mount serving a path; undefined where one serves every source.
  rootOf?: MountRoot,
  // The listing and the stat one walk of a source's tree takes
  // (`subtreeWalk`); undefined walks with the strategy's own.
  walker?: () => readonly [ReaddirFn, StatFn],
  answers?: (path: string, name: string) => boolean,
): Promise<[ByteSource | null, IOResult]> {
  const keyOf = backendKey ?? backendKeyDefault
  let sources: PathSpec[]
  let dst: PathSpec
  try {
    ;[sources, dst] = splitOperands('cp', paths, flags.targetDir, flags.noTargetDir)
  } catch (refused) {
    if (!(refused instanceof UsageError)) throw refused
    throw after(flags.warnings, refused)
  }
  if (
    isPrimitiveCopy(strategy) &&
    flags.dereference !== 'never' &&
    sources.some((src) => isStdin(src, false))
  ) {
    // A source naming standard input copies what the descriptor has open,
    // its bytes read off the descriptor, never store to store.
    const attached = stdin ?? null
    const backendRead = strategy.read
    stat = attachedStat(stat, attached)
    strategy = {
      write: strategy.write,
      mkdir: strategy.mkdir,
      readdir: strategy.readdir,
      read: (path) => attachedRead(backendRead, attached, path),
    }
  }
  const following = destStat(stat, copies)
  let dstIsDir: boolean
  let dstExists: boolean
  let dstErr: FsCondition | null = null
  if (flags.targetDir !== null) {
    const err = await targetDirError('cp', following, dst)
    if (err !== null) {
      return [null, new IOResult({ stderr: stderrOf([...flags.warnings, err]), exitCode: 1 })]
    }
    dstIsDir = true
    dstExists = true
  } else if (flags.noTargetDir) {
    dstIsDir = false
    dstExists = true
  } else {
    const probe = await destKind(following, dst)
    dstExists = probe.exists
    dstIsDir = probe.isDir
    dstErr = probe.condition
  }
  if (flags.parents && !dstIsDir) {
    return [
      null,
      new IOResult({
        stderr: stderrOf([
          ...flags.warnings,
          'cp: with --parents, the destination must be a directory',
          usageHint('cp'),
        ]),
        exitCode: 1,
      }),
    ]
  }
  let versionReaddir = readdir
  if (versionReaddir === undefined && isPrimitiveCopy(strategy)) {
    versionReaddir = strategy.readdir
  }
  if (
    !isPrimitiveCopy(strategy) ||
    flags.noClobber ||
    flags.interactive ||
    updateGates(flags.update) ||
    flags.link !== null ||
    flags.attributesOnly ||
    flags.reflink === 'always'
  )
    reads = undefined
  const kept = new Set(
    [...flags.preserve].filter((word) =>
      ['mode', 'ownership', 'timestamps', 'xattr'].includes(word),
    ),
  )
  const keeper =
    dispatch !== undefined
      ? new Keeper(kept, stat, dispatch, umask ?? sessionUmask(), flags.defaultMode)
      : null
  const cloning = flags.reflink === 'always' && !flags.attributesOnly && flags.link === null
  if (flags.attributesOnly && dispatch !== undefined) {
    strategy = attributesOnly(strategy, stat, dispatch)
    // What the relay copies where a link leads off the copy's mount moves no
    // bytes either; a backup still copies them.
    if (copies !== undefined) {
      copies = {
        ...copies,
        content: attributesOnly(copies.relay, copies.relayStat, dispatch),
      }
    }
  }
  // A backup under --attributes-only renames the destination aside, so the
  // copy then makes a new empty file: copying it would go
  // through the strategy, which moves no bytes.
  const aside: NativeMove | null =
    flags.attributesOnly && copies !== undefined
      ? { rename: (a: PathSpec, b: PathSpec) => renameLink(copies, a, b) }
      : null
  const unlink =
    flags.removeDestination && dispatch !== undefined
      ? (path: PathSpec) => unlinked(dispatch, path)
      : null
  const errors: string[] = [...flags.warnings]
  const accepted: string[] = []
  const policy: TransferPolicy = {
    cmdName: 'cp',
    noClobber: flags.noClobber,
    update: flags.update,
    backup: flags.backup,
    suffix: flags.suffix,
    ask: flags.interactive ? prompter('cp', stdin ?? null, errors, accepted) : null,
    rename: dispatch !== undefined ? (src, dst) => renamed(dispatch, src, dst) : null,
  }
  const perEntryNative =
    flags.noClobber ||
    flags.interactive ||
    updateGates(flags.update) ||
    backupDisplaces(flags.backup) ||
    keeper?.perEntry === true ||
    unlink !== null ||
    cloning
  const lines: string[] = []
  const removeRefused =
    flags.force && dispatch !== undefined
      ? (path: PathSpec) => forced(dispatch, flags.verbose ? lines : undefined, path)
      : null
  const refuseLink =
    flags.link === 'hard'
      ? (src: PathSpec, dst: PathSpec): Promise<boolean> =>
          hardLinkRefused(
            flags,
            deviceOf ?? null,
            stat,
            unlink,
            dispatch !== undefined ? (path: PathSpec) => unlinked(dispatch, path) : null,
            errors,
            flags.verbose ? lines : undefined,
            src,
            dst,
          )
      : null
  const clone = cloning
    ? (src: PathSpec, dst: PathSpec): Promise<void> =>
        refuseClone(
          deviceOf ?? null,
          policy,
          stat,
          versionReaddir,
          dispatch,
          unlink,
          removeRefused,
          copies,
          errors,
          flags.verbose ? lines : undefined,
          src,
          dst,
        )
    : null
  let warned = flags.warnings.length
  // Where each source's first copy went, by source and by link name.
  const firstCopy = new Map<string, PathSpec>()
  const firstLink = new Map<string, PathSpec>()
  const created = new Set<string>()
  const guardsCreated = !(
    flags.noClobber ||
    updateGates(flags.update) ||
    flags.backup === 'numbered'
  )
  let pairs: [PathSpec, PathSpec][]
  try {
    pairs = flags.parents
      ? parentedTargets(sources, dst)
      : copyTargets(sources, dst, dstIsDir, dstExists, dstErr, '.')
  } catch (err) {
    if (!isFsError(err) || flags.warnings.length === 0) throw err
    // What the options earned comes before the target's refusal.
    const said = `cp: ${errorVirtualPath(err)}: ${String(fsStrerror(err))}`
    return [null, new IOResult({ stderr: stderrOf([...flags.warnings, said]), exitCode: 1 })]
  }
  if (!flags.recursive)
    reads?.(
      pairs
        .filter(
          ([src, target]) => keyOf(src) !== keyOf(target) && duplicates?.(src, target) !== true,
        )
        .map(([src]) => src),
    )
  // A copy made earlier on the line may land on a later source, so that one is
  // asked for in its turn. A backup and --parents make names besides the
  // targets, so under them every source is.
  const [together, whole] =
    flags.parents || backupDisplaces(flags.backup)
      ? [[], []]
      : apartSources(pairs, copies?.links, keyOf)
  const look = destStat(
    new SiblingReads(concurrentReads).stats(stat, together, null, rootOf),
    copies,
  )
  const ownWalk = (): readonly [ReaddirFn, StatFn] => {
    if (!isPrimitiveCopy(strategy)) throw new TypeError('cp: only a copy file by file walks')
    return [strategy.readdir, stat]
  }
  // Ask a mount's own walk guard in operand order before starting any
  // later walk. On other mounts the dispatcher's walk-limit checks
  // themselves list the trees, and can run together.
  const ahead =
    flags.recursive && isPrimitiveCopy(strategy)
      ? whole.filter(
          (src) => dispatch === undefined || answers?.(src.virtual, 'before_full_walk') === false,
        )
      : []
  const trees = new SourceTrees(
    walker ?? ownWalk,
    look,
    (src) => beforeFullWalk(dispatch, src, 'cp'),
    copies?.links,
    ahead,
    concurrentReads,
    rootOf,
  )
  for (const [src, dest] of pairs) {
    let target = dest
    // /dev/stdin is Linux's link to the descriptor, which no store holds, so
    // the policy copies it as it does a namespace link.
    const link =
      copies !== undefined && flags.dereference === 'never'
        ? (typedLink(copies.links, src, copies.cwd) ?? stdinLink(src, stdin ?? null))
        : null
    if (copies !== undefined && link !== null) {
      // The router followed the operand, but the policy copies the link
      // itself, whatever it leads to (coreutils 9.7). Onto a destination that
      // is no directory the link replaces the name as typed, never what a link
      // standing there leads to.
      const named = resolvePath(src.rawPath || src.virtual, copies.cwd)
      const landing =
        target !== dst ? target.virtual : resolvePath(dst.rawPath || dst.virtual, copies.cwd)
      if (named === landing) {
        errors.push(sameFileError('cp', src, target))
        continue
      }
      const repeat = repeatedSource(firstLink.get(named), src, target, false, flags, keyOf)
      if (repeat !== null) {
        errors.push(repeat[0])
        if (repeat[1]) warned += 1
        continue
      }
      if (!firstLink.has(named)) firstLink.set(named, target)
      if (guardsCreated && created.has(keyOf(target))) {
        if (policy.ask && !(await policy.ask(target))) continue
        errors.push(justCreatedError('cp', src, target))
        continue
      }
      const raw = link.extra[LINK_TARGET_KEY]
      const text = typeof raw === 'string' ? raw : ''
      const made = await makeLink(
        copies,
        respelled(PathSpec.fromStrPath(named), src.rawPath),
        respelled(PathSpec.fromStrPath(landing), target.rawPath),
        text,
        policy,
        errors,
        flags.verbose ? lines : undefined,
        refuseLink,
      )
      if (made) created.add(keyOf(target))
      continue
    }
    const { kind: srcKind, condition: srcErr } = await trees.kind(src)
    if (srcErr !== null) {
      errors.push(`cp: cannot stat '${src.rawPath}': ${posixPhrase(srcErr)}`)
      continue
    }
    const srcIsDir = srcKind === FileType.DIRECTORY
    if (srcIsDir && !flags.recursive) {
      errors.push(`cp: -r not specified; omitting directory '${src.rawPath}'`)
      continue
    }
    if (
      flags.parents &&
      !(await madeParents(
        strategy,
        stat,
        src,
        dst,
        cwd,
        errors,
        flags.verbose ? lines : undefined,
        keeper,
      ))
    ) {
      continue
    }
    if (flags.noTargetDir && !srcIsDir && target.walkError !== null && target.rawPath === '') {
      // Under -T, GNU stats an empty destination as the directory it is
      // typed in, which a file cannot overwrite (coreutils 9.7). A
      // directory source it merges into the working directory; mirage
      // refuses that at the create, since reading the empty name as the
      // working directory is what `walkError` is for.
      errors.push(typeMismatchError('cp', src, target, false))
      continue
    }
    if (flags.link !== null && copies !== undefined && !srcIsDir) {
      // A link or a hard link is made at the name, so a link standing there
      // is a taken name rather than what it leads to.
      target = linkName(copies, target) ?? target
    }
    // The router followed the destination operand, but a name
    // appended inside a directory can itself link back to the source.
    const sameFile =
      keyOf(src) === keyOf(target) ||
      (target !== dst &&
        !srcIsDir &&
        flags.link === null &&
        copies !== undefined &&
        copies.links.statAt(target.virtual) !== null &&
        followedTarget(target, copies.links.resolve) === src.virtual)
    if (
      sameFile &&
      !(
        copies !== undefined &&
        (backupDisplaces(flags.backup) || unlink !== null) &&
        linkName(copies, target) !== null
      )
    ) {
      // A file is already its own hard link (coreutils 9.7: `cp -l f f` says
      // nothing). A link to the source standing at the name is no such file
      // where a backup moves it aside or --remove-destination removes it: the
      // copy then lands there. -n and --update=none skip the name before it
      // is compared, and --update=none-fail refuses it.
      if (flags.noClobber || flags.update === 'none' || flags.update === 'none-fail') {
        await overwriteGate(policy, stat, src, target, errors)
      } else if (
        flags.force &&
        flags.backup !== null &&
        backupDisplaces(flags.backup) &&
        flags.link === null &&
        srcKind === FileType.FILE &&
        src.rawPath === target.rawPath &&
        target === dst
      ) {
        // The manual's special case: with --force and --backup, a regular file
        // named as its own destination is backed up, a copy, since the file
        // stays where it is. Only the name typed twice is: one reached
        // through a directory is the same file. --reflink=always wants that
        // copy cloned too.
        if (clone === null) {
          const made = await makeBackup(
            { ...policy, rename: null },
            strategy,
            stat,
            versionReaddir,
            src,
            errors,
            copies,
          )
          if (made.ok && made.backup !== null && flags.verbose) {
            lines.push(transferLine(src, made.backup, null))
          }
          continue
        }
        let kept: PathSpec | null
        try {
          kept = await backupTarget(
            copies?.relay.readdir ?? versionReaddir,
            src,
            flags.backup,
            flags.suffix,
          )
        } catch (err) {
          if (!isFsError(err)) throw err
          errors.push(`cp: cannot backup '${src.rawPath}': ${String(fsStrerror(err))}`)
          continue
        }
        if (kept !== null) {
          await refuseClone(
            deviceOf ?? null,
            { ...policy, backup: null },
            stat,
            versionReaddir,
            dispatch,
            null,
            removeRefused,
            copies,
            errors,
            flags.verbose ? lines : undefined,
            src,
            kept,
          )
        }
      } else if (flags.link !== 'hard' || srcIsDir) {
        errors.push(sameFileError('cp', src, target))
      }
      continue
    }
    // GNU copies a directory into its own subtree too: everything but the
    // new copy itself, before it says it could not (cp -r d d).
    const intoItself = flags.recursive && keyOf(target).startsWith(keyOf(src) + '/')
    if (flags.link === 'symbolic' && dispatch !== undefined) {
      const sink = flags.verbose ? lines : undefined
      if (srcIsDir && versionReaddir !== undefined) {
        await symlinkedTree(
          dispatch,
          stat,
          versionReaddir,
          src,
          target,
          flags,
          policy,
          copies,
          errors,
          sink,
        )
        if (intoItself) {
          errors.push(
            `cp: cannot copy a directory, '${src.rawPath}', into itself, '${target.rawPath}'`,
          )
        }
        continue
      }
      if (!srcIsDir) {
        await symlinked(dispatch, stat, src, target, flags, policy, copies, errors, sink)
        continue
      }
    }
    const probe =
      !flags.noTargetDir && target.virtual === dst.virtual
        ? { exists: dstExists, isDir: dstIsDir, condition: dstErr }
        : await destKind(following, target)
    const { exists: targetExists, isDir: targetIsDir } = probe
    let targetErr = probe.condition
    if (targetErr !== null && STAT_REFUSALS.has(targetErr)) {
      errors.push(`cp: cannot stat '${target.rawPath}': ${posixPhrase(targetErr)}`)
      continue
    }
    // The create fails on the absent parent before the slash matters, so a
    // chain verdict keeps its ENOENT (`cp f deep/missing/`).
    if (slashRefusesFile(target, targetExists, srcIsDir)) targetErr ??= 'ENOTDIR'
    if (targetErr !== null) {
      const noun = srcIsDir ? 'directory' : 'regular file'
      // GNU announces a file before the create this refuses; a directory's
      // line waits for its mkdir.
      if (flags.verbose && !srcIsDir) lines.push(transferLine(src, target, null))
      errors.push(`cp: cannot create ${noun} '${target.rawPath}': ${posixPhrase(targetErr)}`)
      continue
    }
    // A directory onto a non-directory is refused before any gate, unless a
    // backup moves the entry aside (below); a file a directory stands in the
    // way of waits for the gates (further below).
    const mismatch =
      srcIsDir && (copies === undefined || !backupDisplaces(flags.backup))
        ? overwriteTypeError('cp', src, srcIsDir, target, targetExists, targetIsDir)
        : null
    if (mismatch !== null) {
      errors.push(mismatch)
      continue
    }
    const displaced =
      copies !== undefined &&
      !srcIsDir &&
      (backupDisplaces(flags.backup) || unlink !== null) &&
      !targetExists
        ? linkName(copies, target)
        : null
    if (displaced !== null) {
      // A backup moves, and --remove-destination removes, a dangling link
      // itself, and the copy then lands at its name.
      target = displaced
    } else if (
      !targetExists &&
      flags.link !== 'hard' &&
      linkAt !== undefined &&
      linkAt(target) !== null
    ) {
      // A dangling link: the stat followed it to nothing, but the name is
      // taken. The reference will not create the file it points at (POSIX
      // would), and the link is a non-directory to a tree. A hard link meets
      // the taken name instead.
      if (srcIsDir) {
        errors.push(typeMismatchError('cp', src, target, true))
        continue
      }
      if (flags.verbose) lines.push(transferLine(src, target, null))
      errors.push(`cp: not writing through dangling symlink '${target.rawPath}'`)
      continue
    }
    const repeat = repeatedSource(firstCopy.get(keyOf(src)), src, target, srcIsDir, flags, keyOf)
    if (repeat !== null) {
      errors.push(repeat[0])
      if (repeat[1]) warned += 1
      continue
    }
    if (!firstCopy.has(keyOf(src))) firstCopy.set(keyOf(src), target)
    if (intoItself) {
      errors.push(`cp: cannot copy a directory, '${src.rawPath}', into itself, '${target.rawPath}'`)
    }
    if (flags.recursive && srcIsDir) {
      if (guardsCreated && created.has(keyOf(target))) {
        // As a file would be, but a directory is asked nothing.
        errors.push(justCreatedError('cp', src, target))
        continue
      }
      // A whole-tree copy reads nothing here; any other copy goes file by
      // file, so the source's mount is asked before the destination is
      // touched.
      const wholeTree =
        !isPrimitiveCopy(strategy) &&
        strategy.dirCopy !== undefined &&
        !perEntryNative &&
        !intoItself &&
        !targetExists
      if (!wholeTree) await trees.admit(src, srcKind)
      if (targetExists && !targetIsDir) {
        const freed = await clearForDirectory(
          policy,
          copies,
          stat,
          src,
          target,
          errors,
          flags.verbose ? lines : undefined,
        )
        if (freed === null) continue
        target = freed
      }
      const srcBase = rstripSlash(src.virtual)
      const dstBase = rstripSlash(target.virtual)
      if (isPrimitiveCopy(strategy)) {
        const [walked, nextFiles] = await trees.entries(src, srcKind, errors)
        const entries = intoItself
          ? walked.filter((entry) => !within(entry.path, target.virtual))
          : walked
        if (nextFiles !== null) reads?.([...filesOf(src, entries), ...nextFiles])
        const leftOut: string[] = []
        await copyEntries('cp', strategy, stat, src, target, entries, errors, {
          policy,
          lines: flags.verbose ? lines : undefined,
          copies,
          blocked: leftOut,
          keeper,
          removeFirst: unlink,
          aside,
          copiedLines: await debugLine(flags, strategy, stat, src),
          refuseLink,
          removeRefused,
          clone,
        })
        if (copies !== undefined) {
          await copyTreeLinks(
            copies,
            flags.dereference,
            src,
            target,
            errors,
            flags.verbose ? lines : undefined,
            policy,
            [],
            leftOut,
            refuseLink,
            keeper,
            clone,
          )
        }
        continue
      }
      // A whole-tree copy cannot honor a merge's per-entry rules (a Drive copy
      // adds a second entry of the same name, a Box one refuses the tree), so
      // only a fresh destination takes it.
      if (wholeTree && strategy.dirCopy !== undefined) {
        const tree = flags.verbose
          ? await treeLines(strategy, stat, src, target, srcBase, dstBase, flags)
          : []
        let copied = true
        try {
          await strategy.dirCopy(src, target)
        } catch (err) {
          if (classify(err) !== 'ENOTSUP') {
            const reason = fsStrerror(err)
            if (reason === null) throw err
            errors.push(
              (err as { virtualPath?: unknown }).virtualPath === src.virtual
                ? `cp: cannot open directory '${src.rawPath}': ${reason}`
                : `cp: cannot create directory '${target.rawPath}': ${reason}`,
            )
            continue
          }
          copied = false
        }
        if (copied) {
          for (const item of tree) lines.push(item)
          if (copies !== undefined) {
            await copyTreeLinks(
              copies,
              flags.dereference,
              src,
              target,
              errors,
              flags.verbose ? lines : undefined,
              policy,
              [],
              [],
              refuseLink,
              keeper,
            )
          }
          continue
        }
      }
      // Per-entry policy forfeits dirCopy, as does a tree copy the
      // dispatcher declines or the backend cannot make in one call, so the
      // tree's directories are recreated here: a files-only pass would drop
      // every directory that holds no files (GNU keeps them).
      if (wholeTree) await beforeFullWalk(dispatch, src, 'cp')
      // A directory the walk may not open is GNU's line; it is made at the
      // destination and the rest of the tree still copies.
      const unreadable: string[] = []
      const mirrored = await mirrorDirs(
        strategy,
        stat,
        src,
        target,
        srcBase,
        dstBase,
        errors,
        policy,
        copies,
        intoItself,
        flags.verbose ? lines : undefined,
        unreadable,
        keeper,
      )
      const files = await strategy.find(src, { type: 'f', unreadable })
      for (const root of new Set(unreadable)) {
        errors.push(
          `cp: cannot access '${spelledFrom(PathSpec.fromStrPath(root), src).rawPath}': ${posixPhrase('EACCES')}`,
        )
      }
      for (const entryMount of files) {
        if (intoItself && within(entryMount, dstBase)) continue
        if (mirrored.blocked.some((root) => within(entryMount, root))) continue
        const dstMount = dstBase + entryMount.slice(srcBase.length)
        const entry = spelledFrom(PathSpec.fromStrPath(entryMount), src)
        const entryDst = spelledFrom(PathSpec.fromStrPath(dstMount), target)
        const standing = await linkInTheWay(
          copies,
          entry,
          entryDst,
          refuseLink !== null || unlink !== null || backupDisplaces(flags.backup),
          flags.verbose ? lines : undefined,
        )
        if (standing !== null) {
          errors.push(standing)
          continue
        }
        if (!(await overwriteGate(policy, stat, entry, entryDst, errors, copies))) continue
        if (
          mirrored.made !== null &&
          !mirrored.made.has(parent(dstMount)) &&
          (await holdsDirectory(stat, entryDst))
        ) {
          errors.push(ontoDirectory('cp', entry, entryDst, flags.backup))
          continue
        }
        if (refuseLink !== null && (await refuseLink(entry, entryDst))) continue
        if (clone !== null) {
          await clone(entry, entryDst)
          continue
        }
        const made = await makeBackup(
          policy,
          linkMover(copies, entryDst) ?? aside ?? strategy,
          stat,
          versionReaddir,
          entryDst,
          errors,
          copies,
          entry,
        )
        if (!made.ok) continue
        if (
          unlink !== null &&
          !(await removedFirst(unlink, stat, entryDst, errors, flags.verbose ? lines : undefined))
        ) {
          continue
        }
        if (flags.verbose) lines.push(transferLine(entry, entryDst, made.backup))
        await keeper?.prepare(entry, entryDst)
        try {
          await copyEntry(strategy, copies, entry, entryDst)
        } catch (err) {
          if (!isFsError(err)) throw err
          errors.push(copyFailed('cp', entry, entryDst, err))
          continue
        }
        lines.push(...(await debugLine(flags, strategy, stat, entry)))
        await keeper?.copied(entry, entryDst)
      }
      if (copies !== undefined) {
        await copyTreeLinks(
          copies,
          flags.dereference,
          src,
          target,
          errors,
          flags.verbose ? lines : undefined,
          policy,
          [],
          mirrored.blocked.map((root) => PathSpec.fromStrPath(root).virtual),
          refuseLink,
          keeper,
          clone,
        )
      }
      continue
    }
    if (guardsCreated && created.has(keyOf(target))) {
      // -i asks first: GNU only meets the just-created rule once the answer
      // says to replace.
      if (policy.ask && !(await policy.ask(target))) continue
      errors.push(justCreatedError('cp', src, target))
      continue
    }
    if (!(await overwriteGate(policy, stat, src, target, errors, copies))) continue
    if (targetIsDir) {
      errors.push(ontoDirectory('cp', src, target, flags.backup))
      continue
    }
    const refusal = flags.recursive ? specialFileError('cp', srcKind, target) : null
    if (refusal !== null) {
      if (flags.verbose) lines.push(transferLine(src, target, null))
      errors.push(refusal)
      continue
    }
    let copier: CopyStrategy = strategy
    let mover: CopyStrategy | NativeMove = aside ?? strategy
    let sourceName: PathSpec | null = null
    // A backup moves, and --remove-destination removes, a link standing at the
    // name rather than what it leads to.
    if (copies !== undefined && (policy.backup !== null || unlink !== null)) {
      const linked = linkName(copies, target)
      if (linked !== null) {
        target = linked
        if (
          sameFile &&
          flags.link === null &&
          (clone === null || nameLocation(copies.links, src, copies.cwd) === target.virtual)
        ) {
          sourceName = PathSpec.fromStrPath(src.rawPath, undefined, copies.cwd)
        }
        mover = { rename: (a: PathSpec, b: PathSpec) => renameLink(copies, a, b) }
        if (copies.owns !== undefined && !copies.owns(target.virtual)) {
          copier = copies.content ?? copies.relay
        }
      }
    }
    if (refuseLink !== null && (await refuseLink(src, target))) continue
    if (clone !== null && sourceName === null) {
      await clone(src, target)
      lines.push(...(await debugLine(flags, copier, stat, src)))
      continue
    }
    const made = await makeBackup(policy, mover, stat, versionReaddir, target, errors, copies, src)
    if (!made.ok) continue
    if (
      unlink !== null &&
      !(await removedFirst(unlink, stat, target, errors, flags.verbose ? lines : undefined))
    ) {
      continue
    }
    if (flags.verbose) lines.push(transferLine(src, target, made.backup))
    // Moving the link can also remove the name cp opens for reading.
    // Recheck that spelling, including a chain through the moved link.
    if (
      sourceName !== null &&
      copies !== undefined &&
      followedTarget(sourceName, copies.links.resolve) === target.virtual
    ) {
      errors.push(`cp: cannot open '${src.rawPath}' for reading: ${posixPhrase('ENOENT')}`)
      if (made.backup !== null) {
        try {
          await renameLink(copies, made.backup, target)
          if (flags.verbose)
            lines.push(`'${made.backup.rawPath}' -> '${target.rawPath}' (unbackup)`)
        } catch (err) {
          if (!isFsError(err)) throw err
          errors.push(
            `cp: cannot restore backup '${made.backup.rawPath}': ${String(fsStrerror(err))}`,
          )
        }
      }
      continue
    }
    await keeper?.prepare(src, target)
    if (isPrimitiveCopy(copier)) {
      if (!(await transferFile(copier, src, target, 'cp', errors, removeRefused))) continue
    } else {
      try {
        await copyEntry(copier, copies, src, target)
      } catch (err) {
        if (!isFsError(err)) throw err
        const theirs = (err as { virtualPath?: string }).virtualPath === src.virtual
        const said = [copyFailed('cp', src, target, err)]
        if (
          !(await removedForRetry(removeRefused, target, theirs ? null : err, 'cp', errors, said))
        )
          continue
        try {
          await copyEntry(copier, copies, src, target)
        } catch (again) {
          if (!isFsError(again)) throw again
          errors.push(copyFailed('cp', src, target, again))
          continue
        }
      }
    }
    lines.push(...(await debugLine(flags, copier, stat, src)))
    await keeper?.copied(src, target)
    created.add(keyOf(target))
  }
  await keeper?.finish()
  const output: ByteSource | null = lines.length > 0 ? encodeText(lines.join('\n') + '\n') : null
  return [
    output,
    new IOResult({
      stderr: stderrOf(errors),
      exitCode: errors.length > warned + accepted.length ? 1 : 0,
    }),
  ]
}

/**
 * A cp line reads below its sources when it copies recursively (`-r`, `-R`,
 * `-a`), and copies into the directory `-t` names if it names one. Mirrors
 * Python's `facts`.
 */
export function facts(fl: FlagView, _operands: readonly (string | PathSpec)[]): LineFacts {
  return new LineFacts({
    readsSubtree: ['recursive', 'archive'].some((dest) => fl.asBool(dest)),
    moveTarget: fl.asStr('target_directory') ?? null,
  })
}
