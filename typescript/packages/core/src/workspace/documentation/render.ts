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

import { GENERAL_COMMANDS } from '../../commands/builtin/general/index.ts'
import { GENERIC_COMMANDS } from '../../commands/builtin/generic_bind/factory.ts'
import { nodeHelp, ownsArgv } from '../../commands/cli/walk.ts'
import type { CommandSpec, CommandSpecInit, UsageStyle } from '../../commands/spec/types.ts'
import { effectivePathMode } from '../../context/session_context.ts'
import { decide } from '../../policy/match/decide.ts'
import { type CommandRead, Outcome } from '../../policy/types.ts'
import { MountMode, PathSpec } from '../../types.ts'
import { isGlob, pathVisible } from '../../utils/hidden.ts'
import { compareCodePoints } from '../../utils/sort.ts'
import type { MountEntry } from '../mount/mount.ts'
import type { MountRegistry } from '../mount/registry.ts'
import { readLine } from '../executor/command/reading.ts'
import { unlistedService } from '../node/admission.ts'
import type { SessionState } from '../session/session.ts'
import { ASKS, CHANGES, INDEX_KEY, INTRO, READS, REFUSED, WALKS } from './constants.ts'
import type { Change } from './types.ts'
import { lineFacts } from '../lookup/index.ts'
import { rstripSlash } from '../../utils/slash.ts'

const SHARED: ReadonlySet<string> = new Set(
  [...GENERIC_COMMANDS, ...GENERAL_COMMANDS].map((c) => c.name),
)
const SEARCHES: readonly string[] = ['grep -r', 'rg']
const FINDS: readonly string[] = ['grep', 'rg']
const ANSWERS: readonly string[] = [
  'search_files',
  'files_containing',
  'lines_containing',
  ...ASKS.map(([op]) => op),
]

/**
 * The mounts the documents describe, each with its prefix and the mode in
 * force there: every one the session sees but mirage's commands, history
 * and documents.
 */
function* listed(
  registry: MountRegistry,
  session: SessionState,
): Generator<[MountEntry, string, MountMode]> {
  for (const mount of [...registry.visibleMounts()].sort((a, b) =>
    compareCodePoints(a.prefix, b.prefix),
  )) {
    const prefix = mount.prefix.replace(/\/$/, '') || '/'
    if (
      ['/usr/bin', '/.bash_history'].includes(prefix) ||
      ['history', 'bin', 'document'].includes(mount.vfs.name) ||
      !pathVisible(session.visibility, prefix)
    )
      continue
    yield [mount, prefix, effectivePathMode(prefix, mount.prefix, mount.mode, session)]
  }
}

/**
 * Whether the session's profile lets a line of `words` run in `cwd`: the
 * documents name nothing the profile refuses. Empty `words` is a
 * redirection, which no rule names. `registry` holds the mounts and CLIs,
 * whose grammars read the line as execution reads it, and which refuse a
 * CLI reaching a service as execution refuses it under a profile that
 * hides paths. `inside` names a file under `cwd`, so that a rule written
 * for paths there speaks; a CLI names none. `node` says `words` are a
 * command tree's name and a subcommand path from its spec, judged as that
 * node: the options a node requires are no part of the question, so no
 * line is read.
 */
export function allowed(
  session: SessionState,
  registry: MountRegistry,
  cwd: string,
  words: readonly string[],
  inside = false,
  node = false,
): boolean {
  const [command, ...argv] = words
  if (command === undefined) return true
  const paths = inside ? [PathSpec.fromStrPath(`${rstripSlash(cwd)}/<file>`)] : []
  const facts = lineFacts(command, words, cwd)
  let tokens: readonly string[]
  let program: readonly string[]
  let read: CommandRead | null
  if (node) {
    tokens = program = [...words]
    read = { path: [...words], flags: [], operands: [] }
  } else {
    const reading = readLine(registry, command, argv, argv, cwd)
    tokens = reading.tokens
    program = reading.program
    read = reading.read
  }
  const ctx = {
    command,
    paths,
    argv,
    cwd,
    tokens,
    program,
    read,
    subtree: facts.subtree,
    moveTarget: facts.moveTarget,
  }
  if (unlistedService(ctx, registry, session)) return false
  return decide(ctx, session.commands).outcome !== Outcome.DENY
}

