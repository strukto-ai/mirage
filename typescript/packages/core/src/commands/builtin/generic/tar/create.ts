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

import { fsStrerror, isFsError, walkRefusal } from '../../../../errors/fs.ts'
import { posixPhrase } from '../../../../errors/posix.ts'
import type { PathSpec, StatFn } from '../../../../types.ts'
import { fnmatch } from '../../../../utils/fnmatch.ts'
import { respellOne } from '../../../../utils/path.ts'
import { lstripSlash, rstripSlash } from '../../../../utils/slash.ts'
import type { LinkView, MountView } from '../../../../view/types.ts'
import type { MemberKind } from '../archive/types.ts'
import {
  linkTime,
  recordedStamp,
  scanOperand,
  statOperands,
  type DirProbe,
  type OperandWalk,
} from '../archive/walk.ts'
import {
  CREATE_ERROR_EXIT,
  EMPTY_ARCHIVE,
  EMPTY_MEMBER,
  FATAL_TRAILER,
  SELF_DUMP,
  USAGE_HINT,
  VANISHED,
  VANISHED_EXIT,
} from './constants.ts'
import type { CreateResult, Member, Notice } from './types.ts'
import { OTHER_FILESYSTEM } from '../../constants.ts'

/** One --exclude or -X pattern and how it was asked to match. Mirrors Python's Exclusion. */
export interface Exclusion {
  readonly pattern: string
  readonly anchored: boolean
  readonly wildcards: boolean
}

function refusal(notices: string[]): CreateResult {
  return {
    members: [],
    notices: notices.map((line) => ({ line, before: 0 })),
    exitCode: CREATE_ERROR_EXIT,
    write: false,
  }
}

// Whether GNU's `--exclude` pattern matches this member name. GNU's
// exclusion is unanchored: the pattern is tried against the whole name
// and against every suffix that starts at a path component, so `a.txt`,
// `d/a.txt` and `sub/b.txt` all match entries under `d`. Wildcards cross
// slashes (`*/b.txt` matches `d/sub/b.txt`), which is tar's default for
// exclusion patterns. A directory's trailing slash is not part of what
// the pattern sees. Info-ZIP's `-x` is the anchored counterpart, which
// is why the two are not shared.
function excluded(name: string, rule: Exclusion): boolean {
  const same = (part: string): boolean =>
    rule.wildcards ? fnmatch(part, rule.pattern) : part === rule.pattern
  const bare = rstripSlash(name)
  if (same(bare)) return true
  if (rule.anchored) return false
  let cut = bare.indexOf('/')
  while (cut !== -1) {
    if (same(bare.slice(cut + 1))) return true
    cut = bare.indexOf('/', cut + 1)
  }
  return false
}

// Drop excluded names and everything beneath an excluded directory. GNU
// does not walk into a directory it excluded, so `--exclude sub` takes
// `d/sub/` and `d/sub/b.txt` together; matching each name in isolation
// would keep the children of a pruned directory.
function pruned(names: readonly string[], rules: readonly Exclusion[]): string[] {
  if (rules.length === 0) return [...names]
  const kept: string[] = []
  const cutDirs: string[] = []
  for (const name of names) {
    if (cutDirs.some((cut) => name.startsWith(cut))) continue
    if (rules.some((rule) => excluded(name, rule))) {
      if (name.endsWith('/')) cutDirs.push(name)
      continue
    }
    kept.push(name)
  }
  return kept
}

// Whether a name or a directory above it is excluded, so that GNU never gets
// to it and says nothing of what is wrong with it.
function outOfReach(name: string, rules: readonly Exclusion[]): boolean {
  const parts = name.split('/')
  return parts.some((_, end) =>
    rules.some((rule) => excluded(parts.slice(0, end + 1).join('/'), rule)),
  )
}

