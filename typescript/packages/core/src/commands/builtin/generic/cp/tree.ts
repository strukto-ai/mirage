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
  type CopyStrategy,
  type StatFn,
  PathSpec,
  FileType,
  type CopyDeref,
  type NativeMove,
  LINK_TARGET_KEY,
  type PrimitiveMove,
  type FileStat,
  type ReaddirFn,
  type NativeCopy,
  type PrimitiveCopy,
} from '../../../../types.ts'
import type { Keeper } from './attributes.ts'
import { rstripSlash } from '../../../../utils/slash.ts'
import { respelled } from '../../../../utils/key_prefix.ts'
import { resolvePath, parent } from '../../../../utils/path.ts'
import { entryKind, spelledFrom, descendantPath } from '../../utils/paths.ts'
import { isFsError, fsStrerror } from '../../../../errors/fs.ts'
import type { TransferLinks, TransferPolicy } from './types.ts'
import { linkStat, entryAt, renameLink, linkName, linkInTheWay, linkMover } from './links.ts'
import {
  backupDisplaces,
  overwriteGate,
  holdsDirectory,
  ontoDirectory,
  removedFirst,
} from './overwrite.ts'
import { posixPhrase } from '../../../../errors/posix.ts'
import { typeMismatchError, transferLine, sameFileError, specialFileError } from './messages.ts'
import { pathExists, typedName, isDirectory, backendKeyDefault } from '../../utils/copy.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import { within, walk } from './walk.ts'
import { CycleError } from '../../../../utils/errors.ts'
import { classify } from '../../../../errors/classify.ts'
import { primeStream, closeQuietly } from '../../../../io/stream.ts'
import { backupTarget } from '../../utils/backup.ts'
import { DEFAULT_BACKUP_SUFFIX } from '../../utils/constants.ts'
import { transferFile } from './transfer.ts'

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

// Free a non-directory's name for a directory copied onto it. GNU refuses the
// overwrite unless a backup moves the entry aside, and then renames it to its
// backup name. A source typed as `.` or `..` is never backed up, so the entry
// is removed instead, which -v reports. No gate or -i question applies to a
// directory source (coreutils 9.7). Outside a workspace nothing can rename
// the entry, so the overwrite is refused as it is without a backup. A link at
// the name is the entry moved or removed, not what it leads to, and the tree
// then lands at its name (linkName). Returns the name freed for the
// directory, null when it stays taken. Mirrors Python's clear_for_directory.
export async function clearForDirectory(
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

// Recreate a source tree's directories under the destination root, for the
// per-entry path. A directory that cannot be made, or whose name a
// non-directory holds that no backup moves aside, is GNU's line and its tree
// is left out; its siblings still copy, as GNU's walk goes on (coreutils
// 9.7). Returns the source directories whose trees the file pass leaves out,
// and the destination directories this made, whose entries cannot be taken
// yet (null where the backend has no directories). Mirrors Python's
// mirror_dirs.
export async function mirrorDirs(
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
