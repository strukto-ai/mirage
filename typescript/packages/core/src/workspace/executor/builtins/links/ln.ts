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

import { backupControl, backupTarget } from '../../../../commands/builtin/utils/backup.ts'
import { DEFAULT_BACKUP_SUFFIX } from '../../../../commands/builtin/utils/constants.ts'
import {
  absentDestError,
  dispatchStat,
  dotRefusal,
} from '../../../../commands/builtin/utils/paths.ts'
import { UsageError } from '../../../../commands/errors.ts'
import { specOf } from '../../../../commands/spec/builtins.ts'
import { FlagView } from '../../../../commands/spec/flag_view.ts'
import { parseCommand, type ParsedArgs, parseToKwargs } from '../../../../commands/spec/parser.ts'
import {
  ambiguousOptionError,
  missingValueError,
  unexpectedValueError,
  unknownOptionError,
  usageHint,
} from '../../../../commands/spec/usage.ts'
import type { RedirectResult } from '../../../../context/session_context.ts'
import { classify } from '../../../../errors/classify.ts'
import {
  fsStrerror,
  isEexist,
  isEisdir,
  isEnoent,
  isEnotdir,
  isRefusal,
} from '../../../../errors/fs.ts'
import { posixPhrase } from '../../../../errors/posix.ts'
import type { FsCondition } from '../../../../errors/types.ts'
import { spooled } from '../../../../io/spool.ts'
import { discardStreams } from '../../../../io/stream.ts'
import type { ByteSource } from '../../../../io/types.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import { decodeText, encodeText } from '../../../../shell/bytes.ts'
import { type FileStat, FileType, PathSpec, wordText } from '../../../../types.ts'
import {
  CycleError,
  dottedSpelling,
  gnuBasename,
  gnuDirname,
  posixNormpath,
} from '../../../../utils/path.ts'
import { rstripSlash } from '../../../../utils/slash.ts'
import type { NamespaceLinks } from '../../../../view/types.ts'
import type { NamespaceReader } from '../../../dispatcher/reader.ts'
import type { Namespace } from '../../../mount/namespace/namespace.ts'
import {
  linkTargetStat,
  missCondition,
  pathReaddir,
  pathStat,
} from '../../../mount/namespace/probe.ts'
import type { SessionState } from '../../../session/session.ts'
import { absPath, fail, result, standardAnswer } from '../shared.ts'
import { posixRelative } from './links.ts'

// Opt in by assigning a debug sink, as Python's module logger is off until
// configured.
export const logger: { debug?: (message: string) => void } = {}

const TARGET_DIR_LONG = '--target-directory'
const SUFFIX_LONG = '--suffix'
const VALUED_SHORTS = 'tS'

/** The ln flag bag, parsed once. */
export interface LnFlags {
  readonly symbolic: boolean
  readonly force: boolean
  readonly noDereference: boolean
  readonly verbose: boolean
  readonly relative: boolean
  readonly logical: boolean
  readonly directory: boolean
  readonly noTarget: boolean
  readonly backup: string | null
  readonly suffix: string
}

/** One link `ln` plans to make: its source word and where the link lands. */
export interface LinkPlan {
  readonly source: string | PathSpec
  readonly linkAbs: string
  /** The link name as GNU would spell it in a message (`d/f.txt`). */
  readonly linkTyped: string
}

// Parse the ln flag bag once into a frozen struct. -L and -P are one
// switch and the later occurrence wins, as in GNU (-LP links the symlink
// itself, -PL its target); a hard link of a symlink is the -P default.
// Throws UsageError for a --backup control GNU does not know.
export function parseFlags(fl: FlagView): LnFlags {
  const raw: unknown = fl.raw('backup')
  const backupRaw = typeof raw === 'string' || typeof raw === 'boolean' ? raw : undefined
  const suffixRaw = fl.asStr('suffix')
  const suffix = suffixRaw === undefined || suffixRaw === '' ? null : suffixRaw
  const deref = fl.typedOrder('logical', 'physical')
  return Object.freeze({
    symbolic: fl.asBool('symbolic'),
    force: fl.asBool('force'),
    noDereference: fl.asBool('no_dereference'),
    verbose: fl.asBool('verbose'),
    relative: fl.asBool('relative'),
    logical: deref.length > 0 && deref[deref.length - 1] === 'logical',
    directory: fl.asBool('directory') || fl.asBool('F'),
    noTarget: fl.asBool('no_target_directory'),
    backup: backupControl('ln', backupRaw, suffix),
    suffix: suffix ?? DEFAULT_BACKUP_SUFFIX,
  })
}