/**
 * Whether the profile lets some line of `words` do its work on a file under
 * `path`. A line starting with one of the `claimed` longer commands, which
 * are answered on their own, does not count here. `node` says `words` name
 * a command tree's node (`allowed`).
 */
function runnable(
  session: SessionState,
  registry: MountRegistry,
  path: string,
  words: readonly string[],
  claimed: readonly (readonly string[])[] = [],
  node = false,
): boolean {
  return (
    !claimed.some((k) => k.every((w, i) => words[i] === w)) &&
    allowed(session, registry, path, words, true, node)
  )
}

/**
 * Whether the profile lets `change` run at `path`. A longer form another
 * change names counts for that change alone where it runs on other ops
 * (`tee -a` appends where `tee` writes); one running on more ops (`rm -r`)
 * does this change's work on a file too.
 */
function admitted(
  session: SessionState,
  registry: MountRegistry,
  path: string,
  change: Change,
): boolean {
  const size = change.command.length
  const claimed = CHANGES.filter(
    (other) =>
      other.command.length > size &&
      change.command.every((w, i) => other.command[i] === w) &&
      !change.needs.every((ops) =>
        other.needs.some((more) => ops.every((op) => more.includes(op))),
      ),
  ).map((other) => other.command)
  return runnable(session, registry, path, change.command, claimed)
}

/**
 * Whether the profile lets the mount's own command `name` run at `path`
 * without changing files, and whether it lets it change them. A command tree
 * answers leaf by leaf, each by its own `write`.
 */
function uses(
  session: SessionState,
  registry: MountRegistry,
  mount: MountEntry,
  path: string,
  name: string,
): [boolean, boolean] {
  const tree = mount.cliFor(name)
  if (tree === null) {
    const ok = runnable(session, registry, path, [name])
    const writes = mount.mayWrite(name)
    return [ok && !writes, ok && writes]
  }
  const leaves = Object.entries(tree.handlers)
    .filter(([, handler]) => handler.fn !== null)
    .map(
      ([verbs, handler]) =>
        [
          handler.write,
          runnable(session, registry, path, [name, ...verbs.split(' ').filter(Boolean)], [], true),
        ] as const,
    )
  return [leaves.some(([write, ok]) => ok && !write), leaves.some(([write, ok]) => ok && write)]
}

/** The mount's own commands that the profile lets change files at `path`. */
function writers(
  session: SessionState,
  registry: MountRegistry,
  mount: MountEntry,
  path: string,
): string[] {
  return Object.keys(mount.commands())
    .filter((n) => !SHARED.has(n))
    .sort(compareCodePoints)
    .filter((n) => uses(session, registry, mount, path, n)[1])
}

function works(mount: MountEntry, change: Change): boolean {
  return change.needs.some((ops) => ops.every((op) => mount.answers(op)))
}

function code(text: string): string {
  return '`' + text.replaceAll('|', '\\|') + '`'
}

