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

import { posixRegex } from '../../rs/regex.ts'
import { byteView } from '../../shell/bytes.ts'
import { FileType, LINK_TARGET_KEY, MetadataFields, type FileStat } from '../../types.ts'
import { inMtimeWindow, isoTimestamp } from '../../utils/dates.ts'
import { fnmatch } from '../../utils/fnmatch.ts'
import { CycleError, respellOne } from '../../utils/path.ts'
import { rstripSlash, stripSlash } from '../../utils/slash.ts'
import { DIR_SIZE, TYPE_CHARS, idNumber, linkCount, posixMode } from '../../utils/stat_view.ts'
import { ELSE_PLACE, QUIT_PLACE } from './types.ts'
import type {
  Effects,
  FindEntry,
  Ids,
  Name,
  NoOwner,
  Or,
  Owner,
  Path,
  PredNode,
  PrintfKind,
  Regex,
} from './types.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.core.generic.find_eval')

const ACCESS_BITS = { r: 0o400, w: 0o200, x: 0o100 } as const
const PERMISSION_BITS = 0o7777
const NON_LITERAL_CHARACTER = /[^A-Za-z0-9._/-]/

/**
 * The path `-path` and `-regex` read: the entry as `find` prints it under
 * the start point the node was bound to.
 */
export function shownPath(node: Path | Regex, key: string): string {
  const shown = displayPath(node.prefix ?? '', key)
  return node.root ? respellOne(shown, node.root, node.raw ?? '') : shown
}

class LiteralOr implements Or {
  readonly op = 'or'
  readonly kids: PredNode[]
  readonly #first: Name | Path
  readonly #literals: ReadonlySet<string>

  constructor(kids: readonly (Name | Path)[], first: Name | Path) {
    this.kids = [...kids]
    this.#first = first
    this.#literals = new Set(
      kids.map((kid) => (first.icase === true ? kid.pattern.toLowerCase() : kid.pattern)),
    )
  }

  matches(entry: FindEntry): boolean {
    const first = this.#first
    const text = first.op === 'path' ? shownPath(first, entry.key) : entry.name
    return this.#literals.has(first.icase === true ? text.toLowerCase() : text)
  }
}

/** Group adjacent literal tests of the same bound subject and case mode. */
function groupLiteralArms(kids: PredNode[]): Or {
  const grouped: PredNode[] = []
  const run: (Name | Path)[] = []

  const flush = (): void => {
    const first = run[0]
    if (first !== undefined && run.length > 1) grouped.push(new LiteralOr(run, first))
    else grouped.push(...run)
    run.length = 0
  }

  for (const kid of kids) {
    if ((kid.op !== 'name' && kid.op !== 'path') || NON_LITERAL_CHARACTER.test(kid.pattern)) {
      flush()
      grouped.push(kid)
      continue
    }
    const first = run[0]
    if (
      first !== undefined &&
      (kid.op !== first.op || (kid.icase === true) !== (first.icase === true))
    )
      flush()
    run.push(kid)
  }
  flush()
  const first = grouped[0]
  if (grouped.length === 1 && first instanceof LiteralOr) return first
  return { op: 'or', kids: grouped }
}

function glob(text: string, pattern: string, icase: boolean): boolean {
  return icase ? fnmatch(text.toLowerCase(), pattern.toLowerCase()) : fnmatch(text, pattern)
}

function linkTarget(st: FileStat | null | undefined): string | null {
  if (st?.type !== FileType.SYMLINK) return null
  const target = st.extra[LINK_TARGET_KEY]
  return typeof target === 'string' ? target : null
}

// The time one test reads: the walk's mtime, or the access or change time
// the entry's stat holds, which falls back to the mtime as `stat`'s does for
// a backend that keeps only that one.
function stamp(entry: FindEntry, field: 'm' | 'a' | 'c'): number | null {
  if (field === 'm') return entry.mtime ?? null
  const st = entry.stat
  if (st === null || st === undefined) return null
  const other = field === 'a' ? st.atime : st.ctime
  return other ? isoTimestamp(other) : (entry.mtime ?? null)
}