/** The GNU option error the parser reported, if any. */
export function optionRefusal(parsed: ParsedArgs): [string, number] | null {
  const ambiguousFirst = parsed.ambiguousOptions[0]
  if (parsed.optionErrorKinds[0] === 'ambiguous' && ambiguousFirst !== undefined) {
    const [msg, code] = ambiguousOptionError('ln', ...ambiguousFirst)
    return [decodeText(msg), code]
  }
  const invalid = parsed.invalidOptions[0]
  if (invalid !== undefined) {
    const [msg, code] =
      parsed.optionErrorKinds[0] === 'unexpected_value'
        ? unexpectedValueError('ln', invalid)
        : unknownOptionError('ln', invalid)
    return [decodeText(msg), code]
  }
  if (ambiguousFirst !== undefined) {
    const [msg, code] = ambiguousOptionError('ln', ...ambiguousFirst)
    return [decodeText(msg), code]
  }
  const needsValue = parsed.needsValueOptions[0]
  if (needsValue !== undefined) {
    const [msg, code] = missingValueError('ln', needsValue)
    return [decodeText(msg), code]
  }
  return null
}

// The operands as classified, and -t's value as typed. The spec parse
// resolves every path against the cwd, which is what a link is made at,
// but a message spells what the user typed ('e/f.txt'), and only the
// classified words still carry that. The parse already validated the
// options, so this walk only has to know which of ln's spellings consume
// a word.
export function operandWords(
  args: readonly (string | PathSpec)[],
): [(string | PathSpec)[], string | null] {
  const operands: (string | PathSpec)[] = []
  let targetTyped: string | null = null
  let parsing = true
  let i = 0
  while (i < args.length) {
    const arg = args[i] ?? ''
    const tok = wordText(arg)
    if (parsing && tok === '--') {
      parsing = false
    } else if (parsing && tok.startsWith('--') && tok.length > 2) {
      const eq = tok.indexOf('=')
      const name = eq === -1 ? tok : tok.slice(0, eq)
      if (TARGET_DIR_LONG.startsWith(name)) {
        if (eq !== -1) {
          targetTyped = tok.slice(eq + 1)
        } else if (i + 1 < args.length) {
          i += 1
          targetTyped = wordText(args[i] ?? '')
        }
      } else if (SUFFIX_LONG.startsWith(name) && eq === -1 && i + 1 < args.length) {
        i += 1
      }
    } else if (parsing && tok.startsWith('-') && tok.length > 1) {
      for (let j = 1; j < tok.length; j += 1) {
        const letter = tok[j] ?? ''
        if (!VALUED_SHORTS.includes(letter)) continue
        let value = tok.slice(j + 1)
        if (value === '' && i + 1 < args.length) {
          i += 1
          value = wordText(args[i] ?? '')
        }
        if (letter === 't') targetTyped = value
        break
      }
    } else {
      operands.push(arg)
    }
    i += 1
  }
  return [operands, targetTyped]
}

// What a destination operand names once links are resolved. GNU
// dereferences a destination that is a link to a directory and links
// inside that directory; -n keeps the link itself as the name. A real
// directory is the directory either way.
// Whether a path's own name is in its parent's listing: the dispatcher's proof
// of a directory, repeated here because a stat row settles nothing. An
// API tree synthesizes its directories (a postgres schema lists tables/
// and views/ for a schema nobody created, a grouping mount stats every
// path under a live collection as one), and linking *into* an invented
// directory would bury the name the user typed. Compared on the final
// segment, because backends disagree on entry shape.
async function listedByParent(dispatch: DispatchFn, virtual: string): Promise<boolean> {
  const stripped = rstripSlash(virtual)
  const cut = stripped.lastIndexOf('/')
  const name = stripped.slice(cut + 1)
  if (name === '') return false
  const parent = stripped.slice(0, cut) || '/'
  let listing: string[]
  try {
    listing = await pathReaddir(dispatch, parent)
  } catch (err) {
    if (!isRefusal(err)) throw err
    // A parent it may not list says nothing against the stat's row.
    logger.debug?.(`ln: listing ${parent} refused: ${String(err)}`)
    return true
  }
  return listing.some((entry) => {
    const s = rstripSlash(entry)
    return s.slice(s.lastIndexOf('/') + 1) === name
  })
}

// An operand as the path the kernel reaches, its final name kept. Command
// dispatch walks the links above the name of every operand it classifies;
// the relative words of ln, readlink and `[` arrive unclassified, so they are
// walked here, and every namespace read sees the name the dispatcher will. A hidden
// path stays as typed, and a loop is left for the dispatcher to report when the
// link is made. `links` is the session's link table (`Namespace.sessionLinks`).
// Mirrors Python's operand_abs.
export function operandAbs(links: NamespaceLinks, arg: string | PathSpec, cwd: string): string {
  const virtual = absPath(arg, cwd)
  if (arg instanceof PathSpec) return virtual
  try {
    return posixNormpath(links.followParent(dottedSpelling(arg, cwd) ?? virtual))
  } catch (err) {
    if (err instanceof CycleError) return virtual
    throw err
  }
}

