import type { PathPattern, RepoLocation } from './types.ts'
import { INT_VALUE } from '../../../spec/constants.ts'
import type { FlagView } from '../../../spec/flag_view.ts'
import { ignoredSubmodules, kindOf, pairRenames, submodulePaths } from './changes.ts'
import { combinedLines } from './combined.ts'
import {
  GITLINK_MODE,
  IGNORE_ALL,
  IGNORE_UNTRACKED,
  RIGHT_MARK,
  TEMPLATE_KINDS,
  TERMINATED_KINDS,
  TREE_MODE,
  UNMERGED,
} from './constants.ts'
import { GitError, DiffFilterError, UsageError } from './errors.ts'
import { pathspecSelects } from './pathspec.ts'
import { blobData, DEV_NULL, entryId, filePatch, HUNK_CONTEXT, OID_HEX, shortOid } from './patch.ts'
import { quotePath } from './render.ts'
import { deltas, shownSides, type Delta, type Side } from './rows.ts'
import {
  abbreviatedIds,
  abbrevWidth,
  type CommitDisplay,
  type CommitFacts,
  commitHeader,
  type Cut,
  type Decorations,
  type ReflogEntry,
} from './format.ts'
import { maybeBool } from './util.ts'
import {
  Abbreviator,
  commitFacts,
  configBool,
  configValues,
  readConfig,
  type Repo,
  storedItems,
} from './repo.ts'
import { decoded, readable, shownEntries } from './seen.ts'
import { BINARY_SNIFF, STAT_WIDTH, diffstat, statTable, type FileStat } from './summary.ts'
import { matches, type Pickaxe } from './pickaxe.ts'
import { treeEntries, type Tree, type TreeEntry } from './tree.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import { decodeText } from '../../../../shell/bytes.ts'

const RENAME_SCORE = 50
const MAX_CONTEXT = 2 ** 31 - 1
const CHANGE_CLASSES = 'ACDMRTUXB'
// What a combined diff's mode line starts with; `log --graph` prints that line
// with no graph in front of it.
export const COMBINED_MODE = 'mode '

/** One interpretation of Git diff options, shared by all tree readers. */
export interface DiffFlags {
  nameOnly: boolean
  nameStatus: boolean
  stat: boolean
  statWidth?: number
  statNameWidth?: number
  statCount?: number
  ignore?: string
  numstat: boolean
  shortstat: boolean
  summary: boolean
  patch: boolean
  noPatch: boolean
  check: boolean
  terminator: string
  renames: number | null
  merge: string
  raw: boolean
  abbrev: boolean
  functionContext: boolean
  forceText: boolean
  context: number
  quotePathFully: boolean
  pathspecs: readonly PathPattern[]
  pickaxe?: Pickaxe | null
  diffFilter?: readonly [ReadonlySet<string>, boolean] | null
  prefixes?: readonly [string, string]
  indexWidth?: number | null
  rawWidth?: number | null
  workTree?: boolean
  reversedSides?: boolean
  relative?: string
  binary?: boolean
  submodules?: string
  sameAsIndex?: ReadonlySet<string>
  unmerged?: ReadonlyMap<string, readonly [TreeEntry | null, TreeEntry | null, TreeEntry | null]>
}

/**
 * A `--diff-filter` value as the classes it keeps. Capitals keep a class and
 * small letters drop one, so only small letters start from every class. `*`
 * keeps a whole comparison when any of its paths matches.
 */
export function diffFilterOf(
  spelled: string | undefined,
): readonly [ReadonlySet<string>, boolean] | null {
  if (spelled === undefined || spelled === '') return null
  const letters = Array.from(spelled).filter((char) => char !== '*')
  const star = spelled.includes('*')
  const dropsOnly = letters.length > 0 && letters.every((char) => char !== char.toUpperCase())
  const chosen = new Set<string>(dropsOnly ? CHANGE_CLASSES : '')
  for (const char of letters) {
    const upper = char.toUpperCase()
    if (!CHANGE_CLASSES.includes(upper)) throw new DiffFilterError(char, spelled)
    if (char === upper) chosen.add(char)
    else chosen.delete(upper)
  }
  return [chosen, star]
}

/** The changes `--diff-filter` keeps. */
export function filtered(rows: Change[], flags: DiffFlags): Change[] {
  if (flags.diffFilter === undefined || flags.diffFilter === null) return rows
  const [chosen, star] = flags.diffFilter
  const kept = rows.filter((row) => chosen.has(row.status))
  return star ? (kept.length ? rows : []) : kept
}

/** The `diff` variables that choose a patch's prefixes. */
export async function prefixConfig(repo: Repo): Promise<Record<string, string | undefined>> {
  const config = await readConfig(repo.vfs, repo.location)
  const out: Record<string, string | undefined> = {}
  for (const name of ['noprefix', 'srcprefix', 'dstprefix'])
    out[name] = config.get(`diff.${name}`)?.at(-1)
  return out
}

function prefixesOf(
  fl: FlagView,
  settings: Record<string, string | undefined>,
): readonly [string, string] {
  let source = 'a/'
  let target = 'b/'
  if (settings.noprefix !== undefined && maybeBool(settings.noprefix) === true) {
    source = ''
    target = ''
  }
  source = settings.srcprefix ?? source
  target = settings.dstprefix ?? target
  for (const [name, value] of fl.occurrences(
    'no_prefix',
    'default_prefix',
    'src_prefix',
    'dst_prefix',
  )) {
    if (name === 'no_prefix') {
      source = ''
      target = ''
    } else if (name === 'default_prefix') {
      source = 'a/'
      target = 'b/'
    } else if (name === 'src_prefix' && typeof value === 'string') source = value
    else if (name === 'dst_prefix' && typeof value === 'string') target = value
  }
  return fl.asBool('R') ? [target, source] : [source, target]
}

/**
 * What a path starts with to be shown, and is printed without. A bare
 * `--relative` is the folder the line runs in. A value is taken as typed, so
 * `--relative=d` shows `d/a` and `dx/a` alike (git 2.50.1).
 *
 * @param fl parsed flags
 * @param location the discovered repository
 * @param configured what `diff.relative` says
 */