const SECONDS_PER_DAY = 86400

// The id an entry's owner or group is: its own, else the session's; a name
// a backend reported, through the database, null where the database lacks
// it.
function ownerId(value: number | string | null, group: boolean, ids: Ids): number | null {
  if (value === null) return group ? ids.gid : ids.uid
  if (typeof value === 'number') return value
  const names = group ? ids.groups : ids.users
  return idNumber(value) ?? (Object.hasOwn(names, value) ? (names[value] ?? null) : null)
}

function count(st: FileStat, field: 'links' | 'uid' | 'gid' | 'inum', ids: Ids): number | null {
  // No backend here numbers its files, as `stat %i` says.
  if (field === 'inum') return null
  if (field === 'links') return linkCount(st)
  const group = field === 'gid'
  return ownerId(group ? st.gid : st.uid, group, ids)
}

function owns(node: Owner, st: FileStat): boolean {
  return ownerId(node.group ? st.gid : st.uid, node.group, node.ids) === node.id
}

function nameless(node: NoOwner, st: FileStat | null): boolean {
  if (st === null) return false
  const value = node.group ? st.gid : st.uid
  if (typeof value === 'string' && idNumber(value) === null) return false
  const id = ownerId(value, node.group, node.ids)
  return id !== null && !Object.values(node.group ? node.ids.groups : node.ids.users).includes(id)
}

// The answer of a test that reads only the entry, null for a node that is
// not one.
function test(node: PredNode, entry: FindEntry): boolean | null {
  const st = entry.stat ?? null
  switch (node.op) {
    case 'name':
      return glob(entry.name, node.pattern, node.icase)
    case 'path':
      return glob(shownPath(node, entry.key), node.pattern, node.icase === true)
    case 'regex':
      return node.hits.get(entry.key) ?? false
    case 'type':
      return entry.kind === node.kind
    case 'xtype':
      return (entry.xkind ?? entry.kind) === node.kind
    case 'lname': {
      const target = linkTarget(st)
      return target !== null && glob(target, node.pattern, node.icase)
    }
    case 'perm': {
      if (st === null) return false
      const mode = posixMode(st) & PERMISSION_BITS
      if (node.bits === 'exact') return mode === node.mode
      if (node.bits === 'all') return (mode & node.mode) === node.mode
      return node.mode === 0 || (mode & node.mode) !== 0
    }
    case 'count': {
      const value = st === null ? null : count(st, node.field, node.ids)
      if (value === null) return false
      if (node.cmp === '+') return value > node.count
      if (node.cmp === '-') return value < node.count
      return value === node.count
    }
    case 'used': {
      const st = entry.stat
      if (st === null || st === undefined) return false
      const accessed = isoTimestamp(st.atime ?? st.modified)
      const changed = isoTimestamp(st.ctime ?? st.modified)
      if (accessed === null || changed === null) return false
      const days = (accessed - changed) / SECONDS_PER_DAY
      if (node.cmp === '+') return days > node.days
      if (node.cmp === '-') return days < node.days
      return node.days - 1 < days && days < node.days
    }
    case 'owner':
      return st !== null && owns(node, st)
    case 'nouser':
      return nameless(node, st)
    case 'access': {
      // access(2) follows a link: a live one answers with what it leads to,
      // which the walk read as the entry's target.
      const held = st !== null && st.type === FileType.SYMLINK ? (entry.target ?? null) : st
      if (held === null) return false
      return (posixMode(held) & ACCESS_BITS[node.mode]) !== 0
    }
    case 'size': {
      // An entry the walk could not stat has no size to compare.
      if (entry.kind !== 'd' && st === null) return false
      const size = entry.kind === 'd' || st === null ? DIR_SIZE : (st.size ?? 0)
      return !((node.min !== null && size < node.min) || (node.max !== null && size > node.max))
    }
    case 'empty':
      return entry.isEmpty === true
    case 'samefile':
      if (node.real === null) return entry.key === node.path
      try {
        return node.real(entry.key).includes(node.path)
      } catch (err) {
        if (!(err instanceof CycleError)) throw err
        logger.debug?.(`find: ${entry.key} leads nowhere: ${String(err)}`)
        return false
      }
    default:
      return null
  }
}