function listing(items: readonly string[]): string {
  if (items.length < 2) return items.join('')
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1) ?? ''}`
}

function agree(items: readonly string[], verb: string): string {
  return items.length > 1 ? verb : verb + 's'
}

/** `text` in a code fence longer than any fence line inside it, spaces around one included. */
function fenced(text: string, info: string): string {
  const fence = '`'.repeat(
    Math.max(
      3,
      ...text
        .split('\n')
        .map((s) => s.trim())
        .filter((s) => /^`+$/.test(s))
        .map((s) => s.length + 1),
    ),
  )
  return `${fence}${info}\n${text}\n${fence}`
}

function table(
  head: readonly [string, string],
  rows: readonly (readonly [string, string])[],
): string {
  return [
    `| ${head[0]} | ${head[1]} |`,
    '| --- | --- |',
    ...rows.map(([path, text]) => `| ${path} | ${text} |`),
  ].join('\n')
}

/**
 * The mode VFS.md states for `path`: `read` where a write mode lets no
 * command the profile allows change a file there, neither a Unix one nor
 * one of the mount's own.
 */
function granted(
  session: SessionState,
  registry: MountRegistry,
  mount: MountEntry,
  path: string,
  mode: MountMode,
): MountMode {
  if (
    mode === MountMode.WRITE &&
    writers(session, registry, mount, path).length === 0 &&
    !CHANGES.some((c) => admitted(session, registry, path, c) && works(mount, c))
  )
    return MountMode.READ
  return mode
}

/**
 * Whether the mount is plain files to an agent: no layout of its own and
 * nothing it answers in place of reading them. Which VFS holds such files
 * changes nothing a command does, so the documents leave its name out.
 */
function plain(mount: MountEntry): boolean {
  return mount.vfs.vfsMd.trim() === '' && !ANSWERS.some((op) => mount.answers(op))
}

/** What VFS.md's first table says of a path: its mode, after its VFS unless that is plain files. */
function description(mount: MountEntry, mode: MountMode): string {
  return plain(mount) ? mode : `${code(mount.vfs.name)}, ${mode}`
}

/** Group search commands that the session can run with the same flags. */
function searchForms(
  runs: (words: readonly string[]) => boolean,
  wholeWord: boolean,
): Map<string, string[]> {
  const forms = new Map<string, string[]>()
  for (const name of SEARCHES) {
    const words = name.split(' ')
    let suffix = ''
    if (wholeWord) {
      const flags = ['-w', '-x'].filter((f) => runs([...words, f])).map(code)
      if (!flags.length) continue
      suffix = ' with ' + flags.join(' or ')
    } else if (!runs(words)) continue
    forms.set(suffix, [...(forms.get(suffix) ?? []), code(name)])
  }
  return forms
}

/** What one path supports, as VFS.md states it. */
function supported(
  session: SessionState,
  registry: MountRegistry,
  mount: MountEntry,
  path: string,
  mode: MountMode,
): string {
  const runs = (words: readonly string[]): boolean => runnable(session, registry, path, words)
  const reads = READS.filter((c) => runs([c])).map(code)
  const changes = CHANGES.filter((c) => admitted(session, registry, path, c))
  const working = changes
    .filter((c) => mode !== MountMode.READ && works(mount, c))
    .map((c) => c.label)
  const unrestricted = reads.length === READS.length && changes.length === CHANGES.length
  const parts: string[] = []
  if (unrestricted && working.length > 0 && 2 * working.length > changes.length) {
    parts.push('Almost all Unix commands.')
  } else {
    let text = 'Commands that read files'
    if (reads.length > 0) text += ` (${reads.join(', ')} and the rest)`
    if (working.length > 0) text += `, and ${listing(working)}`
    parts.push(text + '.')
  }
  const name = code(mount.vfs.name)
  if (mount.answers('search_files') || mount.answers('files_containing')) {
    const forms = searchForms(runs, mount.vfs.wholeWordSearch)
    for (const [wordText, searches] of forms) {
      const query =
        mount.vfs.name === 'sql' ? 'can ask SQLite' : `${agree(searches, 'ask')} ${name}`
      parts.push(`${listing(searches)}${wordText} ${query} which files may match.`)
    }
    if (forms.size && mount.vfs.name === 'sql') parts.push('Postgres searches walk the files.')
  }
  const finds = FINDS.filter((c) => runs([c])).map(code)
  if (finds.length > 0 && mount.answers('lines_containing'))
    parts.push(`${listing(finds)} ${agree(finds, 'ask')} ${name} for the matching lines.`)
  const asks: string[] = []
  for (const [op, command] of ASKS) {
    if (!mount.answers(op) || !runs(command.split(' '))) continue
    if (mount.vfs.name === 'wandb' && op === 'first_lines') {
      parts.push(
        '`head` can preview up to one page of lines from `history.jsonl`. Byte counts, larger line counts and other files use a regular read.',
      )
    } else {
      asks.push(code(command))
    }
  }
  if (asks.length > 0)
    parts.push(`${listing(asks)} ${agree(asks, 'ask')} ${name} instead of reading a file.`)
  const offered = (name: string): boolean => {
    const [reads, writes] = uses(session, registry, mount, path, name)
    return reads || (writes && mode !== MountMode.READ)
  }
  const own = Object.keys(mount.commands())
    .filter((n) => !SHARED.has(n))
    .sort(compareCodePoints)
    .filter(offered)
    .map(code)
  if (own.length > 0) parts.push(`Also ${listing(own)}.`)
  return parts.join(' ')
}

/** Where one path differs from a local filesystem. */
function limitations(
  session: SessionState,
  registry: MountRegistry,
  mount: MountEntry,
  path: string,
  mode: MountMode,
): string {
  const runs = (words: readonly string[]): boolean => runnable(session, registry, path, words)
  const parts: string[] = []
  if (mode === MountMode.READ) {
    parts.push('Read only: no command changes files.')
  } else {
    const changes = CHANGES.filter((c) => admitted(session, registry, path, c))
    const missing = changes.filter((c) => !works(mount, c)).map((c) => c.label)
    if (missing.length > 0 && missing.length === changes.length)
      parts.push('No Unix command changes files.')
    else if (missing.length > 0) parts.push(`Not supported: ${missing.join(', ')}.`)
  }
  const vfs = mount.vfs
  const searches =
    mount.answers('search_files') || mount.answers('files_containing')
      ? [...searchForms(runs, vfs.wholeWordSearch).values()].flat()
      : []
  if (searches.length > 0) {
    const reads = `${listing(searches)} ${agree(searches, 'read')}`
    if (vfs.wholeWordSearch) parts.push(`For substring searches, ${reads} every file.`)
    if (vfs.searchable !== null)
      parts.push(
        `${code(vfs.name)} answers only for ${listing(vfs.searchable.map(code))}; ` +
          `${reads} every other file.`,
      )
  }
  if (searches.length > 0 && mount.answers('search_files') && vfs.searchLimit !== null) {
    const cap =
      vfs.searchLimit >= 0 ? `after ${String(vfs.searchLimit)} files` : 'only when complete'
    parts.push(`Indexed searches stop ${cap} by default.`)
  }
  if (vfs.walkLimit >= 0) {
    const limit = String(vfs.walkLimit)
    const walks = WALKS.filter((c) => runs(c.split(' '))).map(code)
    const refused = REFUSED.filter((c) => runs(c.split(' '))).map(code)
    let text =
      walks.length > 0
        ? `${listing(walks)} ${agree(walks, 'stop')} after ${limit} files; a glob matching more`
        : `A glob matching more than ${limit} files`
    text += refused.length > 0 ? `, ${listing(refused)} are refused` : ' is refused'
    parts.push(text + '.')
  }
  return parts.join(' ') || 'None.'
}

/**
 * The mount's notes on a companion CLI whose program is installed, each
 * naming the head it is installed under (the first by name when it is
 * installed twice). An MCP or OpenAPI tree is its own program, whatever its
 * head, so it never takes a builtin's note.
 */
function companions(registry: MountRegistry, mount: MountEntry, prefix: string): string[] {
  const installed = [...registry.tools.items()].sort(([a], [b]) => compareCodePoints(a, b))
  const notes: string[] = []
  for (const [program, note] of Object.entries(mount.vfs.cliMd)) {
    const found = installed.find(([, install]) => install.cli.spec.name === program)
    if (found === undefined) continue
    const fill: Record<string, string> = { prefix, cli: found[0] }
    notes.push(note.replace(/\{(prefix|cli)\}/g, (_, key: string) => fill[key] ?? ''))
  }
  return notes
}

/**
 * Describe the current namespace without enumerating backend data: each
 * path, its layout, and the Unix commands it supports.
 */
export function vfsMd(registry: MountRegistry, session: SessionState): string {
  const paths: [string, string][] = []
  const layouts: string[] = []
  const commands: [string, string][] = []
  const limits: [string, string][] = []
  const vis = session.visibility
  for (const [mount, prefix, mode] of listed(registry, session)) {
    const shown = granted(session, registry, mount, prefix, mode)
    paths.push([code(prefix), description(mount, shown)])
    commands.push([code(prefix), supported(session, registry, mount, prefix, shown)])
    limits.push([code(prefix), limitations(session, registry, mount, prefix, shown)])
    // Backend prose is not a permission document. Under a restricted view
    // it can advertise hidden paths or verbs, so describe only structured
    // facts rather than interpolate unrestricted guidance.
    if (
      vis.paths === null &&
      vis.shown === null &&
      session.commands === null &&
      mode === mount.mode &&
      mount.vfs.vfsMd.trim() !== ''
    ) {
      const layout = [
        mount.vfs.vfsMd
          .replaceAll('{prefix}', () => prefix)
          .replace(/^\n+/, '')
          .trimEnd(),
        ...companions(registry, mount, prefix),
      ]
        .join('\n')
        .replace(/^\n+/, '')
        .trimEnd()
      // A backtick or line break in the prefix could close a code span or
      // fence it is put in, so such a layout stays text.
      layouts.push(
        `### ${code(prefix)}\n\n${/[`\n\r]/.test(prefix) ? fenced(layout, 'text') : layout}`,
      )
    }
    for (const entry of vis.shown?.entries ?? []) {
      if (entry.mode === null || isGlob(entry.path) || !pathVisible(vis, entry.path)) continue
      if (registry.tryMountFor(entry.path) === mount) {
        const effective = granted(
          session,
          registry,
          mount,
          entry.path,
          effectivePathMode(entry.path, mount.prefix, mount.mode, session),
        )
        const at = code(entry.path)
        paths.push([at, description(mount, effective)])
        commands.push([at, supported(session, registry, mount, entry.path, effective)])
        limits.push([at, limitations(session, registry, mount, entry.path, effective)])
      }
    }
  }
  const parts = [
    '---\nname: workspace-filesystem\ndescription: The virtual filesystem layout of this workspace.\n---',
    '# Virtual Filesystem',
    INTRO,
  ]
  if (paths.length === 0) {
    parts.push('No paths are visible.')
  } else {
    parts.push(
      table(['Path', 'Description'], paths),
      ...(layouts.length > 0 ? ['## VFS Layout', ...layouts] : []),
      '## Supported Unix Commands for VFS',
      'Unix commands work on each path as on a local filesystem, as far as the path supports them:',
      table(['Path', 'Supported'], commands),
      '## Limitations of Unix Commands for VFS',
      'Where a path differs from a local filesystem:',
      table(['Path', 'Limitations'], limits),
    )
  }
  parts.push("Run `man <cmd>` or `<cmd> --help` for one command's usage.")
  return parts.join('\n\n') + '\n'
}