// The condition the kernel walk answers for an operand before any op. An
// empty name resolves nowhere, and a link loop stops the walk in front of
// the final name; `followLast` asks for that name too, for an operand that
// has to be a directory. Null when the walk gets there, and for a hidden
// path, which the dispatcher answers like any other absent one. ln's relative
// words arrive unclassified, so the verdict cannot be read off a PathSpec.
// Mirrors Python's _walk_verdict.
function walkVerdict(
  links: NamespaceLinks,
  word: string | PathSpec,
  cwd: string,
  followLast = false,
): FsCondition | null {
  if (wordText(word) === '') return 'ENOENT'
  const trimmed = rstripSlash(absPath(word, cwd)) || '/'
  try {
    if (followLast) links.follow(trimmed)
    else links.followParent(trimmed)
  } catch (err) {
    if (err instanceof CycleError) return 'ELOOP'
    throw err
  }
  return null
}

// ln's line for a link its name's parent chain would not take. GNU words
// the step that failed. Under -f or -b it lstats the name before anything
// else, and an error there other than absence is `failed to access`; the
// rest fail at link(2) or symlink(2), where a hard link names its target
// alongside and a symlink never does. Mirrors Python's _refused.
function refused(flags: LnFlags, typed: string, targetTyped: string, why: FsCondition): string {
  const backs = flags.backup !== null && flags.backup !== 'none'
  const words = posixPhrase(why)
  if ((flags.force || backs) && why !== 'ENOENT') {
    return `ln: failed to access '${typed}': ${words}\n`
  }
  const kind = flags.symbolic ? 'symbolic link' : 'hard link'
  const arrow = flags.symbolic ? '' : ` => '${targetTyped}'`
  return `ln: failed to create ${kind} '${typed}'${arrow}: ${words}\n`
}

async function dirAt(
  links: NamespaceReader,
  dispatch: DispatchFn,
  virtual: string,
  noDereference: boolean,
): Promise<[string, FileStat | null]> {
  let resolved = virtual
  if (links.isLink(virtual)) {
    if (noDereference) return [virtual, null]
    try {
      resolved = links.follow(virtual)
    } catch (err) {
      if (err instanceof CycleError) return [virtual, null]
      throw err
    }
  }
  const stat = await pathStat(dispatch, resolved)
  if (
    stat !== null &&
    stat.type === FileType.DIRECTORY &&
    !links.isMount(resolved) &&
    !(await listedByParent(dispatch, resolved))
  ) {
    return [resolved, null]
  }
  return [resolved, stat]
}

// The link a TARGET gets inside a directory: GNU names it after the
// target's basename, spelled under the directory as typed.
function into(source: string | PathSpec, dirAbs: string, dirTyped: string): LinkPlan {
  const base = gnuBasename(rstripSlash(wordText(source)))
  const joined = dirAbs === '/' ? `/${base}` : `${rstripSlash(dirAbs)}/${base}`
  // `.` and `..` name the directory or its parent, which already stands
  // there: GNU's symlink(2) answers EEXIST (coreutils 9.7).
  const linkAbs = base === '.' || base === '..' ? posixNormpath(joined) : joined
  return { source, linkAbs, linkTyped: `${rstripSlash(dirTyped)}/${base}` }
}