// Split a spelled path into the name tar stores and what it drops. tar
// stores no name that could climb out of the directory it is extracted
// into, so it removes everything through the *last* `..` segment:
// `x/../y/f3` is stored as `y/f3` and `/data/sub/../file` as `file`. Only
// when the path has no `..` does the leading slash become the thing
// removed. A `.` segment escapes nothing and survives, so `./file` is
// stored verbatim. Info-ZIP makes the opposite choice and keeps `..` in
// the member name, which is why zip_cmd does not share this. Returns the
// name and the prefix removed to get it ('' when nothing was), and each
// distinct prefix earns one notice naming it.
export function stripPrefix(spelled: string): [string, string] {
  const segments = spelled.split('/')
  let last = -1
  for (let i = 0; i < segments.length; i++) {
    if (segments[i] === '..') last = i
  }
  if (last >= 0) {
    const rest = segments.slice(last + 1).join('/')
    const prefix = segments.slice(0, last + 1).join('/')
    return [rest, rest !== '' ? `${prefix}/` : prefix]
  }
  if (spelled.startsWith('/')) {
    const name = lstripSlash(spelled)
    return [name, spelled.slice(0, spelled.length - name.length)]
  }
  return [spelled, '']
}

// GNU's notice for a prefix it refused to store: from member names, or from
// the hard link targets GNU records a file's name as.
function removingLeading(prefix: string, what = 'member names'): string {
  return `tar: Removing leading \`${prefix}' from ${what}`
}

// Where a path falls in a walk that lists a directory before what it holds
// and siblings sorted: its components joined by NUL, which sorts below every
// character a name holds, so they compare in turn.
function walkKey(path: string): string {
  return rstripSlash(path).split('/').join('\0')
}

// The name tar records for a path spelled as the operand was typed. The
// traversal prefix is dropped (see stripPrefix) and a directory carries
// the trailing slash that tells an extractor it holds no content. An
// operand that is all traversal — `tar -cf a.tar ..` — leaves nothing to
// name, and GNU stores that directory as `./`.
function memberName(spelled: string, kind: MemberKind, absolute = false): string {
  const name = absolute ? spelled : stripPrefix(spelled)[0]
  if (kind === 'dir') {
    if (name === '') return './'
    if (!name.endsWith('/')) return `${name}/`
  }
  return name
}

/**
 * GNU tar's `tar: NAME: Cannot VERB: REASON` diagnostic; `who` is the
 * program signing it, tar or the compressor child it runs. Mirrors Python's
 * cannot.
 */
export function cannot(name: string, verb: string, reason: string, who = 'tar'): string {
  return `${who}: ${name}: Cannot ${verb}: ${reason}`
}

export async function checkDirectories(
  directories: readonly PathSpec[],
  isDir: DirProbe,
  stat: StatFn,
): Promise<string[]> {
  for (const directory of directories) {
    let reason: string
    try {
      if (directory.walkError !== null) throw walkRefusal(directory)
      if (await isDir(directory)) continue
      await stat(directory)
      reason = posixPhrase('ENOTDIR')
    } catch (err) {
      if (!isFsError(err)) throw err
      reason = fsStrerror(err) ?? String(err)
    }
    return [cannot(directory.rawPath, 'open', reason), FATAL_TRAILER]
  }
  return []
}

/**
 * Decide every member of a new archive, before writing any of it.
 *
 * One pass per operand, in the order they were typed, each contributing
 * itself and then its subtree. GNU walks a directory operand rather than
 * refusing it, and mirage now does too; the one deliberate divergence is
 * ordering, since GNU emits siblings in readdir order (filesystem-dependent)
 * and this sorts them, the same choice `du` already documents. Each notice
 * goes where the walk met its cause, among the members' names.
 */