// Whether the expression holds for one entry, recording what it did.
// Evaluation short-circuits the way GNU's does (`-a` stops at the first
// false, `-o` at the first true), so an action or a prune is reached
// exactly when the reference would reach it, and nothing runs after a `-quit`. The
// tests and connectives every entry meets are told apart first.
export function evaluate(node: PredNode, entry: FindEntry, effects: Effects): boolean {
  const answer = test(node, entry)
  if (answer !== null) return answer
  switch (node.op) {
    case 'not':
      return !evaluate(node.kid, entry, effects)
    case 'and': {
      const mark = effects.deferred.length
      for (const kid of node.kids) {
        const before = effects.deferred.length
        if (!evaluate(kid, entry, effects)) {
          // Had an earlier factor's undecided test failed, the chain would
          // have ended there with this same answer, so those tests decide
          // nothing; the failing factor's own may (`! -mtime 1` flips with
          // its mtime).
          effects.deferred.splice(mark, before - mark)
          return false
        }
        if (effects.quit === true) return true
      }
      return true
    }
    case 'or': {
      if (node instanceof LiteralOr && effects.quit !== true) return node.matches(entry)
      const mark = effects.deferred.length
      for (const kid of node.kids) {
        const before = effects.deferred.length
        if (evaluate(kid, entry, effects)) {
          effects.deferred.splice(mark, before - mark)
          return true
        }
        if (effects.quit === true) return false
      }
      return false
    }
    case 'quit':
      if (effects.awaits === true) effects.reached.push(QUIT_PLACE)
      else node.fired.push(entry.key)
      effects.quit = true
      return true
    case 'true':
      return true
    case 'action':
      effects.reached.push(node.index)
      if (node.kind === 'delete') {
        effects.awaits = true
        effects.deletes = [...(effects.deletes ?? []), node.index]
        return effects.failing?.has(node.index) !== true
      }
      if (node.kind === 'exec' && !node.batch) effects.awaits = true
      return true
    case 'prune':
      // Only a directory has contents to skip; a file key that is also a
      // directory prefix (an object store allows both) must not drop what
      // sits under the directory.
      effects.pruned = effects.pruned || entry.kind === 'd'
      return true
    case 'mtime': {
      // An entry the walk fetched no time for passes here and meets the
      // expression's flat window afterwards; the test is recorded so a
      // `-prune` skipped on its strength still counts.
      const at = stamp(entry, node.field ?? 'm')
      if (at === null) {
        effects.deferred.push(node)
        return true
      }
      return inMtimeWindow(at, node.lo, node.hi)
    }
    default:
      throw new TypeError(`unknown predicate node: ${JSON.stringify(node)}`)
  }
}

// Display path for a mount-relative key, as `find` prints it: the mount
// root maps to the bare prefix, everything else joins with one slash.
export function displayPath(prefix: string, key: string): string {
  if (!prefix) return key
  const rel = stripSlash(key)
  return rel === '' ? prefix : `${prefix}/${rel}`
}