/**
 * The help pages of one CLI node and the descendants the profile refuses
 * `--help` above. A node gets a page when the profile allows it or leads to a
 * descendant it allows, so a group's own options stay documented; a page lists
 * only the children leading to an allowed one. A node the profile allows
 * answers `--help` for what is under it, so it stops there, but for a child
 * whose `--help` would not answer (`answersHelp`), which keeps its page.
 */
export function cliPages(
  head: string,
  node: CommandSpec,
  style: UsageStyle,
  session: SessionState,
  registry: MountRegistry,
  path: readonly string[] = [],
): string[] {
  const children = node.subcommands.map(
    (child) =>
      [child, cliPages(head, child, style, session, registry, [...path, child.name])] as const,
  )
  const pages: string[] = []
  const words = [head, ...path]
  const kept = children.filter(([, found]) => found.length > 0).map(([child]) => child)
  const helps = allowed(session, registry, session.cwd, words, false, true)
  if (kept.length > 0 || helps) {
    const name = words.join(' ')
    const init: CommandSpecInit = node
    // Rebuilt as the node's own class, so a root whose verb may be left out
    // keeps its `[COMMAND]` the way Python's `replace` keeps it.
    const Spec = node.constructor as new (init: CommandSpecInit) => CommandSpec
    const text = nodeHelp(name, new Spec({ ...init, subcommands: kept }), style).trimEnd()
    pages.push(`## \`${name}\`\n\n${fenced(text, 'text')}`)
  }
  for (const [child, found] of children) {
    const skip = helps && answersHelp([...words, child.name], child, session, registry)
    pages.push(...(skip ? found.slice(1) : found))
  }
  return pages
}

