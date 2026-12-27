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

import { BOUNDARY_MARK, RIGHT_MARK, TEMPLATE_KINDS } from './constants.ts'
import { showDate } from './dates.ts'
import { mappedIdentity } from './mailmap.ts'
import { DateKind, Decoration, type DateMode, type MailmapEntry } from './types.ts'
import { byteChar } from '../../../../shell/bytes.ts'
import { UTC_ZONE } from '../../../../utils/timezone.ts'
import { BadPrettyError, UnsupportedPrettyError } from './errors.ts'

const SHORT_SHA = 7
export const FULL_SHA = 40
const ABBREV_FLOOR = 4
const INDENT = '    '

export const DEFAULT_DATE: DateMode = {
  kind: DateKind.NORMAL,
  local: false,
  strftime: '',
  now: 0,
  zone: UTC_ZONE,
}
const RAW_DATE: DateMode = { ...DEFAULT_DATE, kind: DateKind.RAW }

// The ident date placeholders that name a style of their own, whatever --date
// says: %ad alone follows it.
const FIXED_DATE_KINDS: ReadonlyMap<string, DateKind> = new Map([
  ['D', DateKind.RFC2822],
  ['r', DateKind.RELATIVE],
  ['t', DateKind.UNIX],
  ['i', DateKind.ISO8601],
  ['I', DateKind.ISO8601_STRICT],
  ['h', DateKind.HUMAN],
  ['s', DateKind.SHORT],
])

/** A commit as far as rendering is concerned, whoever read it. */
export interface CommitFacts {
  readonly oid: string
  readonly tree: string
  readonly message: string
  readonly authorName: string
  readonly authorEmail: string
  /** Seconds since the epoch. */
  readonly authorTime: number
  /** The author's UTC offset in minutes, git's own sign convention. */
  readonly authorTimezoneMinutes: number
  readonly committerName: string
  readonly committerEmail: string
  readonly committerTime: number
  readonly committerTimezoneMinutes: number
  readonly parents: readonly string[]
  /**
   * The message and the `Name <email>` identities as their bytes, a byte that
   * is no part of a character as its surrogate escape; set only when the
   * decoded text lost one, for the filters that match bytes.
   */
  readonly bytes?: { readonly message: string; readonly author: string; readonly committer: string }
}

// The presets this build renders, and the real git presets it refuses by
// name rather than calling invalid.
const PRESET_KINDS = ['oneline', 'short', 'medium', 'full', 'fuller', 'raw']
const UNSUPPORTED_PRESETS = ['email', 'mboxrd']
const HEX_DIGITS = /[0-9a-fA-F]/

// A color, which prints nothing: no output here is a terminal's.
const COLOR = /%C(red|green|blue|reset|\([^)]*\))/y
const OPEN_COLOR = '%C('
// What a reflog's format prints without the commit an entry names.
const ENTRY_PLACEHOLDER = new RegExp(`%([Hhn%dDm]|g[dDsnNeE]|x[0-9a-fA-F]{2})|${COLOR.source}`, 'g')

/** Ref labels per commit id, for %d/%D. */
export type Decorations = ReadonlyMap<string, readonly string[]>

/**
 * The parsed value of `--pretty`/`--format`.
 *
 * `kind` is a preset name, or `format`/`tformat` for a placeholder template:
 * `format` separates entries with a newline while `tformat` terminates each
 * with one, and is what a bare `%` string means.
 */
export interface LogFormat {
  readonly kind: string
  readonly template: string | null
}

export const MEDIUM: LogFormat = { kind: 'medium', template: null }

/** One move of a ref, as a log prints it beside its commit. */
export interface ReflogEntry {
  /** The id the ref moved to. */
  readonly oid: string
  /** The epoch second it did. */
  readonly when: number
  /** Who moved it, `Name <email>`. */
  readonly who: string
  /** Why. */
  readonly message: string
  /** The entry as the line names its ref, `main@{0}`. */
  readonly selector: string
  /** The same with the ref's name shortened. */
  readonly short: string
}