// Copy of a predicate tree bound to one start point. `-path` matches the
// row as printed, but backend find ops evaluate entries by mount-relative
// key; stamping the prefix and the operand's spelling onto the tree keeps
// the evaluation site prefix-free (#396).
export function bindTree(node: PredNode, prefix: string, root = '', raw = ''): PredNode {
  switch (node.op) {
    case 'path':
      return { ...node, prefix, root, raw }
    case 'regex':
      return { ...node, prefix, root, raw, hits: new Map() }
    case 'quit':
      return { op: 'quit', fired: [] }
    case 'not':
      return { op: 'not', kid: bindTree(node.kid, prefix, root, raw) }
    case 'and':
      return { op: 'and', kids: node.kids.map((kid) => bindTree(kid, prefix, root, raw)) }
    case 'or':
      return groupLiteralArms(node.kids.map((kid) => bindTree(kid, prefix, root, raw)))
    default:
      return node
  }
}

function nodes(node: PredNode): PredNode[] {
  if (node.op === 'not') return [node, ...nodes(node.kid)]
  if (node.op === 'and' || node.op === 'or') return [node, ...node.kids.flatMap(nodes)]
  return [node]
}

/** Combine the fields every branch can read, including negated tests. */
export function treeMetadataFields(node: PredNode): MetadataFields {
  let fields: MetadataFields = MetadataFields.BASIC
  for (const test of nodes(node)) {
    switch (test.op) {
      case 'and':
      case 'or':
      case 'not':
      case 'true':
      case 'name':
      case 'path':
      case 'regex':
      case 'type':
        break
      case 'size':
      case 'empty':
        fields |= MetadataFields.SIZE
        break
      case 'mtime':
        // Access and change times fall back to the modification time.
        fields |= MetadataFields.MODIFIED
        if (test.field === 'a') fields |= MetadataFields.ATIME
        if (test.field === 'c') fields |= MetadataFields.CTIME
        break
      case 'used':
        fields |= MetadataFields.MODIFIED | MetadataFields.ATIME | MetadataFields.CTIME
        break
      case 'perm':
        fields |= MetadataFields.MODE
        break
      case 'owner':
      case 'nouser':
        fields |= test.group ? MetadataFields.GID : MetadataFields.UID
        break
      case 'count':
        if (test.field === 'links') fields |= MetadataFields.NLINK
        else if (test.field === 'uid') fields |= MetadataFields.UID
        else if (test.field === 'gid') fields |= MetadataFields.GID
        else return MetadataFields.ALL
        break
      case 'lname':
        fields |= MetadataFields.EXTRA
        break
      default:
        // Actions, link traversal and unknown tests keep the full stat.
        return MetadataFields.ALL
    }
  }
  return fields
}

/** Whether the tree holds a node of one of `ops`. */
export function treeHas(node: PredNode, ops: readonly PredNode['op'][]): boolean {
  return nodes(node).some((n) => ops.includes(n.op))
}

/**
 * Whether the tree holds an action, `-quit` among them: the reference prints no row
 * of its own for an expression that has one.
 */
export function treeHasAction(node: PredNode): boolean {
  return treeHas(node, ['action', 'quit'])
}

export function treeHasTime(node: PredNode): boolean {
  return treeHas(node, ['mtime'])
}

/**
 * Whether a test reads the entry's stat: a time, its mode, links, owner or
 * a link's target.
 */
export function treeReadsStat(node: PredNode): boolean {
  return treeHas(node, [
    'mtime',
    'size',
    'perm',
    'count',
    'used',
    'owner',
    'nouser',
    'access',
    'lname',
  ])
}

/** Whether the expression holds a `-delete`. Mirrors Python's `tree_deletes`. */
export function treeDeletes(node: PredNode): boolean {
  return nodes(node).some((n) => n.op === 'action' && n.kind === 'delete')
}

/**
 * Whether a test reads what is on the other side of a link (`-xtype`, and
 * the access tests a live link answers through).
 */
export function treeReadsLink(node: PredNode): boolean {
  return treeHas(node, ['xtype', 'access'])
}

/** Whether a `-quit` in the evaluated tree was reached. */
export function quitFired(node: PredNode): boolean {
  return nodes(node).some((n) => n.op === 'quit' && n.fired.length > 0)
}