/**
 * Whether `<words> --help` shows `node`'s help page: it is built with help
 * and the profile lets that line run, flags read as execution reads them.
 * Mirrors Python's `answers_help`.
 */
function answersHelp(
  words: readonly string[],
  node: CommandSpec,
  session: SessionState,
  registry: MountRegistry,
): boolean {
  return node.addHelp && allowed(session, registry, session.cwd, [...words, '--help'])
}

/**
 * Whether `node` leads to a subcommand the profile lets run; null when
 * `--help` would not answer on the way to one: at `node` or at a subcommand
 * under it. Mirrors Python's `help_route`.
 */
function helpRoute(
  words: readonly string[],
  node: CommandSpec,
  session: SessionState,
  registry: MountRegistry,
): boolean | null {
  if (node.subcommands.length === 0) {
    if (!allowed(session, registry, session.cwd, words, false, true)) return false
  } else {
    const found = node.subcommands.map((child) =>
      helpRoute([...words, child.name], child, session, registry),
    )
    if (found.includes(null)) return null
    if (!found.includes(true)) return false
  }
  return answersHelp(words, node, session, registry) ? true : null
}

/**
 * The first-level subcommands of one CLI that lead to one the profile lets
 * run, for its index line, empty when none does; null when the CLI keeps its
 * help pages instead: its root runs (a program parsing its own arguments
 * among them) or takes options of its own, or `--help` would not answer on
 * the way to a subcommand it lists. Mirrors Python's `cli_index`.
 */