export async function planCreate(
  paths: readonly PathSpec[],
  deps: {
    archive: PathSpec
    exclude: readonly Exclusion[]
    dereference: boolean
    stat: StatFn
    walk: OperandWalk
    isDir: DirProbe
    // Every `-C` the operands were based on, in order, checked inside
    // the plan because GNU chdirs at each one before reading anything.
    directories?: readonly PathSpec[]
    links?: LinkView | null
    mounts?: MountView | null
    oneFileSystem?: boolean
    // -P: names are stored as spelled and no prefix is removed from them.
    absolute?: boolean
    // An archive of no members is what was asked for (-r, -u, or a -T list).
    allowEmpty?: boolean
    // What reading the -T lists already said, and the status it came to.
    leading?: readonly string[]
    leadingStatus?: number
    // The archive goes through a compressor, which hides it from the walk's
    // check that it is not its own member.
    compressed?: boolean
    // Opens the archive empty before the walk, as GNU does, so the walk
    // meets it; absent for one that already stands.
    makeArchive?: () => Promise<void>
    // For each operand, whether its subtree goes in with it; one typed
    // after --no-recursion goes in alone, one past the end with its subtree.
    recursion?: readonly boolean[]
  },
): Promise<CreateResult> {
  if (paths.length === 0 && deps.allowEmpty !== true) return refusal([EMPTY_ARCHIVE, USAGE_HINT])
  const absolute = deps.absolute === true
  const directoryErrors = await checkDirectories(deps.directories ?? [], deps.isDir, deps.stat)
  if (directoryErrors.length > 0) return refusal(directoryErrors)
  if (deps.makeArchive !== undefined) await deps.makeArchive()
  const members: Member[] = []
  const notices: Notice[] = (deps.leading ?? []).map((line) => ({ line, before: 0 }))
  const dropped: string[] = []
  let exitCode = deps.leadingStatus ?? 0
  // GNU records the name a file goes by, the first time it meets the file,
  // for a run that may meet it twice: one naming more than one operand or
  // following links. It says once for each prefix such a name lost.
  const linking = paths.length > 1 || deps.dereference
  const linked: string[] = []
  const known = new Set<string>()
  const say = (line: string): void => {
    notices.push({ line, before: members.length })
  }
  const announce = (spelled: string): void => {
    const prefix = absolute ? '' : stripPrefix(spelled)[1]
    if (prefix === '' || dropped.includes(prefix)) return
    dropped.push(prefix)
    say(removingLeading(prefix))
  }
  const alone = new Set(paths.filter((_, index) => deps.recursion?.[index] === false))
  const stat = statOperands(
    deps.stat,
    paths,
    deps.links ?? null,
    deps.mounts ?? null,
    deps.walk.reads,
    (path) => !alone.has(path),
  )
  for (const [index, path] of paths.entries()) {
    if (path.walkError !== null) {
      // The walk refused the operand before tar ran (the empty name, a
      // link loop), so nothing is there to scan; the prefix it would strip
      // is still announced first, as for any operand it cannot stat.
      if (path.rawPath === '') say(EMPTY_MEMBER)
      const trimmed = rstripSlash(path.rawPath)
      announce(trimmed === '' ? path.rawPath : trimmed)
      say(cannot(path.rawPath, 'stat', String(fsStrerror(walkRefusal(path)))))
      exitCode = CREATE_ERROR_EXIT
      continue
    }
    // GNU strips a trailing slash off the operand before naming the
    // member, and re-adds one only for a member that really is a
    // directory: `tar -cf a.tar dlink/` stores `dlink`, the symlink,
    // exactly as `tar -cf a.tar dlink` does.
    const trimmedRaw = rstripSlash(path.rawPath)
    const raw = trimmedRaw === '' ? path.rawPath : trimmedRaw
    const base = rstripSlash(path.virtual) || '/'
    const scan = await scanOperand(path, {
      stat,
      walk: deps.walk.subtree,
      links: deps.links ?? null,
      mounts: deps.mounts ?? null,
      dereference: deps.dereference,
      recurse: deps.recursion?.[index] ?? true,
    })
    // GNU announces the prefix it refuses to store before it reports what
    // it could not read, and keeps both in operand order — a later
    // operand's notice must not jump ahead of an earlier operand's error.
    // The operand's own spelling carries the prefix even when nothing
    // under it can be archived, which is why `tar -cf a.tar sub/../missing`
    // still announces `sub/../`.
    announce(raw)
    // Each name is then stripped on its own, so one operand can owe two
    // notices: `tar -cf a.tar ..` drops `..` from the directory and `../`
    // from everything under it.
    const closed = new Set(
      scan.problems.filter((problem) => problem.unreadable === true).map((problem) => problem.path),
    )
    const named = scan.entries
      .filter((entry) => entry.kind !== 'dir' || !closed.has(entry.namePath))
      .map((entry) => {
        const spelled = respellOne(entry.namePath, base, raw)
        return [memberName(spelled, entry.kind, absolute), spelled, entry] as const
      })
    const heard: [string, string][] = []
    for (const problem of scan.problems) {
      const shown = respellOne(problem.path, base, raw)
      // A link followed onto another mount is a crossing too, which
      // --one-file-system leaves unreported, as in GNU.
      if (deps.oneFileSystem === true && problem.reason === OTHER_FILESYSTEM) continue
      if (outOfReach(memberName(shown, 'file', absolute), deps.exclude)) continue
      let line: string
      if (problem.unreadable === true) {
        // A directory the walk could not open: GNU names it, leaves it out
        // of the archive, and fails the run.
        line = cannot(shown, 'open', problem.reason ?? '')
        exitCode = CREATE_ERROR_EXIT
      } else if (problem.fatal !== true) {
        line = `tar: ${shown}: ${problem.reason ?? ''}`
      } else if (!scan.missing && problem.reason === posixPhrase('ENOENT')) {
        line = `tar: ${shown}: ${VANISHED}`
        exitCode = Math.max(exitCode, VANISHED_EXIT)
      } else {
        line = cannot(shown, 'stat', problem.reason ?? '')
        exitCode = CREATE_ERROR_EXIT
      }
      heard.push([walkKey(problem.path), line])
    }
    if (scan.missing) {
      for (const [, line] of heard) say(line)
      continue
    }
    for (const crossing of deps.oneFileSystem === true ? [] : scan.crossings) {
      const shown = memberName(respellOne(crossing, base, raw), 'dir', absolute)
      heard.push([walkKey(crossing), `tar: ${shown}: ${OTHER_FILESYSTEM}`])
    }
    heard.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    let told = 0
    const keep = new Set(
      pruned(
        named.map(([name]) => name),
        deps.exclude,
      ),
    )
    for (const [name, spelled, entry] of named) {
      const key = walkKey(entry.namePath)
      for (let next = heard[told]; next !== undefined && next[0] < key; next = heard[told]) {
        say(next[1])
        told += 1
      }
      announce(spelled)
      if (!keep.has(name)) continue
      const read = entry.read ?? null
      if (
        deps.compressed !== true &&
        deps.archive.rawPath !== '-' &&
        read !== null &&
        read.virtual === deps.archive.virtual
      ) {
        say(`tar: ${spelled}: ${SELF_DUMP}`)
        continue
      }
      const [recorded, mode] = await recordedStamp(
        deps.stat,
        read ?? entry.stamped ?? null,
        entry.found,
      )
      const mtime = entry.kind === 'link' ? linkTime(deps.links ?? null, entry.namePath) : recorded
      members.push({
        name,
        kind: entry.kind,
        path: read,
        target: entry.target ?? '',
        spelled,
        size: entry.size ?? null,
        mtime,
        mode,
      })
      const source = read !== null ? read.virtual : entry.namePath
      if (linking && entry.kind === 'file' && !known.has(source)) {
        known.add(source)
        const lost = absolute ? '' : stripPrefix(spelled)[1]
        if (lost !== '' && !linked.includes(lost)) {
          linked.push(lost)
          say(removingLeading(lost, 'hard link targets'))
        }
      }
    }
    for (const [, line] of heard.slice(told)) say(line)
  }
  return { members, notices, exitCode, write: true }
}