/**
 * Answer every `-regex` in the tree for the entries named, ahead of the
 * evaluation that reads them. Each node's expression is compiled once
 * (`posixRegex` caches it) and must match the whole printed path: the
 * leftmost-longest match from its first byte reaches its last. An entry
 * already answered is not searched again.
 */
export async function primeRegexes(node: PredNode, keys: Iterable<string>): Promise<void> {
  const regexes = nodes(node).filter((n): n is Regex => n.op === 'regex')
  if (regexes.length === 0) return
  const wanted = [...keys]
  for (const rx of regexes) {
    const compiled = posixRegex(
      byteView(rx.pattern, rx.utf8),
      rx.extended,
      rx.dialect,
      rx.icase,
      rx.utf8,
    )
    for (const key of wanted) {
      if (rx.hits.has(key)) continue
      const subject = byteView(shownPath(rx, key), rx.utf8)
      const groups = await compiled.search(subject)
      const whole = groups?.[0]
      rx.hits.set(key, whole?.[0] === 0 && whole[1] === subject.length)
    }
  }
}

export function treeHasPrune(node: PredNode): boolean {
  if (node.op === 'prune') return true
  if (node.op === 'not') return treeHasPrune(node.kid)
  if (node.op === 'and' || node.op === 'or') return node.kids.some(treeHasPrune)
  return false
}

// The tree with every `-prune` made inert. GNU: `-prune` does nothing when
// `-depth` is in effect, since a directory's contents are visited before
// the directory itself.
export function withoutPrune(node: PredNode): PredNode {
  switch (node.op) {
    case 'prune':
      return { op: 'true' }
    case 'not':
      return { op: 'not', kid: withoutPrune(node.kid) }
    case 'and':
      return { op: 'and', kids: node.kids.map(withoutPrune) }
    case 'or':
      if (node instanceof LiteralOr) return node
      return { op: 'or', kids: node.kids.map(withoutPrune) }
    default:
      return node
  }
}

// The tree with every time test false. An entry that reports no mtime once
// asked passes no time test, the way the flat window admits no such row, so
// it matches and reaches the prunes it would with every test false.
export function timeTestsFailing(node: PredNode): PredNode {
  switch (node.op) {
    case 'mtime':
      return { op: 'not', kid: { op: 'true' } }
    case 'not':
      return { op: 'not', kid: timeTestsFailing(node.kid) }
    case 'and':
      return { op: 'and', kids: node.kids.map(timeTestsFailing) }
    case 'or':
      if (node instanceof LiteralOr) return node
      return { op: 'or', kids: node.kids.map(timeTestsFailing) }
    default:
      return node
  }
}

export function treeHasEmpty(node: PredNode): boolean {
  if (node.op === 'empty') return true
  if (node.op === 'not') return treeHasEmpty(node.kid)
  if (node.op === 'and' || node.op === 'or') return node.kids.some(treeHasEmpty)
  return false
}

// Add, for each -delete the entry can reach, what it goes on to when that
// one fails: an ELSE_PLACE, the -delete's own place, then the actions the
// expression reaches past it once it is false. What follows a -delete
// depends on where it stands in the expression and on its outcome alone,
// never on how the entry came to it, so one evaluation a -delete answers
// for all of them: the one where it fails as the ones before it went, and
// every -delete after it succeeds. Those get what follows their own failure
// the same way, as do the ones a failure first leads to. Mirrors Python's
// `_otherwise`.
function otherwise(tree: PredNode, entry: FindEntry, effects: Effects): void {
  const pending: [number, ReadonlySet<number>][] = (effects.deletes ?? []).map((place) => [
    place,
    new Set<number>(),
  ])
  const seen = new Set<number>()
  for (let next = pending.shift(); next !== undefined; next = pending.shift()) {
    const [place, failed] = next
    if (seen.has(place)) continue
    seen.add(place)
    const failing = new Set([...failed, place])
    const other: Effects = { reached: [], pruned: false, deferred: [], failing }
    evaluate(tree, entry, other)
    const after = other.reached.slice(other.reached.indexOf(place) + 1)
    if (after.length > 0) effects.reached.push(ELSE_PLACE, place, ...after)
    const deleted = other.deletes ?? []
    for (const late of deleted.slice(deleted.indexOf(place) + 1)) pending.push([late, failing])
  }
}