function cliIndex(
  head: string,
  spec: CommandSpec,
  session: SessionState,
  registry: MountRegistry,
): string[] | null {
  if (spec.arguments.length > 0 || spec.subcommands.length === 0) return null
  const names: string[] = []
  for (const child of spec.subcommands) {
    const found = helpRoute([head, child.name], child, session, registry)
    if (found === null) return null
    if (found) names.push(child.name)
  }
  return names
}

/**
 * Render the skill: the registered CLIs the session's profile lets it run,
 * from their specs. A CLI whose first-level subcommands each answer `--help`
 * gets one line naming them; any other keeps its help pages. Mirrors
 * Python's `skill_md`.
 */
export function skillMd(registry: MountRegistry, session: SessionState): string {
  const front =
    '---\nname: workspace-commands\ndescription: The CLIs registered in this workspace and how to call them.\n---'
  const lines: string[] = []
  const sections: string[] = []
  for (const [head, install] of [...registry.tools.items()].sort(([a], [b]) =>
    compareCodePoints(a, b),
  )) {
    const spec = install.cli.spec
    const names = cliIndex(head, spec, session, registry)
    if (names !== null) {
      if (names.length > 0) lines.push(`${head} (${String(names.length)}): ${names.join(' ')}`)
      continue
    }
    const pages = cliPages(head, spec, spec.usageStyle, session, registry)
    if (pages.length === 0) continue
    if (ownsArgv(install.cli))
      pages.push(
        'This program parses its own arguments; only its registered description is available here.',
      )
    sections.push(pages.join('\n\n'))
  }
  let parts: string[]
  if (lines.length > 0) parts = [front, '# Commands', INDEX_KEY, lines.join('\n')]
  else if (sections.length > 0)
    parts = [
      front,
      '# Available commands',
      'These commands are registered with this shell; `--help` after a command or subcommand shows its usage.',
    ]
  else parts = [front, '# Available commands', 'No CLIs are registered.']
  return [...parts, ...sections].join('\n\n') + '\n'
}