// Turn ln's operands into the links to make, GNU's four forms: `ln -t DIR
// TARGET...` and `ln TARGET... DIR` link every target into the directory;
// `ln TARGET` links into the cwd; `ln TARGET LINK` names the link, unless
// LINK is a directory and -T did not forbid descending into it. Returns
// the plans, or an empty list with the refusal to print.
export async function planLinks(
  links: NamespaceReader,
  dispatch: DispatchFn,
  cwd: string,
  operands: readonly (string | PathSpec)[],
  targetDir: string | null,
  targetTyped: string | null,
  flags: LnFlags,
): Promise<[LinkPlan[], string | null]> {
  const hint = `${usageHint('ln')}\n`
  if (targetDir !== null) {
    const typed = targetTyped ?? targetDir
    const why = walkVerdict(links, typed, cwd, true)
    if (why !== null) return [[], `ln: failed to access '${typed}': ${posixPhrase(why)}\n`]
    let resolved: string
    let stat: FileStat | null
    try {
      const unwalked = await dotRefusal(
        dispatchStat(dispatch),
        PathSpec.fromStrPath(typed, undefined, cwd),
        (v) => links.follow(v),
      )
      if (unwalked !== null) {
        return [
          [],
          `ln: failed to access '${typed}': ${fsStrerror(unwalked) ?? posixPhrase('ENOENT')}\n`,
        ]
      }
      ;[resolved, stat] = await dirAt(
        links,
        dispatch,
        operandAbs(links, targetDir, cwd),
        flags.noDereference,
      )
    } catch (err) {
      if (!isRefusal(err)) throw err
      return [[], `ln: failed to access '${typed}': ${String(fsStrerror(err))}\n`]
    }
    if (stat === null) {
      return [
        [],
        `ln: failed to access '${typed}': ${posixPhrase(await missCondition(dispatch, resolved))}\n`,
      ]
    }
    if (stat.type !== FileType.DIRECTORY) return [[], `ln: target '${typed}' is not a directory\n`]
    return [operands.map((op) => into(op, resolved, typed)), null]
  }
  const first = operands[0]
  if (first === undefined) return [[], null]
  if (operands.length === 1) {
    if (flags.noTarget) {
      return [[], `ln: missing destination file operand after '${wordText(first)}'\n${hint}`]
    }
    return [[into(first, cwd, '.')], null]
  }
  if (flags.noTarget) {
    const extra = operands[2]
    if (extra !== undefined) return [[], `ln: extra operand '${wordText(extra)}'\n${hint}`]
    const link = operands[1]
    if (link === undefined) return [[], null]
    return [
      [
        {
          source: first,
          linkAbs: operandAbs(links, link, cwd),
          linkTyped: wordText(link),
        },
      ],
      null,
    ]
  }
  const last = operands[operands.length - 1] ?? first
  const lastAbs = operandAbs(links, last, cwd)
  // The empty name reads as the working directory in `lastAbs`, and it is
  // no directory to link into.
  let resolved: string
  let stat: FileStat | null
  try {
    ;[resolved, stat] =
      wordText(last) === ''
        ? [lastAbs, null]
        : await dirAt(links, dispatch, lastAbs, flags.noDereference)
  } catch (err) {
    if (!isRefusal(err)) throw err
    // GNU reads a name it cannot stat as no directory, so one TARGET links
    // at it and meets the refusal there; a hard link's source is reached
    // first.
    if (operands.length > 2) {
      return [[], `ln: target '${wordText(last)}': ${String(fsStrerror(err))}\n`]
    }
    if (flags.symbolic) {
      return [[], refused(flags, wordText(last), wordText(first), classify(err) ?? 'EACCES')]
    }
    return [[{ source: first, linkAbs: lastAbs, linkTyped: wordText(last) }], null]
  }
  const isDir = stat !== null && stat.type === FileType.DIRECTORY
  if (operands.length === 2 && !isDir) {
    return [[{ source: first, linkAbs: lastAbs, linkTyped: wordText(last) }], null]
  }
  if (!isDir) {
    if (stat === null) {
      // A link standing at the name that leads nowhere, dangling or
      // looping, is ENOENT to GNU; a loop above it is ELOOP.
      const why =
        wordText(last) === '' || links.isLink(lastAbs)
          ? 'ENOENT'
          : await missCondition(dispatch, resolved)
      return [[], `ln: target '${wordText(last)}': ${posixPhrase(why)}\n`]
    }
    return [[], `ln: target '${wordText(last)}': Not a directory\n`]
  }
  return [operands.slice(0, -1).map((op) => into(op, resolved, wordText(last))), null]
}

// Whether a hard link's two names sit on different mounts, which link(2)
// refuses with EXDEV. A name the session cannot see is left to the refusal
// its own lookup meets.
function crosses(links: NamespaceReader, source: string, name: string): boolean {
  const here = links.mountOf(source)
  const there = links.mountOf(name)
  return here !== null && there !== null && here !== there
}

// The file a hard link copies, past the links leading to it, or the refusal in
// ln's words.
async function sourcePath(
  links: NamespaceReader,
  dispatch: DispatchFn,
  srcAbs: string,
  typed: string,
  linkTyped: string,
  flags: LnFlags,
): Promise<[PathSpec | null, string | null]> {
  let resolved = srcAbs
  if (links.isLink(srcAbs)) {
    try {
      resolved = links.follow(srcAbs)
    } catch (err) {
      if (err instanceof CycleError) {
        return [null, `ln: failed to access '${typed}': Too many levels of symbolic links\n`]
      }
      throw err
    }
  }
  let stat: FileStat | null
  try {
    stat = await pathStat(dispatch, resolved)
  } catch (err) {
    if (!isRefusal(err)) throw err
    return [null, `ln: failed to access '${typed}': ${String(fsStrerror(err))}\n`]
  }
  if (stat === null) {
    return [
      null,
      `ln: failed to access '${typed}': ${posixPhrase(await missCondition(dispatch, resolved))}\n`,
    ]
  }
  if (stat.type === FileType.DIRECTORY) {
    if (flags.directory) {
      return [
        null,
        `ln: failed to create hard link '${linkTyped}' => '${typed}': Operation not permitted\n`,
      ]
    }
    return [null, `ln: ${typed}: hard link not allowed for directory\n`]
  }
  return [PathSpec.fromStrPath(resolved), null]
}

// The bytes a hard link copies, held in a spool that spills past memory, or
// the refusal in ln's words, read before the first change at the link name so
// a read that fails leaves it as it was. A source whose stat passes but whose
// read fails (a policy deny, a backend that answers stat but not read) is
// refused the way GNU refuses a source it cannot reach at all, so the
// remaining operands still link.
async function stagedSource(
  dispatch: DispatchFn,
  source: PathSpec,
  typed: string,
): Promise<[ByteSource | null, string | null]> {
  try {
    const [data] = await dispatch('read', source, [], { stream: true })
    return [(await spooled(data as ByteSource)) ?? new Uint8Array(), null]
  } catch (err) {
    const why = fsStrerror(err)
    if (why === null) throw err
    return [null, `ln: failed to access '${typed}': ${why}\n`]
  }
}