/** What `log` and `show` both read off their flags to present a commit. */
export interface CommitDisplay {
  /** How the commit renders. */
  readonly pretty: LogFormat
  /**
   * Print an abbreviated id, which `--abbrev-commit` asks for, `--oneline`
   * implies and `--pretty=oneline` alone does not.
   */
  readonly abbrevCommit: boolean
  /** How dates render. */
  readonly date: DateMode
  /** The worktree `.mailmap`. */
  readonly mailmap: readonly MailmapEntry[]
  /** Map the header identities. */
  readonly useMailmap: boolean
  /** How the commit is labelled with its refs. */
  readonly decorate: Decoration
  /** Print each commit's mark before its id. */
  readonly leftRight: boolean
}

/**
 * Read a --pretty/--format value the way git reads it.
 *
 * @throws UnsupportedPrettyError for a real git preset this build lacks
 * @throws BadPrettyError for a name git itself would refuse
 */
export function parsePretty(value: string, dated = false): LogFormat {
  if (value.startsWith('format:')) return { kind: 'format', template: value.slice(7) }
  if (value.startsWith('tformat:')) return { kind: 'tformat', template: value.slice(8) }
  // A bare % string is tformat; so is the empty string, which renders
  // every commit as nothing and therefore prints nothing at all.
  if (value.includes('%') || value === '') return { kind: 'tformat', template: value }
  if (value === 'reference')
    return { kind: 'tformat', template: dated ? '%h (%s, %ad)' : '%h (%s, %as)' }
  if (PRESET_KINDS.includes(value)) return { kind: value, template: null }
  if (UNSUPPORTED_PRESETS.includes(value)) throw new UnsupportedPrettyError(value)
  throw new BadPrettyError(value)
}

/**
 * Whether a reflog in this format prints anything a commit holds, past its id and
 * the labels on it.
 */
export function readsCommit(fmt: LogFormat): boolean {
  if (fmt.template === null) return fmt.kind !== 'oneline'
  // A color past the last closing parenthesis has none to end at.
  if (fmt.template.includes(OPEN_COLOR, fmt.template.lastIndexOf(')') + 1)) return true
  return fmt.template.replace(ENTRY_PLACEHOLDER, '').includes('%')
}

/**
 * Whether rendering this format has to know the refs.
 *
 * Only `%d`/`%D` read them; git turns decorations off for piped preset
 * output, which is the only output mirage produces.
 */
export function needsDecorations(fmt: LogFormat): boolean {
  if (fmt.template === null) return false
  let cursor = 0
  for (;;) {
    cursor = fmt.template.indexOf('%', cursor)
    if (cursor === -1 || cursor + 1 === fmt.template.length) return false
    const marker = fmt.template[cursor + 1]
    if (marker === 'd' || marker === 'D') return true
    cursor += 2
  }
}

export function abbrevWidth(value: unknown, fallback: number): number {
  if (typeof value !== 'string') return fallback
  const digits = /^\s*\d+/.exec(value)
  const width = digits === null ? 0 : Number(digits[0])
  return Math.min(Math.max(width, ABBREV_FLOOR), FULL_SHA)
}

/**
 * How many hex digits an abbreviated id needs in a repository.
 *
 * git widens the abbreviation as a repository grows, so `--oneline` on a large
 * repository prints nine characters where a fresh one prints seven, and a build
 * that always printed seven disagreed with real git on every line of every big
 * repository.
 *
 * Measured against git 2.50.1 rather than read off its source, and the boundary
 * is sharp: 16,383 packed objects abbreviate to 7 and 16,384 to 8, which is one
 * hex digit per two bits of object count, floored at git's seven. Confirmed
 * again at 20,102 (8), 70,102 (9) and 184,401 (9).
 *
 * Only packed objects count. The same 70,102 objects abbreviate to 7 while loose
 * and to 9 once packed, which is consistent with it being an estimate: a pack
 * index states its object count in its header, while counting loose objects
 * means walking 256 directories.
 *
 * @param packed how many objects the repository's packs hold
 */