function relativeTo(fl: FlagView, location: RepoLocation, configured: boolean): string {
  const folder = location.prefix ?? ''
  let relative = configured ? folder : ''
  for (const [name, value] of fl.occurrences('relative', 'no_relative')) {
    if (name === 'no_relative') relative = ''
    else relative = typeof value === 'string' ? value : folder
  }
  return relative
}

/**
 * A line's diff options, on top of what the config says. Only the porcelain
 * verbs read `diff.renames`, `diff.relative` and the patch prefixes there (git
 * 2.50.1).
 *
 * @param repo the opened repository
 * @param fl parsed flags
 * @param defaultPatch whether no format option means a patch
 * @param defaultMerge how a merge's diff is made
 * @param porcelain whether the verb is one for people
 */
export async function readDiffFlags(
  repo: Repo,
  fl: FlagView,
  defaultPatch = true,
  defaultMerge = 'off',
  porcelain = true,
): Promise<DiffFlags> {
  return parseDiffFlags(
    fl,
    defaultPatch,
    defaultMerge,
    porcelain,
    porcelain && (await renamesEnabled(repo)),
    await configBool(repo, 'core.quotepath', true),
    porcelain ? await prefixConfig(repo) : {},
    relativeTo(fl, repo.location, porcelain && (await configBool(repo, 'diff.relative', false))),
  )
}

/** A similarity option's value as a percentage: `50%`, or a fraction's digits as in `-M5`. */
export function similarity(spelled: string): number {
  const value = spelled.endsWith('%')
    ? Number(spelled.slice(0, -1))
    : Math.floor(Number(`0.${spelled}`) * 100)
  if (!Number.isFinite(value)) throw new GitError(`invalid similarity index ${spelled}`)
  return value
}

export function parseDiffFlags(
  fl: FlagView,
  defaultPatch = true,
  defaultMerge = 'off',
  porcelain = true,
  defaultRenames = true,
  quotePathFully = true,
  prefixSettings: Record<string, string | undefined> = {},
  relative = '',
): DiffFlags {
  const modes = new Set<string>()
  let threshold: number | null = porcelain && defaultRenames ? RENAME_SCORE : null
  for (const [option, value] of fl.occurrences(
    'name_only',
    'name_status',
    'check',
    'stat',
    'numstat',
    'shortstat',
    'summary',
    'raw',
    'patch',
    'no_patch',
    'unified',
    'find_renames',
    'no_renames',
    'patch_with_stat',
    'patch_with_raw',
    'stat_width',
    'binary',
  )) {
    if (value === false) continue
    if (option === 'no_renames') threshold = null
    else if (option === 'find_renames')
      threshold = typeof value === 'string' && value !== '' ? similarity(value) : RENAME_SCORE
    else if (option === 'no_patch') {
      modes.clear()
      modes.add(option)
    } else if (option === 'name_only' || option === 'name_status' || option === 'check')
      modes.add(option)
    else {
      modes.delete('no_patch')
      if (option === 'stat_width') modes.add('stat')
      else if (option.startsWith('patch_with_')) modes.add('patch').add(option.slice(11))
      else modes.add(option === 'unified' || option === 'binary' ? 'patch' : option)
    }
  }
  const nameOnly = modes.has('name_only'),
    nameStatus = modes.has('name_status'),
    check = modes.has('check'),
    noPatch = modes.has('no_patch')
  if (Number(nameOnly) + Number(nameStatus) + Number(check) + Number(noPatch) > 1)
    throw new GitError(
      "options '--name-only', '--name-status', '--check', and '-s' cannot be used together",
    )
  // The last option to name a format wins. Under --first-parent a merge is
  // compared with the one parent, whether or not -m asks for its diff.
  if (porcelain && fl.asBool('first_parent')) defaultMerge = 'first-parent'
  let merge = defaultMerge
  for (const [option, value] of fl.occurrences('diff_merges', 'm', 'c', 'cc'))
    merge = typeof value === 'string' ? value : option
  const aliases: Record<string, string> = {
    none: 'off',
    '1': 'first-parent',
    on: 'separate',
    m: 'separate',
    c: 'combined',
    cc: 'dense-combined',
  }
  merge = aliases[merge] ?? merge
  if (merge === 'separate' && defaultMerge === 'first-parent') merge = defaultMerge
  if (!['off', 'separate', 'combined', 'dense-combined', 'first-parent'].includes(merge))
    throw new GitError(`invalid value for '--diff-merges': '${merge}'`)
  // A bare -U requests a patch and keeps any earlier explicit count.
  const unified = fl.occurrences('unified')
  let context = HUNK_CONTEXT
  for (const [, value] of unified) {
    if (value === true) continue
    if (value !== '' && !INT_VALUE.test(String(value)))
      throw new UsageError('', 'error: --unified expects a numerical value')
    context = Math.max(-MAX_CONTEXT, Math.min(MAX_CONTEXT, Number(value)))
  }
  if (context < 0) throw new GitError('negative context length')
  const patch =
    modes.has('patch') ||
    (modes.size === 0 && (defaultPatch || fl.asBool('cc') || (porcelain && fl.asBool('c'))))
  const [option, abbrevWanted] = fl.occurrences('abbrev', 'no_abbrev').at(-1) ?? []
  const named = typeof abbrevWanted === 'string' ? abbrevWidth(abbrevWanted, OID_HEX) : null
  // Each --stat=<width>[,<name width>[,<count>]] sets the ones it spells.
  const sizes: [number, number, number] = [0, 0, 0]
  for (const [name, value] of fl.occurrences('stat', 'stat_width')) {
    if (typeof value !== 'string') continue
    const parts = name === 'stat' ? value.split(',') : [value]
    if (parts.length > sizes.length || parts.some((part) => part && !INT_VALUE.test(part)))
      throw new UsageError(
        '',
        name === 'stat'
          ? `error: invalid --stat value: ${value}`
          : 'error: stat-width expects a numerical value',
      )
    for (const [at, part] of parts.entries())
      sizes[at] = Math.max(-MAX_CONTEXT, Math.min(MAX_CONTEXT, Number(part)))
  }
  const [statWidth, statNameWidth, statCount] = sizes
  let ignore = ''
  for (const [flag, mode] of [
    ['ignore_all_space', 'all'],
    ['ignore_space_change', 'change'],
    ['ignore_space_at_eol', 'eol'],
    ['ignore_cr_at_eol', 'cr'],
  ] as const) {
    if (fl.asBool(flag)) {
      ignore = mode
      break
    }
  }
  return {
    statWidth: statWidth === -1 || statWidth === 0 ? STAT_WIDTH : statWidth,
    statNameWidth,
    statCount,
    ignore,
    diffFilter: diffFilterOf(fl.asStr('diff_filter')),
    prefixes: prefixesOf(fl, prefixSettings),
    indexWidth: fl.asBool('full_index') ? OID_HEX : named,
    rawWidth: option === 'no_abbrev' ? OID_HEX : named,
    context,
    reversedSides: fl.asBool('R'),
    relative,
    binary: fl.asBool('binary'),
    submodules: ignoredSubmodules(fl, IGNORE_UNTRACKED),
    functionContext: fl.asBool('function_context'),
    forceText: fl.asBool('text'),
    nameOnly,
    nameStatus,
    stat: modes.has('stat'),
    numstat: modes.has('numstat'),
    shortstat: modes.has('shortstat'),
    summary: modes.has('summary'),
    patch,
    noPatch,
    check,
    terminator: fl.asBool('z') ? '\0' : '\n',
    renames: threshold,
    merge,
    raw: modes.has('raw') || (!porcelain && !modes.size && !patch),
    abbrev: porcelain || abbrevWanted === true,
    quotePathFully,
    pathspecs: [],
  }
}