// Make one link, appending GNU's line to `errors` or `out`. A symlink
// stores the target as typed (or relative under -r). A hard link of a
// symlink is the link itself, so it becomes a second symlink with the
// same target, unless -L asks for the target's bytes; a hard link of a
// file is a byte copy through the dispatcher. A stat of the name that is
// refused is GNU's lstat under -f or -b and the call that makes the link
// otherwise.
export async function makeLink(
  links: NamespaceReader,
  dispatch: DispatchFn,
  cwd: string,
  plan: LinkPlan,
  flags: LnFlags,
  errors: string[],
  out: string[],
): Promise<void> {
  const opened: ByteSource[] = []
  try {
    await attemptLink(links, dispatch, cwd, plan, flags, errors, out, opened)
  } catch (err) {
    if (!isRefusal(err)) throw err
    errors.push(refused(flags, plan.linkTyped, wordText(plan.source), classify(err) ?? 'EACCES'))
  } finally {
    await discardStreams(...opened)
  }
}

// The line refusing a link its paths cannot reach, null for one they can.
async function walkRefusal(
  links: NamespaceReader,
  dispatch: DispatchFn,
  cwd: string,
  plan: LinkPlan,
  flags: LnFlags,
): Promise<string | null> {
  const typed = plan.linkTyped
  const targetTyped = wordText(plan.source)
  // A `.` or `..` resolves against the directory in front of it, which has
  // to be there. A symlink's target is stored as typed and never walked; a
  // hard link's is the file it names.
  const walker = dispatchStat(dispatch)
  // What the walk answers before any op, in GNU's order: symlink(2)
  // refuses an empty target ahead of the name, and then GNU names the
  // target alongside; a hard link's source is reached first; the name
  // last, as the call that makes it would meet it.
  if (flags.symbolic && targetTyped === '') {
    return `ln: failed to create symbolic link '${typed}' -> '': ${posixPhrase('ENOENT')}\n`
  }
  if (!flags.symbolic) {
    const why = walkVerdict(links, plan.source, cwd, flags.logical)
    if (why !== null) {
      return `ln: failed to access '${targetTyped}': ${posixPhrase(why)}\n`
    }
  }
  const nameWhy = walkVerdict(links, typed, cwd)
  if (nameWhy !== null) {
    return refused(flags, typed, targetTyped, nameWhy)
  }
  if (!flags.symbolic) {
    let unwalked: unknown
    try {
      unwalked = await dotRefusal(walker, PathSpec.fromStrPath(plan.source, undefined, cwd), (v) =>
        links.follow(v),
      )
    } catch (err) {
      if (!isRefusal(err)) throw err
      unwalked = err
    }
    if (unwalked !== null) {
      return `ln: failed to access '${targetTyped}': ${fsStrerror(unwalked) ?? posixPhrase('ENOENT')}\n`
    }
  }
  // -f and -b look at the name before making it, so a plain file behind its
  // slash is ENOTDIR there and EEXIST only to symlink(2).
  const replaces = flags.force || (flags.backup !== null && flags.backup !== 'none')
  const unwalked = await dotRefusal(
    walker,
    PathSpec.fromStrPath(typed, undefined, cwd),
    (v) => links.follow(v),
    !replaces,
  )
  if (unwalked !== null) {
    return refused(flags, typed, targetTyped, classify(unwalked) ?? 'ENOENT')
  }
  return null
}

// The line refusing a link name typed with a trailing slash, null when
// nothing here settles it.
async function slashRefusal(
  links: NamespaceReader,
  dispatch: DispatchFn,
  plan: LinkPlan,
  flags: LnFlags,
  kind: string,
): Promise<string | null> {
  const typed = plan.linkTyped
  const targetTyped = wordText(plan.source)
  const backs = flags.backup !== null && flags.backup !== 'none'
  // A link name typed with a slash asks for a directory the link can
  // never be, and GNU settles it before -f or -b touch anything there:
  // those two lstat the name first, and `reg/` over a file (or a link
  // to one) is ENOTDIR, `failed to access`, with the file kept and
  // nothing renamed aside. Without them symlink(2) and link(2) answer
  // `missing/` with ENOENT and anything standing behind the slash with
  // EEXIST, so GNU creates nothing where the normalized name would have
  // made a link called `missing`. A directory there took the link
  // inside it in planLinks, so only a non-directory and the absent name
  // are settled here, and a plain file without a flag falls to the
  // dispatcher's "File exists" below.
  const linked = links.isLink(plan.linkAbs)
  const behind = linked
    ? await linkTargetStat(links, dispatch, plan.linkAbs)
    : await pathStat(dispatch, plan.linkAbs)
  if (behind !== null && behind.type !== FileType.DIRECTORY && (flags.force || backs)) {
    return refused(flags, typed, targetTyped, 'ENOTDIR')
  }
  if (!linked && behind === null) {
    return refused(flags, typed, targetTyped, await missCondition(dispatch, plan.linkAbs))
  }
  if (linked && behind?.type !== FileType.DIRECTORY) {
    return `ln: failed to create ${kind} '${typed}': File exists\n`
  }
  return null
}