export function abbrevLength(packed: number): number {
  const bits = packed <= 0 ? 0 : Math.floor(Math.log2(packed)) + 1
  return Math.max(SHORT_SHA, Math.ceil(bits / 2))
}

/**
 * An id cut to a width as git prints it: lengthened until no other object
 * shares the prefix (`Abbreviator.cut`).
 */
export type Cut = (oid: string, width: number) => string

/** An id as one command prints it, at its width (`Cut` bound to one). */
export type Abbreviate = (oid: string) => string

/** The first paragraph of a commit message, folded onto one line. */
export function subject(commit: CommitFacts): string {
  return subjectFolded(commit.message)
}

/**
 * One `--oneline` row: abbreviated id then subject.
 *
 * @param commit the commit to render
 * @param abbreviate how the id prints
 */
export function oneline(commit: CommitFacts, abbreviate: Abbreviate): string {
  return `${abbreviate(commit.oid)} ${subject(commit)}`
}

/** Remove Git's trailing line whitespace in one backward pass. */
function trimLine(line: string): string {
  let end = line.length
  while (end > 0) {
    const char = line[end - 1]
    if (char !== ' ' && char !== '\t' && char !== '\r') break
    end--
  }
  return line.slice(0, end)
}

/**
 * A commit message indented the way log and show print it.
 *
 * Every line is indented by four spaces, blank lines included, so an empty line
 * inside a message renders as four spaces rather than as an empty one. Verified
 * against git 2.47.3; it is trailing whitespace on purpose.
 */
function messageBlock(commit: CommitFacts): string[] {
  const lines = commit.message.split('\n').map(trimLine)
  let start = 0
  let end = lines.length
  while (start < end && lines[start] === '') start++
  while (end > start && lines[end - 1] === '') end--
  return lines.slice(start, end).map((line) => `${INDENT}${line}`)
}

/**
 * The `Merge:` line every block preset prints for a merge, which git puts
 * between the id and the author for both `log` and `show`.
 *
 * @param parents the parents to print, the commit's own when null
 */
function mergeLine(
  commit: CommitFacts,
  abbreviate: Abbreviate,
  parents: readonly string[] | null = null,
): string[] {
  const shown = parents ?? commit.parents
  if (shown.length <= 1) return []
  return [`Merge: ${shown.map(abbreviate).join(' ')}`]
}

/**
 * One commit as a block preset renders it (short/medium/full/fuller).
 *
 * Pinned against git 2.50: `medium` is the id, author, author date and
 * indented message; `short` is the id, author and indented subject; `full`
 * adds `Commit:` and drops both dates; `fuller` aligns four header lines to
 * the `AuthorDate:` column.
 *
 * @param parents the parents to print, the commit's own when null; a
 *   path-limited log prints the ones it kept, though raw prints the stored ones
 *   whatever the graph draws (git 2.47.3)
 */
export function presetBlock(
  commit: CommitFacts,
  kind: string,
  abbreviate: Abbreviate,
  date: DateMode = DEFAULT_DATE,
  mailmap: readonly MailmapEntry[] = [],
  parents: readonly string[] | null = null,
): string[] {
  if (kind === 'raw')
    return [
      `tree ${commit.tree}`,
      ...commit.parents.map((p) => `parent ${p}`),
      `author ${commit.authorName} <${commit.authorEmail}> ${showDate(commit.authorTime, commit.authorTimezoneMinutes, RAW_DATE)}`,
      `committer ${commit.committerName} <${commit.committerEmail}> ${showDate(commit.committerTime, commit.committerTimezoneMinutes, RAW_DATE)}`,
      '',
      ...messageBlock(commit),
    ]
  const author = mappedIdentity(`${commit.authorName} <${commit.authorEmail}>`, mailmap)
  const committer = mappedIdentity(`${commit.committerName} <${commit.committerEmail}>`, mailmap)
  const lines = mergeLine(commit, abbreviate, parents)
  if (kind === 'medium') {
    lines.push(
      `Author: ${author}`,
      `Date:   ${showDate(commit.authorTime, commit.authorTimezoneMinutes, date)}`,
      '',
      ...messageBlock(commit),
    )
    return lines
  }
  if (kind === 'short') {
    lines.push(
      `Author: ${author}`,
      '',
      ...subjectLines(commit.message).map((line) => `${INDENT}${line}`),
    )
    return lines
  }
  if (kind === 'full') {
    lines.push(`Author: ${author}`, `Commit: ${committer}`, '', ...messageBlock(commit))
    return lines
  }
  lines.push(
    `Author:     ${author}`,
    `AuthorDate: ${showDate(commit.authorTime, commit.authorTimezoneMinutes, date)}`,
    `Commit:     ${committer}`,
    `CommitDate: ${showDate(commit.committerTime, commit.committerTimezoneMinutes, date)}`,
    '',
    ...messageBlock(commit),
  )
  return lines
}