/** A paired tree delta; every output format consumes these same rows. */
export interface Change {
  /** The path the change is listed by. */
  path: string
  /** The path it had, a rename's source. */
  oldPath: string
  old: TreeEntry | null
  new: TreeEntry | null
  status: string
  score: number
  /**
   * The two files `--no-index` compares, `/dev/null` for a side with none;
   * absent for a change to one path.
   */
  names?: readonly [string, string]
}

export async function compare(
  repo: Repo,
  before: ReadonlyMap<string, TreeEntry>,
  after: ReadonlyMap<string, TreeEntry>,
  threshold: number | null,
): Promise<Change[]> {
  const codes = new Map<string, string>(),
    oids = new Map<string, string>(),
    kinds = new Map<string, string>()
  for (const path of [...new Set([...before.keys(), ...after.keys()])].sort(compareCodePoints)) {
    const a = before.get(path),
      b = after.get(path)
    if (a?.oid === b?.oid && a?.mode === b?.mode) continue
    codes.set(path, !a ? 'A' : !b ? 'D' : a.mode.slice(0, 3) !== b.mode.slice(0, 3) ? 'T' : 'M')
    const entry = b ?? a
    if (entry) {
      oids.set(path, entry.oid)
      kinds.set(path, kindOf(entry.mode))
    }
  }
  const pairs =
    threshold === null
      ? new Map([...codes].map(([p, c]) => [p, [c, null, 0] as const]))
      : await pairRenames(repo, codes, oids, kinds, threshold)
  const rows: Change[] = []
  for (const [path, [status, origin, score]] of [...pairs].sort((a, b) =>
    compareCodePoints(a[0], b[0]),
  )) {
    const oldPath = origin ?? path,
      old = before.get(oldPath) ?? null,
      now = after.get(path) ?? null
    rows.push({ path, oldPath, old, new: now, status, score })
  }
  return rows
}

/**
 * How a rename names its paths in a diffstat, as git prints it: when either
 * side needs quoting the two quoted paths stand whole, otherwise the shared
 * leading and trailing directories fold into `pre/{old => new}/post`.
 */
function renameName(old: string, fresh: string, fully = true): string {
  const quotedOld = quotePath(old, false, fully),
    quotedFresh = quotePath(fresh, false, fully)
  if (quotedOld !== old || quotedFresh !== fresh) return `${quotedOld} => ${quotedFresh}`
  const a = old.split('/'),
    b = fresh.split('/'),
    prefix: string[] = [],
    suffix: string[] = []
  while (a.length > 1 && b.length > 1 && a[0] === b[0]) {
    prefix.push(a.shift() ?? '')
    b.shift()
  }
  while (a.length > 1 && b.length > 1 && a.at(-1) === b.at(-1)) {
    suffix.unshift(a.pop() ?? '')
    b.pop()
  }
  const middle = `${a.join('/')} => ${b.join('/')}`
  return prefix.length || suffix.length ? [...prefix, `{${middle}}`, ...suffix].join('/') : middle
}

function textLines(data: Uint8Array): string[] {
  const text = decodeText(data)
  return text === '' ? [] : text.split(/(?<=\n)/)
}