// The line refusing the link name as it stands, null when nothing refuses
// it, and whether a file stands there; asked before the source is staged and
// again after, as the name may have changed meanwhile. GNU's same-name check
// comes before any backup or removal: -f would otherwise unlink the source it
// is about to link, leaving `ln -sf a a` a self-loop where a file was. GNU
// waives it when a backup keeps the original, so `ln -sfb a a` still goes
// through, and a name typed as `.` or `..` removes nothing, so -f meets the
// directory there. The dispatcher refuses an occupied name for a symlink; a
// byte copy would overwrite one, and a backup has to see it first, so those
// two probe. A backup or -f's removal never replaces a directory: GNU refuses
// it (`ln -bT a d` is `cannot overwrite directory`) where a backup would
// rename the whole tree to `d~`. A symlink standing there is what -T names,
// and that one is backed up or removed. Without either a taken name is
// refused.
async function nameRefusal(
  links: NamespaceReader,
  dispatch: DispatchFn,
  cwd: string,
  plan: LinkPlan,
  flags: LnFlags,
  copies: boolean,
): Promise<[string | null, boolean]> {
  const typed = plan.linkTyped
  const backs = flags.backup !== null && flags.backup !== 'none'
  const linked = links.isLink(plan.linkAbs)
  const dotted = typed.endsWith('/.') || typed.endsWith('/..')
  if (
    flags.force &&
    !backs &&
    !dotted &&
    operandAbs(links, plan.source, cwd) === plan.linkAbs &&
    (linked || (await pathStat(dispatch, plan.linkAbs)) !== null)
  ) {
    return [`ln: '${wordText(plan.source)}' and '${typed}' are the same file\n`, true]
  }
  const found =
    (copies || backs || flags.force) && !linked ? await pathStat(dispatch, plan.linkAbs) : null
  const occupied = (copies || backs) && (found !== null || linked)
  if ((backs || flags.force) && found?.type === FileType.DIRECTORY) {
    return [`ln: ${typed}: cannot overwrite directory\n`, occupied]
  }
  if (occupied && !backs && !flags.force) {
    const kind = flags.symbolic ? 'symbolic link' : 'hard link'
    return [`ln: failed to create ${kind} '${typed}': File exists\n`, occupied]
  }
  return [null, occupied]
}

// Make the link, and answer the line refusing it, null when made.
async function createLink(
  dispatch: DispatchFn,
  linkSpec: PathSpec,
  linkTarget: string | null,
  data: ByteSource | null,
  flags: LnFlags,
  typed: string,
  targetTyped: string,
): Promise<string | null> {
  const kind = flags.symbolic ? 'symbolic link' : 'hard link'
  try {
    if (linkTarget !== null) {
      await dispatch('symlink', linkSpec, [], { target: linkTarget })
    } else {
      await dispatch('write', linkSpec, [data ?? new Uint8Array()])
    }
  } catch (err) {
    const code = (err as { code?: string }).code
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') {
      // The dispatcher refuses a name its parent cannot hold (symlink(2)'s
      // ENOENT, ENOTDIR and ELOOP), and a store's write refuses the same
      // way.
      return refused(flags, typed, targetTyped, code)
    }
    if (isEexist(err)) {
      // The dispatcher owns the existence rule (it is the only layer that can
      // see both the node table and the backend); ln owns the wording.
      return `ln: failed to create ${kind} '${typed}': File exists\n`
    }
    if (isEnoent(err) || isEnotdir(err)) {
      // A parent the name cannot sit under. GNU names a hard link's target
      // alongside for these errnos, a symlink's never.
      const arrow = flags.symbolic ? '' : ` => '${targetTyped}'`
      return `ln: failed to create ${kind} '${typed}'${arrow}: ${String(fsStrerror(err))}\n`
    }
    if (isRefusal(err)) {
      // A read-only region or a policy deny, which ln voices as its own
      // per-operand line, as GNU does for EROFS.
      return `ln: failed to create ${kind} '${typed}': ${String(fsStrerror(err))}\n`
    }
    throw err
  }
  return null
}