// Whether `find` reports the entry, and whether a walk stays out of it. With
// no action in the tree the rows are the entries the whole expression holds
// for, GNU's implicit `-print`. With one, they are the entries an action
// reached: `-path ./skip -prune -o -type f -print` holds for `./skip` but
// never prints it. `-mindepth` applies neither tests nor actions above its
// level, so a shallow directory is not pruned either. A directory is pruned
// when the evaluation reached a `-prune`, or passed every one on the
// strength of a time test it carried no time for (`-mtime 1 -o -prune`),
// since that time may send it into one: the most a walk without it can say.
// `acts` is whether the tree holds an action, for a walk that works it out
// once for every entry; `reached` receives the places of the actions the
// entry reached, in order.
export function verdict(
  entry: FindEntry,
  tree: PredNode,
  minDepth: number | null | undefined,
  acts = treeHasAction(tree),
  reached?: number[],
): [boolean, boolean] {
  if (minDepth !== null && minDepth !== undefined && entry.depth < minDepth) return [false, false]
  const effects: Effects = { reached: [], pruned: false, deferred: [] }
  const matched = evaluate(tree, entry, effects)
  if (reached !== undefined) {
    otherwise(tree, entry, effects)
    reached.push(...effects.reached)
  }
  const pruned =
    effects.pruned || (entry.kind === 'd' && effects.deferred.length > 0 && treeHasPrune(tree))
  return [acts ? effects.reached.length > 0 : matched, pruned]
}

// Whether `find` reports the entry (`verdict`).
export function keep(
  entry: FindEntry,
  tree: PredNode,
  minDepth: number | null | undefined,
  acts = treeHasAction(tree),
  reached?: number[],
): boolean {
  return verdict(entry, tree, minDepth, acts, reached)[0]
}

// Basename of a find start path, as GNU prints and matches it. Single source
// of truth for the start path's own name across every backend find op; reads
// `path.virtual` so the name is correct whether the start is the mount root
// or a nested directory. Returns '' for the bare root '/'.
export function startBasename(virtual: string): string {
  return rstripSlash(virtual).split('/').pop() ?? ''
}

interface EmitStartPathOptions {
  kind: FindEntry['kind']
  isEmpty?: boolean | null
  exists: boolean
  tree: PredNode
  maxDepth: number | null | undefined
  minDepth: number | null | undefined
  size?: number | null | undefined
  minSize?: number | null | undefined
  maxSize?: number | null | undefined
  // Epoch-second mtime for the tree's time tests; null when unknown.
  mtime?: number | null | undefined
  // The start path's stat, for the tests that read one.
  stat?: FileStat | null | undefined
  // Receives the places of the actions the start path reached, in order.
  reached?: number[] | undefined
}