/** A path as a diff names it, without what `--relative` takes off. */
export function shownPath(path: string, relative = ''): string {
  if (relative === '' || !path.startsWith(relative)) return path
  return path.slice(relative.length).replace(/^\//, '')
}

/**
 * The sides whose ids a raw row prints. A file read where it stands has none git
 * knows of, unless looking for renames `hashed` it.
 */
function rawSides(
  row: Change,
  flags: DiffFlags,
  hashed: boolean,
): readonly [TreeEntry | null, TreeEntry | null] {
  if (row.names !== undefined && row.status !== 'R') return [null, null]
  const known =
    flags.workTree !== true ||
    flags.sameAsIndex?.has(row.path) === true ||
    (hashed && ['A', 'D', 'R'].includes(row.status))
  const old = known || flags.reversedSides !== true ? row.old : null
  const fresh = known || flags.reversedSides === true ? row.new : null
  return [old, row.status === UNMERGED ? null : fresh]
}

/** The rows with a `U` row before each conflicted path's own. */
export function withUnmerged(rows: Change[], flags: DiffFlags): Change[] {
  if (flags.unmerged === undefined || flags.unmerged.size === 0) return rows
  const marks = [...flags.unmerged]
    .filter(([path]) => path.startsWith(flags.relative ?? ''))
    .map(([path, ends]): Change => ({
      path,
      oldPath: path,
      old: null,
      new: ends[2],
      status: UNMERGED,
      score: 0,
    }))
  return [...marks, ...rows].sort(
    (a, b) =>
      compareCodePoints(a.path, b.path) ||
      Number(a.status !== UNMERGED) - Number(b.status !== UNMERGED),
  )
}

/** A conflicted path's dense combined diff against the working tree. */
async function unmergedPatch(
  repo: Repo,
  ids: Abbreviator,
  path: string,
  flags: DiffFlags,
): Promise<string> {
  const [ours, theirs, work] = flags.unmerged?.get(path) ?? [null, null, null]
  const against = (old: TreeEntry | null): Map<string, Change> =>
    new Map([[path, { path, oldPath: path, old, new: work, status: 'M', score: 0 }]])
  return combinedPatch(
    repo,
    ids,
    [against(ours), against(theirs)],
    [path],
    true,
    flags.quotePathFully,
    flags.context,
    flags.prefixes,
    flags.indexWidth,
    true,
    flags.ignore,
  )
}

/**
 * Every requested format for one two-tree comparison, in git's order:
 * `--name-only` and `--name-status` stand alone; otherwise raw rows come first,
 * then numstat, stat and summary, then a blank line and the patch. `--relative`
 * shortens every name but those of the summary, of a conflicted path's diffstat
 * row and of its combined diff (git 2.50.1).
 */
export async function renderChanges(
  repo: Repo,
  ids: Abbreviator,
  input: Change[],
  flags: DiffFlags,
): Promise<string> {
  const letters = new Set(input.map((row) => row.status))
  const hashed =
    flags.renames !== null && (letters.has('R') || (letters.has('A') && letters.has('D')))
  const rows = filtered(withUnmerged(input, flags), flags)
  if (flags.noPatch) return ''
  const width = flags.rawWidth ?? (flags.abbrev ? repo.abbrev : OID_HEX)
  const fully = flags.quotePathFully
  const output: string[] = []
  const numbers: string[] = [],
    summaries: string[] = []
  const stats: FileStat[] = [],
    patches: string[] = []
  const combined = new Set<string>()
  await ids.learn(
    flags.raw && width < OID_HEX && !(flags.nameOnly || flags.nameStatus)
      ? rows.flatMap((row) => [entryId(row.old), entryId(row.new)])
      : [],
  )
  for (const row of rows) {
    const name = shownPath(row.path, flags.relative)
    const origin = shownPath(row.oldPath, flags.relative)
    const shown = quotePath(name, false, fully)
    const status = row.status === 'R' ? `R${String(row.score).padStart(3, '0')}` : row.status
    const nul = flags.terminator === '\0',
      field = nul ? '\0' : '\t'
    let paths = nul ? name : shown
    if (row.status === 'R') paths = (nul ? origin : quotePath(origin, false, fully)) + field + paths
    const [first, second] = row.names ?? [origin, name]
    if (flags.nameOnly) {
      output.push(nul ? second : quotePath(second, false, fully))
      continue
    }
    if (flags.nameStatus) {
      output.push(status + field + paths)
      continue
    }
    if (flags.raw) {
      const [old, fresh] = rawSides(row, flags, hashed)
      output.push(
        `:${mode(row.old)} ${mode(row.new)} ${shortOid(old, width, ids.cut)} ${shortOid(fresh, width, ids.cut)} ${status}${field}${paths}`,
      )
    }
    const paired = row.names !== undefined || row.status === 'R'
    const display = paired ? renameName(first, second, fully) : shown
    if (flags.stat || flags.numstat || flags.shortstat)
      stats.push(
        row.status === UNMERGED
          ? {
              path: quotePath(row.path, false, fully),
              insertions: 0,
              deletions: 0,
              binary: false,
              oldSize: 0,
              newSize: 0,
              unmerged: true,
            }
          : await rowStat(repo, row, display, flags.ignore),
      )
    const stat = stats.at(-1)
    if (
      flags.ignore &&
      (flags.stat || flags.numstat || flags.shortstat) &&
      stat &&
      unchanged(row, stat)
    ) {
      stats.pop()
      continue
    }
    if (flags.numstat && stat) {
      const path = nul ? (paired ? `\0${first}\0${second}` : name) : display
      numbers.push(
        `${stat.binary ? '-\t-' : `${String(stat.insertions)}\t${String(stat.deletions)}`}\t${path}`,
      )
    }
    if (flags.summary) summaries.push(...summaryLines(row, fully))
    if (!flags.patch) continue
    const stages = flags.unmerged?.get(row.path)
    if (stages?.[0] && stages[1]) {
      if (!combined.has(row.path)) {
        combined.add(row.path)
        patches.push(await unmergedPatch(repo, ids, row.path, flags))
      }
    } else if (row.status === UNMERGED) patches.push(`* Unmerged path ${name}\n`)
    else
      patches.push(
        await filePatch(
          repo,
          ids,
          row.new === null ? first : second,
          row.old === null ? second : first,
          row.old,
          row.new,
          row.status === 'R' ? row.score : null,
          flags.indexWidth ?? repo.abbrev,
          fully,
          flags.context,
          flags.functionContext,
          flags.forceText,
          flags.prefixes,
          flags.ignore,
          flags.binary,
        ),
      )
  }
  let head = ''
  for (const line of output) head += line + flags.terminator
  for (const line of numbers) head += line + flags.terminator
  if (!(flags.nameOnly || flags.nameStatus)) {
    const table = statTable(stats, flags.statWidth, flags.statNameWidth, flags.statCount)
    if (flags.stat) for (const line of table) head += line + '\n'
    if (flags.shortstat) for (const line of table.slice(-1)) head += line + '\n'
    for (const line of summaries) head += line + '\n'
  }
  const body = patches.join('')
  return head + (head && body ? flags.terminator : '') + body
}

/** The mode in a raw diff, zero for an absent side. */
function mode(entry: TreeEntry | null): string {
  return entry?.mode ?? '000000'
}

function unchanged(row: Change, stat: FileStat): boolean {
  return (
    row.status === 'M' &&
    row.old?.mode !== GITLINK_MODE &&
    row.old?.mode === row.new?.mode &&
    !(stat.binary || stat.insertions || stat.deletions)
  )
}

export async function differs(
  repo: Repo,
  rows: Change[],
  flags: DiffFlags,
  quiet: boolean,
): Promise<boolean> {
  const rawOnly = flags.raw && !(flags.stat || flags.numstat || flags.shortstat)
  if (!flags.ignore || (!quiet && (flags.nameOnly || flags.nameStatus || flags.check || rawOnly)))
    return rows.length > 0
  for (const row of rows) {
    if (row.status !== 'M' || !unchanged(row, await rowStat(repo, row, '', flags.ignore)))
      return true
  }
  return false
}

/** The diffstat row for one change, named the way git prints it. */
async function rowStat(repo: Repo, row: Change, display: string, ignore = ''): Promise<FileStat> {
  const before = new Map(row.old ? [[row.path, row.old]] : []),
    after = new Map(row.new ? [[row.path, row.new]] : [])
  // Counting lines reads both sides, as a patch does.
  for (const side of [row.old, row.new]) if (side !== null) readable(repo, side.oid)
  const counted = (await diffstat(repo, before, after, ignore))[0]
  if (counted) return { ...counted, path: display }
  const fresh = (await diffstat(repo, new Map(), after))[0]
  if (!fresh) throw new Error('Missing renamed entry')
  return { ...fresh, path: display, insertions: 0, deletions: 0, newSize: 0 }
}

/** The `--summary` lines for one change, as git prints them. */
function summaryLines(row: Change, fully: boolean): string[] {
  const old = row.old,
    fresh = row.new
  const shown = quotePath(row.path, false, fully)
  if (row.status === 'R') {
    const display = renameName(row.oldPath, row.path, fully)
    const lines = [` rename ${display} (${String(row.score)}%)`]
    if (old && fresh && old.mode !== fresh.mode)
      lines.push(` mode change ${old.mode} => ${fresh.mode}`)
    return lines
  }
  if (!old && fresh) return [` create mode ${fresh.mode} ${shown}`]
  if (!fresh && old) return [` delete mode ${old.mode} ${shown}`]
  if (old && fresh && old.mode !== fresh.mode)
    return [` mode change ${old.mode} => ${fresh.mode} ${shown}`]
  return []
}

/**
 * A tree's entries a diff compares, limited to a pathspec.
 *
 * @param repo repository to read
 * @param tree the tree id, null for the empty tree
 * @param recursive whether to descend into subtrees
 * @param pathspecs the pathspecs, all paths when empty
 */
export async function entries(
  repo: Repo,
  tree: string | null,
  recursive: boolean,
  pathspecs: readonly PathPattern[] = [],
): Promise<Tree> {
  if (tree === null) return new Map()
  const found = recursive
    ? await treeEntries(repo, tree)
    : new Map(
        decoded(await storedItems(repo, tree)).map((e) => [e.path, { mode: e.mode, oid: e.oid }]),
      )
  // A commit's tree stands at the root; what the session cannot see there is
  // no side of any change, so no patch, count or match.
  return limited(shownEntries(repo, found), pathspecs)
}

/**
 * The entries two trees disagree about, a map for each side, limited to a
 * pathspec: the trees are walked side by side and a subtree both name by the
 * same id is skipped, as git's tree diff skips it, so a commit that touches
 * one file reads the trees on that file's path, not every tree it holds.
 * What both sides hold alike is no change, so leaving it out changes no
 * comparison (`deltas` drops it too).
 *
 * @param repo repository to read
 * @param before the old tree id, null for the empty tree
 * @param after the new tree id, null for the empty tree
 * @param pathspecs the pathspecs, all paths when empty
 */
export async function changedEntries(
  repo: Repo,
  before: string | null,
  after: string | null,
  pathspecs: readonly PathPattern[] = [],
): Promise<Side> {
  const old = new Map<string, TreeEntry>()
  const fresh = new Map<string, TreeEntry>()
  const walk = async (left: string | null, right: string | null, prefix: string): Promise<void> => {
    const items = async (tree: string | null) =>
      new Map(tree === null ? [] : decoded(await storedItems(repo, tree)).map((e) => [e.path, e]))
    const [a, b] = [await items(left), await items(right)]
    for (const name of new Set([...a.keys(), ...b.keys()])) {
      const x = a.get(name)
      const y = b.get(name)
      if (x !== undefined && x.oid === y?.oid && x.mode === y.mode) continue
      const path = prefix ? `${prefix}/${name}` : name
      const xTree = x?.mode === TREE_MODE
      const yTree = y?.mode === TREE_MODE
      if (xTree || yTree) await walk(xTree ? x.oid : null, yTree ? y.oid : null, path)
      if (x !== undefined && !xTree) old.set(path, { mode: x.mode, oid: x.oid })
      if (y !== undefined && !yTree) fresh.set(path, { mode: y.mode, oid: y.oid })
    }
  }
  await walk(before, after, '')
  return [
    limited(shownEntries(repo, old), pathspecs),
    limited(shownEntries(repo, fresh), pathspecs),
  ]
}

/**
 * The entries a pathspec names, all of them for none.
 *
 * Applied before pairing, so a rename is found only where both paths match
 * (pinned against git 2.54).
 *
 * @param found path to entry
 * @param pathspecs the pathspecs
 */
export function limited(found: Tree, pathspecs: readonly PathPattern[]): Tree {
  if (!pathspecs.length) return found
  return new Map(
    [...found].filter(([path, entry]) =>
      pathspecSelects(path, pathspecs, entry.mode === TREE_MODE),
    ),
  )
}

/**
 * Two sides without what `--relative` and `--ignore-submodules` leave out.
 *
 * Applied before pairing, so a file moved across the `--relative` folder's edge
 * is added or deleted, not renamed (git 2.50.1).
 */
export function narrowed([before, after]: Side, flags: DiffFlags): Side {
  const relative = flags.relative ?? ''
  const gone = flags.submodules === IGNORE_ALL ? submodulePaths(before, after) : new Set<string>()
  if (relative === '' && gone.size === 0) return [before, after]
  const kept = (side: Tree): Tree =>
    new Map([...side].filter(([path]) => path.startsWith(relative) && !gone.has(path)))
  return [kept(before), kept(after)]
}

/**
 * The counts and summary lines `git commit` prints under its title.
 *
 * `--shortstat --summary` of the change, with renames found at git's default
 * score whatever `diff.renames` says, which is how git's commit summary reads
 * (pinned against git 2.50).
 *
 * @param repo repository to read blobs from
 * @param before the parent tree
 * @param after the new tree
 * @param fully `core.quotePath`
 */
export async function commitSummary(
  repo: Repo,
  before: ReadonlyMap<string, TreeEntry>,
  after: ReadonlyMap<string, TreeEntry>,
  fully = true,
): Promise<string> {
  return renderChanges(
    repo,
    new Abbreviator(repo),
    await compare(repo, before, after, RENAME_SCORE),
    {
      context: 3,
      functionContext: false,
      forceText: false,
      nameOnly: false,
      nameStatus: false,
      stat: false,
      numstat: false,
      shortstat: true,
      summary: true,
      patch: false,
      noPatch: false,
      check: false,
      terminator: '\n',
      renames: RENAME_SCORE,
      merge: 'off',
      raw: false,
      abbrev: true,
      quotePathFully: fully,
      pathspecs: [],
    },
  )
}

/**
 * The pairs of one comparison a pickaxe keeps: the ones it matches, or every
 * pair under `--pickaxe-all` once one matches, and none when none does.
 *
 * The search runs on the pairs as renames left them, so a rename that keeps the
 * count matches nothing however many times the string occurs (git 2.47.3).
 *
 * @param repo repository holding the blobs
 * @param rows one comparison's pairs
 * @param pickaxe the search, null for none
 */
export async function picked(
  repo: Repo,
  rows: Change[],
  pickaxe: Pickaxe | null | undefined,
): Promise<Change[]> {
  if (!pickaxe) return rows
  const kept: Change[] = []
  for (const row of rows) if (await matches(repo, pickaxe, row.old, row.new)) kept.push(row)
  return kept.length && pickaxe.every ? rows : kept
}

/** The pairs one comparison's diff block shows, the pickaxe applied. */
async function rowsOf(
  repo: Repo,
  before: ReadonlyMap<string, TreeEntry>,
  after: ReadonlyMap<string, TreeEntry>,
  flags: DiffFlags,
): Promise<Change[]> {
  if (flags.reversedSides) [before, after] = [after, before]
  return picked(repo, await compare(repo, before, after, flags.renames), flags.pickaxe)
}

/**
 * The comparisons a commit's diff makes, one per parent the merge mode
 * compares, each limited to the pathspec.
 *
 * A root commit compares with the empty tree when `root` says so, and a merge
 * under `--diff-merges=off` makes none. Mirrors Python's `commit_sides`.
 *
 * @param repo repository to read
 * @param commit the commit to diff
 * @param flags the diff flags
 * @param recursive whether to descend into subtrees
 * @param root whether a root commit diffs against the empty tree
 */
export async function commitSides(
  repo: Repo,
  commit: CommitFacts,
  flags: DiffFlags,
  recursive = true,
  root = true,
): Promise<Side[]> {
  let trees: string[] = []
  for (const p of commit.parents) trees.push((await commitFacts(repo, p)).tree)
  if (!trees.length && !root) return []
  if (trees.length === 1 || flags.merge === 'first-parent') trees = trees.slice(0, 1)
  else if (trees.length > 1 && flags.merge === 'off') return []
  const sides: Side[] = []
  const after = recursive ? null : await entries(repo, commit.tree, false, flags.pathspecs)
  for (const tree of trees.length ? trees : [null]) {
    const side: Side =
      after === null
        ? await changedEntries(repo, tree, commit.tree, flags.pathspecs)
        : [await entries(repo, tree, false, flags.pathspecs), after]
    sides.push(narrowed(side, flags))
  }
  return sides
}

/**
 * Whether a log the pickaxe filters prints a commit.
 *
 * A commit with one parent or none is printed when the pickaxe keeps a pair of
 * its diff. A merge follows the merge diff: never by default, when its first
 * parent's diff keeps one under first-parent, when any parent's does under
 * `-m`, and always under `-c` and `--cc`, whatever the pickaxe says (git
 * 2.47.3).
 *
 * @param repo repository to read
 * @param commit the commit
 * @param flags the diff flags, carrying the pickaxe
 */
export async function shows(repo: Repo, commit: CommitFacts, flags: DiffFlags): Promise<boolean> {
  if ((!flags.pickaxe && !flags.diffFilter) || isCombined(commit, flags)) return true
  for (const [before, after] of await commitSides(repo, commit, flags))
    if (filtered(await rowsOf(repo, before, after, flags), flags).length) return true
  return false
}

/**
 * Every commit's comparisons as rows, and which comparisons are whose.
 *
 * Made one commit at a time, so only the changed paths of a long log are
 * held. Mirrors Python's `commit_deltas`.
 *
 * @param repo repository to read
 * @param commits the commits whose diffs print
 * @param flags the diff flags
 * @param recursive whether to descend into subtrees
 * @param root whether a root commit diffs against the empty tree
 */
export async function commitDeltas(
  repo: Repo,
  commits: readonly CommitFacts[],
  flags: DiffFlags,
  recursive = true,
  root = true,
): Promise<[Delta[], Map<string, [number, number]>]> {
  const rows: Delta[] = []
  const spans = new Map<string, [number, number]>()
  let count = 0
  for (const commit of commits) {
    if (spans.has(commit.oid)) continue
    const sides = await commitSides(repo, commit, flags, recursive, root)
    for (const row of deltas(repo.location, sides, count)) rows.push(row)
    spans.set(commit.oid, [count, count + sides.length])
    count += sides.length
  }
  return [rows, spans]
}

/**
 * Each commit's comparisons, holding only the rows the session sees. Mirrors
 * Python's `commit_shown`.
 *
 * @param shown the rows the command boundary kept
 * @param spans which comparisons are whose, as `[start, stop)`
 */
export function commitShown(
  shown: readonly Delta[],
  spans: ReadonlyMap<string, readonly [number, number]>,
): Map<string, Side[]> {
  let count = 0
  for (const [, stop] of spans.values()) count = Math.max(count, stop)
  const sides = shownSides(shown, count)
  return new Map([...spans].map(([commit, [start, stop]]) => [commit, sides.slice(start, stop)]))
}

/**
 * A commit's diff blocks, one per comparison `commitSides` made.
 *
 * A comparison that does not differ is null, so its header is not printed
 * either (pinned against git 2.54).
 *
 * @param repo repository to read
 * @param commit the commit to diff
 * @param flags the diff flags
 * @param sides its comparisons, as the session sees them
 */
export async function commitOutput(
  repo: Repo,
  ids: Abbreviator,
  commit: CommitFacts,
  flags: DiffFlags,
  sides: readonly Side[],
): Promise<(string | null)[]> {
  return (await commitResult(repo, ids, commit, flags, sides))[0]
}

/**
 * Ignored whitespace changes still print the commit id even when the exit status is zero.
 * A combined merge diff leaves the status zero even with changes.
 */
export async function commitResult(
  repo: Repo,
  ids: Abbreviator,
  commit: CommitFacts,
  flags: DiffFlags,
  sides: readonly Side[],
  report = false,
  quiet = false,
): Promise<[(string | null)[], boolean]> {
  if (!sides.length || !isCombined(commit, flags)) {
    const out: (string | null)[] = []
    let changed = false
    for (const [before, after] of sides) {
      const rows = await rowsOf(repo, before, after, flags)
      const kept = filtered(rows, flags)
      if (!kept.length) {
        out.push(null)
        continue
      }
      out.push(quiet ? '' : await renderChanges(repo, ids, rows, flags))
      if (report && !changed) changed = await differs(repo, kept, flags, quiet)
    }
    return [out, changed]
  }
  if (quiet || flags.noPatch) return [report ? [''] : [], false]
  const comparisons: Change[][] = []
  for (const [before, after] of sides) comparisons.push(await rowsOf(repo, before, after, flags))
  const maps = comparisons.map((rows) => new Map(rows.map((row) => [row.path, row])))
  const common = combinedPaths(
    maps,
    [...(maps[0]?.keys() ?? [])]
      .filter((path) => maps.every((m) => m.has(path)))
      .sort(compareCodePoints),
    flags,
  )
  const width = flags.rawWidth ?? (flags.abbrev ? repo.abbrev : OID_HEX)
  const names = flags.nameOnly || flags.nameStatus
  const stat =
    !names && (flags.stat || flags.numstat || flags.shortstat || flags.summary)
      ? await renderChanges(repo, ids, comparisons[0] ?? [], { ...flags, patch: false, raw: false })
      : ''
  await ids.learn(
    flags.raw && !names && width < OID_HEX
      ? common.flatMap((path) => {
          const rows = maps.map((m) => changeAt(m, path))
          return [...rows.map((r) => r.old), rows[0]?.new ?? null].map(entryId)
        })
      : [],
  )
  const listing = (names || flags.raw ? common : [])
    .map((path) => {
      const rows = maps.map((m) => changeAt(m, path)),
        status = rows.map((r) => r.status).join(''),
        shown = flags.terminator === '\0' ? path : quotePath(path, false, flags.quotePathFully),
        field = flags.terminator === '\0' ? '\0' : '\t'
      if (flags.nameOnly) return shown + flags.terminator
      if (flags.nameStatus) return status + field + shown + flags.terminator
      const ends = [...rows.map((r) => r.old), rows[0]?.new ?? null]
      return (
        ':'.repeat(maps.length) +
        ends.map(mode).join(' ') +
        ' ' +
        ends.map((e) => shortOid(e, width, ids.cut)).join(' ') +
        ` ${status}${field}${shown}${flags.terminator}`
      )
    })
    .join('')
  const head = stat + listing
  const body =
    flags.patch && !names
      ? await combinedPatch(
          repo,
          ids,
          maps,
          common,
          flags.merge === 'dense-combined',
          flags.quotePathFully,
          flags.context,
          flags.prefixes,
          flags.indexWidth,
          false,
          flags.ignore,
        )
      : ''
  return [[head + (head && body ? flags.terminator : '') + body], false]
}

/**
 * The paths `--diff-filter` keeps in a combined diff: a path stays only when its
 * status against every parent is one the filter keeps, and with `*` one kept
 * status anywhere keeps them all.
 */
function combinedPaths(
  maps: readonly Map<string, Change>[],
  paths: string[],
  flags: DiffFlags,
): string[] {
  if (flags.diffFilter === undefined || flags.diffFilter === null) return paths
  const [chosen, star] = flags.diffFilter
  const kept = (path: string, m: Map<string, Change>): boolean =>
    chosen.has(m.get(path)?.status ?? '')
  if (star) return paths.some((path) => maps.some((m) => kept(path, m))) ? paths : []
  return paths.filter((path) => maps.every((m) => kept(path, m)))
}

/** Binary combined patches stay binary under `--text`, as in Git 2.50.1. */
async function combinedPatch(
  repo: Repo,
  ids: Abbreviator,
  maps: Map<string, Change>[],
  paths: string[],
  dense: boolean,
  fully = true,
  context = 3,
  prefixes: readonly [string, string] = ['a/', 'b/'],
  indexWidth: number | null | undefined = null,
  workTree = false,
  ignore = '',
): Promise<string> {
  const output: string[] = []
  for (const path of paths) {
    const rows = maps.map((m) => changeAt(m, path)),
      fresh = rows[0]?.new ?? null,
      old = rows.map((r) => r.old)
    const data = await blobData(repo, fresh),
      parents: Uint8Array[] = []
    for (const entry of old) parents.push(await blobData(repo, entry))
    const binary = [...parents, data].some((d) => d.subarray(0, BINARY_SNIFF).includes(0))
    const body = binary
      ? []
      : combinedLines(parents.map(textLines), textLines(data), dense, context, ignore)
    const freshMode = mode(fresh)
    const moved = old.some((e) => mode(e) !== freshMode)
    if (!binary && !body.length && !moved && !workTree) continue
    const deleted = fresh === null,
      created = !deleted && rows.every((r) => r.status === 'A')
    output.push(`diff --${dense ? 'cc' : 'combined'} ${quotePath(path, false, fully)}\n`)
    const shown = workTree ? null : fresh
    const width = indexWidth ?? repo.abbrev
    await ids.learn(width < OID_HEX ? [...old, shown].map(entryId) : [])
    output.push(
      'index ' +
        old.map((e) => shortOid(e, width, ids.cut)).join(',') +
        '..' +
        shortOid(shown, width, ids.cut) +
        '\n',
    )
    if (moved && created) output.push(`new file mode ${freshMode}\n`)
    else if (moved)
      output.push(
        (deleted ? 'deleted file mode ' : COMBINED_MODE) +
          old.map(mode).join(',') +
          (deleted ? '' : `..${freshMode}`) +
          '\n',
      )
    if (binary) {
      output.push('Binary files differ\n')
      continue
    }
    output.push(
      `--- ${created ? DEV_NULL : quotePath(`${prefixes[0]}${path}`, false, fully)}\n`,
      `+++ ${deleted ? DEV_NULL : quotePath(`${prefixes[1]}${path}`, false, fully)}\n`,
    )
    for (const line of body) output.push(line)
  }
  return output.join('')
}

function changeAt(rows: ReadonlyMap<string, Change>, path: string): Change {
  const row = rows.get(path)
  if (!row) throw new Error(`Missing combined-diff entry: ${path}`)
  return row
}

export async function renamesEnabled(repo: Repo): Promise<boolean> {
  const value = (await configValues(repo.vfs, repo.location, 'diff.renames')).at(-1)
  return value === undefined || !['false', 'no', 'off', '0', ''].includes(value.toLowerCase())
}

/**
 * Whether a commit's diff is a combined one (`-c`, `--cc`), which only a merge
 * gets.
 *
 * @param commit the commit whose diff follows
 * @param flags the diff flags
 */
export function isCombined(commit: CommitFacts, flags: DiffFlags): boolean {
  return (
    commit.parents.length > 1 && (flags.merge === 'combined' || flags.merge === 'dense-combined')
  )
}

/**
 * The separator between a commit's text and its diff, terminator included.
 *
 * `---` when both a diffstat and a patch follow, otherwise an empty line,
 * and none under oneline. A combined diff (`-c`, `--cc`) always gets the
 * empty line, oneline included. Pinned against git 2.50.1.
 *
 * @param commit the commit whose diff follows
 * @param kind the pretty format's kind
 * @param flags the diff flags
 */
export function separatorLine(commit: CommitFacts, kind: string, flags: DiffFlags): string {
  if (isCombined(commit, flags)) return flags.terminator
  if (kind === 'oneline') return ''
  return flags.stat && flags.patch ? '---\n' : '\n'
}

export function joinOutput(
  commit: CommitFacts,
  head: string,
  bodies: readonly (string | null)[],
  kind: string,
  width: number,
  cut: Cut,
  flags: DiffFlags,
  emptySummary = false,
): string {
  if (!bodies.length) return head
  const line = separatorLine(commit, kind, flags)
  const blocks: string[] = []
  bodies.forEach((body, index) => {
    if (body === null) return
    let text = head
    if (bodies.length > 1 && !TEMPLATE_KINDS.includes(kind)) {
      const id = cut(commit.oid, width),
        parent = cut(commit.parents[index] ?? '', width)
      text = text.replace(id, `${id} (from ${parent})`)
    }
    let gap = text && (body || isCombined(commit, flags)) ? line : ''
    if (!body && text && !gap && emptySummary) gap = '\n'
    blocks.push(text + gap + body)
  })
  const separator =
    TEMPLATE_KINDS.includes(kind) || TERMINATED_KINDS.includes(kind) ? '' : flags.terminator
  return blocks.join(separator) || head
}

/**
 * A commit's log entry and its diff against its parents, as `log` and `show`
 * print it. A commit that changes nothing the pathspec names prints nothing at
 * all.
 *
 * @param repo repository to read
 * @param commit the commit to show
 * @param display the invocation's presentation flags
 * @param diff the diff options
 * @param sides its comparisons, as the session sees them
 * @param decor ref labels when the format asked
 * @param emptySummary put a blank line under a header whose diff is empty, as
 *   `show` does for a summary or a combined diff
 * @param parents the parents the header prints, the commit's own when null
 * @param mark what the header's %m prints
 * @param entry the ref's move that named the commit
 */
export async function commitEntry(
  repo: Repo,
  ids: Abbreviator,
  commit: CommitFacts,
  display: CommitDisplay,
  diff: DiffFlags,
  sides: readonly Side[],
  decor: Decorations | null,
  emptySummary = false,
  parents: readonly string[] | null = null,
  mark = RIGHT_MARK,
  entry: ReflogEntry | null = null,
): Promise<string> {
  const width = diff.rawWidth ?? repo.abbrev
  const merged = display.abbrevCommit && commit.parents.length > 1
  await ids.learn(
    width < OID_HEX
      ? [
          ...abbreviatedIds(commit, display.pretty, display.abbrevCommit, parents),
          ...(merged ? commit.parents : []),
        ]
      : [],
  )
  const head = commitHeader(
    commit,
    display,
    width,
    ids.cut,
    decor,
    parents,
    diff.terminator,
    mark,
    entry,
  )
  const bodies = await commitOutput(repo, ids, commit, diff, sides)
  const length = display.abbrevCommit ? width : OID_HEX
  return joinOutput(commit, head, bodies, display.pretty.kind, length, ids.cut, diff, emptySummary)
}