/** The subject paragraph's lines, with Git's trailing whitespace removed. */
function subjectLines(message: string): string[] {
  const head = message.replace(/^(?:[ \t\r]*\n)+/, '').split(/\n[ \t\r]*\n/, 1)[0] ?? ''
  return head
    .split('\n')
    .map(trimLine)
    .filter((part) => part !== '')
}

/** git's %s: the first paragraph folded onto one line. */
function subjectFolded(message: string): string {
  return subjectLines(message).join(' ')
}

/** git's %b: the text after the subject and blank separator lines. */
function body(message: string): string {
  const text = message.replace(/^(?:[ \t\r]*\n)+/, '')
  const separator = /\n(?:[ \t\r]*\n)+(?:[ \t\r]+$)?/.exec(text)
  return separator === null ? '' : text.slice(separator.index + separator[0].length)
}

/**
 * Expand a format:/tformat: template for one commit.
 *
 * The scan matches git's behaviour pinned in docker: an unknown or
 * incomplete placeholder stays verbatim (`%q` prints `%q`), `%%` is a literal
 * percent, and `%xHH` names a raw output byte (`%x80` is the single byte
 * 0x80, carried by the shell's byte-escape convention until `encodeText`
 * writes it). Explicit cursor, one pass, like the stat -c engine.
 */
export function renderTemplate(
  template: string,
  commit: CommitFacts,
  abbreviate: Abbreviate,
  decor: Decorations | null,
  date: DateMode = DEFAULT_DATE,
  mailmap: readonly MailmapEntry[] = [],
  parents: readonly string[] | null = null,
  notes = '',
  mark = RIGHT_MARK,
  entry: ReflogEntry | null = null,
): string {
  const labels = decor?.get(commit.oid) ?? []
  const given = new Map([
    ['N', notes],
    ['m', mark],
  ])
  const out: string[] = []
  const closed = template.lastIndexOf(')')
  let i = 0
  while (i < template.length) {
    const char = template[i] ?? ''
    if (char !== '%' || i + 1 === template.length) {
      out.push(char)
      i += 1
      continue
    }
    const marker = template[i + 1] ?? ''
    COLOR.lastIndex = i
    // One left open is text, told without looking to the end for each.
    if (!(i > closed && template.startsWith(OPEN_COLOR, i)) && COLOR.test(template)) {
      i = COLOR.lastIndex
      continue
    }
    const expanded =
      given.get(marker) ?? simplePlaceholder(marker, commit, abbreviate, labels, parents)
    if (expanded !== null) {
      out.push(expanded)
      i += 2
      continue
    }
    if ((marker === 'a' || marker === 'c' || marker === 'g') && i + 2 < template.length) {
      const field = template[i + 2] ?? ''
      const pair =
        marker === 'g'
          ? reflogPlaceholder(field, entry, mailmap)
          : identPlaceholder(marker, field, commit, date, mailmap)
      if (pair !== null) {
        out.push(pair)
        i += 3
        continue
      }
    }
    if (
      marker === 'x' &&
      i + 3 < template.length &&
      HEX_DIGITS.test(template[i + 2] ?? '') &&
      HEX_DIGITS.test(template[i + 3] ?? '')
    ) {
      out.push(byteChar(parseInt(template.slice(i + 2, i + 4), 16)))
      i += 4
      continue
    }
    out.push(char + marker)
    i += 2
  }
  return out.join('')
}