// Append the search start path to results when it matches. Shared by every
// backend find op so the start path is emitted uniformly: bare `find <dir>`,
// `-type d` on the root, `-maxdepth 0`, `-mindepth 0`, and `-name` against the
// start's own basename all behave the same everywhere. A directory start path
// contributes `DIR_SIZE` to `-size` filtering, the size `ls -l` shows for it
// and GNU compares on ext4. A file start with an unknown size skips the
// filter.
export function emitStartPath(
  results: string[],
  startKey: string,
  startName: string,
  opts: EmitStartPathOptions,
): void {
  if (!opts.exists) return
  if (opts.maxDepth !== null && opts.maxDepth !== undefined && opts.maxDepth < 0) return
  const entry: FindEntry = {
    key: startKey,
    name: startName,
    kind: opts.kind,
    depth: 0,
    isEmpty: opts.isEmpty ?? null,
    mtime: opts.mtime ?? null,
    stat: opts.stat ?? null,
  }
  const found: number[] = []
  if (!keep(entry, opts.tree, opts.minDepth, undefined, found)) return
  if (
    (opts.minSize !== null && opts.minSize !== undefined) ||
    (opts.maxSize !== null && opts.maxSize !== undefined)
  ) {
    // Unknown rendered sizes count as zero, like walked entries.
    const effective = opts.kind === 'f' ? (opts.size ?? 0) : opts.kind === 'd' ? DIR_SIZE : 0
    if (opts.minSize !== null && opts.minSize !== undefined && effective < opts.minSize) return
    if (opts.maxSize !== null && opts.maxSize !== undefined && effective > opts.maxSize) return
  }
  results.push(startKey)
  opts.reached?.push(...found)
}

interface BuildTreeOptions {
  name?: string | null | undefined
  iname?: string | null | undefined
  pathPattern?: string | null | undefined
  type?: string | null | undefined
  nameExclude?: string | null | undefined
  orNames?: string[] | null | undefined
  empty?: boolean | null | undefined
}

export function buildTree(opts: BuildTreeOptions): PredNode {
  const kids: PredNode[] = []
  if (opts.orNames !== null && opts.orNames !== undefined && opts.orNames.length > 0) {
    kids.push({
      op: 'or',
      kids: opts.orNames.map((pat) => ({ op: 'name', pattern: pat, icase: false })),
    })
  } else if (opts.name !== null && opts.name !== undefined) {
    kids.push({ op: 'name', pattern: opts.name, icase: false })
  }
  if (opts.iname !== null && opts.iname !== undefined) {
    kids.push({ op: 'name', pattern: opts.iname, icase: true })
  }
  if (opts.pathPattern !== null && opts.pathPattern !== undefined) {
    kids.push({ op: 'path', pattern: opts.pathPattern })
  }
  if (opts.type !== null && opts.type !== undefined) {
    kids.push({ op: 'type', kind: opts.type })
  }
  if (opts.nameExclude !== null && opts.nameExclude !== undefined) {
    kids.push({ op: 'not', kid: { op: 'name', pattern: opts.nameExclude, icase: false } })
  }
  if (opts.empty === true) {
    kids.push({ op: 'empty' })
  }
  const [first, ...rest] = kids
  if (first === undefined) return { op: 'true' }
  if (rest.length === 0) return first
  return { op: 'and', kids }
}

// The predicate tree for a FindArgs bag: the pre-built expression tree
// when present, otherwise the flag-form fields. Single source of truth for
// the fallback every backend find op used to hand-roll.
export function argsToTree(options: {
  name?: string | null
  iname?: string | null
  pathPattern?: string | null
  type?: string | null
  nameExclude?: string | null
  orNames?: string[] | null
  empty?: boolean | null
  tree?: PredNode | null
}): PredNode {
  return (
    options.tree ??
    buildTree({
      name: options.name,
      iname: options.iname,
      pathPattern: options.pathPattern,
      type: options.type,
      nameExclude: options.nameExclude,
      orNames: options.orNames,
      empty: options.empty,
    })
  )
}

// Map one respelled display row back to its virtual path: the inverse of
// respellRaw, for the stat probe.
export function unrespellRaw(row: string, virtual: string, raw: string): string {
  if (raw === '' || raw === virtual) return row
  if (row === raw) return virtual
  const stem = raw.endsWith('/') ? raw : raw + '/'
  if (row.startsWith(stem)) {
    const base = rstripSlash(virtual)
    return base + '/' + row.slice(stem.length)
  }
  return row
}

/** The one-letter kind a -printf %y/%Y directive renders for a stat. */
export function printfKind(st: FileStat): PrintfKind {
  return TYPE_CHARS[st.type] ?? 'f'
}