// makeLink up to a refused stat of the name. The copy's source, once open,
// goes on `opened` for the caller to close however this returns.
async function attemptLink(
  links: NamespaceReader,
  dispatch: DispatchFn,
  cwd: string,
  plan: LinkPlan,
  flags: LnFlags,
  errors: string[],
  out: string[],
  opened: ByteSource[],
): Promise<void> {
  const kind = flags.symbolic ? 'symbolic link' : 'hard link'
  const typed = plan.linkTyped
  const targetTyped = wordText(plan.source)
  let linkTarget: string | null = null
  let source: PathSpec | null = null
  let data: ByteSource | null = null
  let crossing = false
  const refusal = await walkRefusal(links, dispatch, cwd, plan, flags)
  if (refusal !== null) {
    errors.push(refusal)
    return
  }
  if (flags.symbolic) {
    linkTarget = targetTyped
    if (flags.relative) {
      // --relative: rewrite the target relative to the link's own
      // directory so the link stays valid addressed from anywhere. GNU
      // canonicalizes existing symlink components of both ends first, so
      // an aliased directory resolves to its real path (the link survives
      // the alias being moved/removed); a loop falls back to the lexical
      // answer.
      let linkDir = gnuDirname(plan.linkAbs)
      let targetAbs = absPath(plan.source, cwd)
      try {
        targetAbs = links.follow(targetAbs)
        linkDir = links.follow(linkDir)
      } catch (err) {
        if (!(err instanceof CycleError)) throw err
      }
      linkTarget = posixRelative(targetAbs, linkDir)
    }
  } else {
    const srcAbs = operandAbs(links, plan.source, cwd)
    if (links.isLink(srcAbs) && !flags.logical) {
      linkTarget = links.readlink(srcAbs)
    } else {
      const [found, refusal] = await sourcePath(links, dispatch, srcAbs, targetTyped, typed, flags)
      if (refusal !== null) {
        errors.push(refusal)
        return
      }
      source = found
    }
    crossing = crosses(links, source !== null ? source.virtual : srcAbs, plan.linkAbs)
  }
  // A copy's bytes, staged once the name passed every check that refuses it
  // and before the first change there (a backup, -f's removal, the write).
  const staged = async (): Promise<boolean> => {
    if (source === null || data !== null) return true
    const [bytes, refusal] = await stagedSource(dispatch, source, targetTyped)
    if (refusal !== null) {
      errors.push(refusal)
      return false
    }
    data = bytes
    if (data !== null) opened.push(data)
    const [changed] = await nameRefusal(links, dispatch, cwd, plan, flags, true)
    if (changed !== null) errors.push(changed)
    return changed === null
  }
  if (links.isMount(plan.linkAbs)) {
    errors.push(`ln: failed to create ${kind} '${typed}': File exists\n`)
    return
  }
  const linkSpec = PathSpec.fromStrPath(plan.linkAbs)
  let backupNote = ''
  const control = flags.backup
  const backs = control !== null && control !== 'none'
  if (typed.endsWith('/')) {
    const slashed = await slashRefusal(links, dispatch, plan, flags, kind)
    if (slashed !== null) {
      errors.push(slashed)
      return
    }
  }
  const [refusing, standing] = await nameRefusal(
    links,
    dispatch,
    cwd,
    plan,
    flags,
    source !== null || crossing,
  )
  if (refusing !== null) {
    errors.push(refusing)
    return
  }
  if (crossing) {
    // link(2) meets the name's parent and an occupied name before the other
    // filesystem, and -f and -b get as far as the link, which leaves the name
    // as it was (coreutils 9.7 over a tmpfs).
    const why = await absentDestError(dispatchStat(dispatch), linkSpec)
    errors.push(
      why !== null
        ? refused(flags, typed, targetTyped, why)
        : `ln: failed to create ${kind} '${typed}' => '${targetTyped}': ${posixPhrase('EXDEV')}\n`,
    )
    return
  }
  let occupied = standing
  if (occupied && backs) {
    const backup = await backupTarget(
      async (p) => await pathReaddir(dispatch, p.virtual),
      linkSpec,
      control,
      flags.suffix,
    )
    if (backup !== null) {
      if (!(await staged())) return
      try {
        await dispatch('rename', linkSpec, [backup])
      } catch (err) {
        errors.push(`ln: cannot backup '${typed}': ${fsStrerror(err) ?? String(err)}\n`)
        return
      }
      backupNote = `'${typed}${backup.virtual.slice(plan.linkAbs.length)}' ~ `
      occupied = false
    }
  } else if (flags.force) {
    // GNU -f is "remove the destination, then link", which is why it
    // replaces a regular file and not only a link. The dispatcher refuses an
    // occupied name (symlink(2)'s EEXIST), so the removal is what makes
    // the flag work rather than a formality; a destination that is not
    // there is what -f is for, so its miss is the expected case and not
    // an error. unlink(2) refuses a directory (EISDIR); a backend that would
    // remove one is never asked.
    if (!(await staged())) return
    try {
      await dispatch('unlink', linkSpec)
    } catch (err) {
      if (isEisdir(err)) {
        errors.push(`ln: ${typed}: cannot overwrite directory\n`)
        return
      }
      if ((err as { code?: string }).code === 'ELOOP') {
        errors.push(refused(flags, typed, targetTyped, 'ELOOP'))
        return
      }
      if (isRefusal(err)) {
        // GNU's lstat passed; making the link over it is refused.
        const arrow = flags.symbolic ? '' : ` => '${targetTyped}'`
        errors.push(`ln: failed to create ${kind} '${typed}'${arrow}: ${String(fsStrerror(err))}\n`)
        return
      }
      if (!isEnoent(err) && !isEnotdir(err)) throw err
    }
    occupied = false
  }
  if (occupied) {
    errors.push(`ln: failed to create ${kind} '${typed}': File exists\n`)
    return
  }
  if (linkTarget === null) {
    // A byte copy lands through the backend's write, which on a keyed
    // store makes the key whatever stands above it. ln is not mkdir -p, so
    // the parent chain of the name (absent by now) is judged first, as cp
    // judges its destination's; the dispatcher judges a symlink's itself.
    const why = await absentDestError(dispatchStat(dispatch), linkSpec)
    if (why !== null) {
      errors.push(refused(flags, typed, targetTyped, why))
      return
    }
  }
  if (!(await staged())) return
  const failed = await createLink(dispatch, linkSpec, linkTarget, data, flags, typed, targetTyped)
  if (failed !== null) {
    errors.push(failed)
    return
  }
  if (flags.verbose) {
    // A symlink reports the target it stored (relative under -r); a hard
    // link reports its source as typed.
    const shown = flags.symbolic && linkTarget !== null ? linkTarget : targetTyped
    const arrow = flags.symbolic ? '->' : '=>'
    out.push(`${backupNote}'${typed}' ${arrow} '${shown}'\n`)
  }
}