/** One single-letter placeholder's value, null when it is not one. */
function simplePlaceholder(
  marker: string,
  commit: CommitFacts,
  abbreviate: Abbreviate,
  labels: readonly string[],
  parents: readonly string[] | null = null,
): string | null {
  const shown = parents ?? commit.parents
  switch (marker) {
    case 'H':
      return commit.oid
    case 'h':
      return abbreviate(commit.oid)
    case 'T':
      return commit.tree
    case 't':
      return abbreviate(commit.tree)
    case 'P':
      return shown.join(' ')
    case 'p':
      return shown.map(abbreviate).join(' ')
    case 's':
      return subjectFolded(commit.message)
    case 'f': {
      const line = commit.message.replace(/^[ \t\r\n]+/, '').split('\n', 1)[0] ?? ''
      const clean = line
        .replace(/[^a-zA-Z0-9_.]+/g, '-')
        .replace(/^-/, '')
        .replace(/\.{2,}/g, '.')
      let end = clean.length
      while (end > 0 && (clean[end - 1] === '.' || clean[end - 1] === '-')) end--
      return clean.slice(0, end)
    }
    case 'b':
      return body(commit.message)
    case 'B':
      return commit.message
    case 'D':
      return labels.join(', ')
    case 'd':
      return labels.length > 0 ? ` (${labels.join(', ')})` : ''
    case 'n':
      return '\n'
    case '%':
      return '%'
    default:
      return null
  }
}

/**
 * The name (`n`) or email (`e`) of an identity, `Name <email>`, a capital reading
 * it through the mailmap; null for any other field.
 */
function identField(text: string, field: string, mailmap: readonly MailmapEntry[]): string | null {
  const shown = field === 'N' || field === 'E' ? mappedIdentity(text, mailmap) : text
  const at = shown.lastIndexOf(' <')
  if (field === 'n' || field === 'N') return at === -1 ? shown : shown.slice(0, at)
  if (field === 'e' || field === 'E') return at === -1 ? '' : shown.slice(at + 2, -1)
  return null
}

/**
 * A reflog placeholder's value (%gd, %gs, ...), empty for a commit no reflog
 * named, null when it is not one.
 */
function reflogPlaceholder(
  field: string,
  entry: ReflogEntry | null,
  mailmap: readonly MailmapEntry[],
): string | null {
  if (entry === null) return 'dDsnNeE'.includes(field) ? '' : null
  if (field === 'd') return entry.short
  if (field === 'D') return entry.selector
  if (field === 's') return entry.message
  return identField(entry.who, field, mailmap)
}

/**
 * An author/committer placeholder's value (%an, %cd, ...).
 *
 * Uppercase identity placeholders always apply the worktree mailmap.
 */
function identPlaceholder(
  who: string,
  field: string,
  commit: CommitFacts,
  date: DateMode,
  mailmap: readonly MailmapEntry[],
): string | null {
  const name = who === 'a' ? commit.authorName : commit.committerName
  const email = who === 'a' ? commit.authorEmail : commit.committerEmail
  const named = identField(`${name} <${email}>`, field, mailmap)
  if (named !== null) return named
  const time = who === 'a' ? commit.authorTime : commit.committerTime
  const zone = who === 'a' ? commit.authorTimezoneMinutes : commit.committerTimezoneMinutes
  switch (field) {
    case 'd':
      return showDate(time, zone, date)
    default: {
      const kind = FIXED_DATE_KINDS.get(field)
      if (kind === undefined) return null
      return showDate(time, zone, { ...date, kind, local: false, strftime: '' })
    }
  }
}