// ln [OPTION]... TARGET... : GNU ln over the namespace and the dispatcher.
//
// -s makes a namespace symbolic link. Without it mirage has no hard link
// to offer, so the "link" is a byte copy through the dispatcher, with one
// faithful exception: a hard link of a symlink is the link itself (GNU's
// default, -P), so it becomes a second symlink with the same target, and
// -L copies the target's bytes instead.
//
// The operand grammar is GNU's: -t DIR, a trailing directory operand, a
// single operand (into the cwd) and -T; a destination that is a link to a
// directory is dereferenced unless -n. -b, --backup=CONTROL and -S move an
// occupant aside before the link is made; -f removes it. -d/-F only change
// the wording of the refusal a directory source gets, since nobody is root
// here. Every write is a dispatch op, so session grants and admission
// policies fire at the dispatcher; this handler keeps the operand semantics and
// renders refusals in ln's own words.
//
// `elsewhere` runs the whole ln where its planned links land instead (a
// machine's own folder), answering null to leave it here.
export async function handleLn(
  namespace: Namespace,
  dispatch: DispatchFn,
  session: SessionState,
  args: (string | PathSpec)[],
  elsewhere: ((plans: LinkPlan[], flags: LnFlags) => Promise<RedirectResult | null>) | null = null,
): Promise<RedirectResult> {
  const asked = standardAnswer('ln', args)
  if (asked !== null) return asked
  const spec = specOf('ln')
  const parsed = parseCommand(
    spec,
    args.map((a) => wordText(a)),
    session.cwd,
    'ln',
  )
  const refusal = optionRefusal(parsed)
  if (refusal !== null) return fail('ln', refusal[0], refusal[1])
  const fl = new FlagView(parseToKwargs(parsed), spec)
  let flags: LnFlags
  try {
    flags = parseFlags(fl)
  } catch (err) {
    if (err instanceof UsageError) return fail('ln', `${err.message}\n`, err.exitCode)
    throw err
  }
  const [operands, targetTyped] = operandWords(args)
  if (operands.length === 0) return fail('ln', `ln: missing file operand\n${usageHint('ln')}\n`)
  // GNU's order: the operand count first, then -r, then the -T/-t clash.
  if (flags.relative && !flags.symbolic) {
    return fail('ln', 'ln: cannot do --relative without --symbolic\n')
  }
  const rawDir: unknown = fl.raw('target_directory')
  const targetDir =
    rawDir instanceof PathSpec ? rawDir.virtual : typeof rawDir === 'string' ? rawDir : null
  if (targetDir !== null && flags.noTarget) {
    return fail('ln', 'ln: cannot combine --target-directory and --no-target-directory\n')
  }
  const links = namespace.sessionLinks(session)
  const [plans, planRefusal] = await planLinks(
    links,
    dispatch,
    session.cwd,
    operands,
    targetDir,
    targetTyped,
    flags,
  )
  if (planRefusal !== null) return fail('ln', planRefusal)
  if (elsewhere !== null) {
    const ran = await elsewhere(plans, flags)
    if (ran !== null) return ran
  }
  const errors: string[] = []
  const out: string[] = []
  for (const plan of plans) {
    await makeLink(links, dispatch, session.cwd, plan, flags, errors, out)
  }
  return result('ln', {
    out: out.length > 0 ? encodeText(out.join('')) : null,
    exitCode: errors.length > 0 ? 1 : 0,
    ...(errors.length > 0 ? { stderr: errors.join('') } : {}),
  })
}