/**
 * The ids `commitHeader` prints abbreviated, which a command learns before it
 * renders (`Abbreviator.learn`): the commit's on a oneline, those a template's
 * `%h`, `%t` and `%p` name, and a merge's parents on a preset's `Merge:` line.
 * A preset prints the commit's own id whole otherwise, so a plain `log` learns nothing.
 * A template is read loosely: `%%h` learns an id it never prints, which costs
 * a read and nothing else.
 *
 * @param pretty how the commit renders
 * @param abbrevCommit whether the header prints the commit's id abbreviated
 * @param parents the parents the header prints, the commit's own when null
 */
export function abbreviatedIds(
  commit: CommitFacts,
  pretty: LogFormat,
  abbrevCommit: boolean,
  parents: readonly string[] | null = null,
): string[] {
  const shown = parents ?? commit.parents
  const own = abbrevCommit ? [commit.oid] : []
  if (pretty.kind === 'oneline') return own
  if (TEMPLATE_KINDS.includes(pretty.kind)) {
    const template = pretty.template ?? ''
    return [
      ...(template.includes('%h') ? [commit.oid] : []),
      ...(template.includes('%t') ? [commit.tree] : []),
      ...(template.includes('%p') ? shown : []),
    ]
  }
  return pretty.kind === 'raw' || shown.length <= 1 ? own : [...own, ...shown]
}

/**
 * One commit's header, as `log` and `show` print it.
 *
 * `format:` is a separator, so a single commit prints with no trailing newline
 * at all; `tformat:` terminates the entry even when it renders empty, except
 * that an empty template prints nothing, which is how `--format=` stays
 * silent. The caller encodes through `encodeText` because `%xHH` names a raw
 * byte. Pinned against git 2.37 and 2.54. A decorated preset labels the commit
 * after its id. The mark goes before the id of a boundary commit, and of any
 * under `--left-right`, in every format but a template (git 2.50.1).
 *
 * @param commit the commit to render
 * @param display the invocation's presentation flags
 * @param width abbreviated id width for this repository
 * @param cut how an id prints at a width, learned for the commit's ids
 * @param decor ref labels when the format asked
 * @param parents the parents the header prints, the commit's own when null
 * @param terminator what ends a oneline or tformat record
 * @param mark what `%m` prints
 */
export function commitHeader(
  commit: CommitFacts,
  display: CommitDisplay,
  width: number,
  cut: Cut,
  decor: Decorations | null,
  parents: readonly string[] | null = null,
  terminator = '\n',
  mark = RIGHT_MARK,
  entry: ReflogEntry | null = null,
): string {
  const fmt = display.pretty
  const decorated = display.decorate !== Decoration.NONE
  const lead = display.leftRight || mark === BOUNDARY_MARK ? `${mark} ` : ''
  const length = display.abbrevCommit ? width : FULL_SHA
  const abbreviate = (oid: string) => cut(oid, width)
  const shown = (oid: string) => cut(oid, length)
  if (fmt.kind === 'oneline') {
    const line = (template: string): string =>
      renderTemplate(template, commit, shown, decor, undefined, undefined, null, '', mark, entry)
    if (entry !== null) return lead + line('%h%d %gD: %gs') + terminator
    return lead + (decorated ? line('%h%d %s') : oneline(commit, shown)) + terminator
  }
  if (TEMPLATE_KINDS.includes(fmt.kind)) {
    const text = renderTemplate(
      fmt.template ?? '',
      commit,
      abbreviate,
      decor,
      display.date,
      display.mailmap,
      parents,
      '',
      mark,
      entry,
    )
    if (fmt.kind === 'tformat') {
      return fmt.template === null || fmt.template === '' ? '' : text + terminator
    }
    return text
  }
  const block = presetBlock(
    commit,
    fmt.kind,
    abbreviate,
    display.date,
    display.useMailmap ? display.mailmap : [],
    parents,
  )
  const labels = decorated ? renderTemplate('%d', commit, abbreviate, decor) : ''
  const moved =
    entry === null
      ? []
      : [`Reflog: ${entry.selector} (${entry.who})`, `Reflog message: ${entry.message}`]
  return `${[`commit ${lead}${shown(commit.oid)}${labels}`, ...moved, ...block].join('\n')}\n`
}
