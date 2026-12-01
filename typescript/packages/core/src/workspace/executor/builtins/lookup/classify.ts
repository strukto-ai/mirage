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

import { storedFunctionText } from '../../../../shell/printer.ts'
import type { ParseScope } from '../../../../shell/parse/scope.ts'
import type { MountRegistry } from '../../../mount/registry.ts'
import { BASH_BUILTINS, KEYWORDS } from '../../../lookup/constants.ts'
import { lookup, lookupAll, program } from '../../../lookup/lookup.ts'
import { Consumer } from '../../../lookup/types.ts'
import type { SessionState } from '../../../session/session.ts'
import { BIN_PREFIX } from '../../../../shell/constants.ts'
import { DESCRIPTIONS } from './constants.ts'
import { NameKind, type OnPath } from './types.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import type { NamespaceLinks } from '../../../../view/types.ts'
import { remembered, searchPath, searchesPath, statBy } from '../../../lookup/search.ts'
import { resolvePath } from '../../../../utils/path.ts'
import { visibleEnv } from '../../../session/state.ts'
import { sessionEntry } from '../../../session/session.ts'
import { aliasesOn, bodyAliasValues } from '../alias/alias.ts'

// The kind one layer reports a name as. A function is a function and one
// of bash's own builtins is a builtin; every other layer runs a program,
// whose file is the name's under /usr/bin.
function kind(consumer: Consumer, name: string): NameKind {
  if (consumer === Consumer.FUNCTION) return NameKind.FUNCTION
  if (consumer === Consumer.SESSION && BASH_BUILTINS.has(name)) return NameKind.BUILTIN
  return NameKind.FILE
}

/**
 * Classify the name as the layer that would run it, null if none does.
 *
 * A layer that would run a program reports one only where the name has a
 * file (`program`): a word only the external fallback capture takes still
 * runs, but is not found, as bash reports a name its
 * `command_not_found_handle` would take.
 */
export function classify(
  name: string,
  session: SessionState,
  registry: MountRegistry,
  // Whether PATH holds a file for the name, as the search answered; null
  // reads Mirage's own programs.
  hasFile: boolean | null = null,
): NameKind | null {
  if (sessionEntry(session.aliases, name) !== undefined && aliasesOn(session)) return NameKind.ALIAS
  if (KEYWORDS.has(name)) return NameKind.KEYWORD
  const file = hasFile ?? program(name, session, registry) !== null
  const consumer = lookup(name, session, registry)
  if (consumer === Consumer.UNKNOWN) return file ? NameKind.FILE : null
  const nameKind = kind(consumer, name)
  if (nameKind === NameKind.FILE && !file) return null
  return nameKind
}

/**
 * Classify every layer holding the name, most-preferred first.
 *
 * A reserved word goes first and does not end the walk: bash prints both
 * lines when a function shares a keyword's name (pinned:
 * `function time { :; }; type -a time` prints the keyword line then the
 * function line). mirage's parser is looser than bash's about reserved
 * words as function names, so the shadow is reachable here for any of
 * them, and hiding it would leave `type -a` claiming a keyword while the
 * line runs the function.
 *
 * Duplicate kinds are dropped, since the kinds are coarser than the
 * layers: a program both a mount and a CLI answer for is one file. A
 * builtin that is a program too ends with that file's line, as bash's
 * `type -a echo` does after its builtin line. A file is reported only
 * where `program` finds one, so a layer the name runs from without a file
 * (the external fallback, a mount command under a shell-only builtin)
 * prints no line.
 */
export function classifyAll(
  name: string,
  session: SessionState,
  registry: MountRegistry,
  // Whether PATH holds a file for the name, as the search answered; null
  // reads Mirage's own programs.
  hasFile: boolean | null = null,
): NameKind[] {
  // An alias is reported first, and only while `expand_aliases` is on, as
  // bash does: with it off (bash -c's default) `type` and `command -v` look
  // past the definition as the parser does.
  const kinds: NameKind[] =
    sessionEntry(session.aliases, name) !== undefined && aliasesOn(session) ? [NameKind.ALIAS] : []
  if (KEYWORDS.has(name)) kinds.push(NameKind.KEYWORD)
  const file = hasFile ?? program(name, session, registry) !== null
  for (const consumer of lookupAll(name, session, registry)) {
    const nameKind = kind(consumer, name)
    if (nameKind === NameKind.FILE && !file) continue
    if (!kinds.includes(nameKind)) kinds.push(nameKind)
  }
  if (!kinds.includes(NameKind.FILE) && file) kinds.push(NameKind.FILE)
  return kinds
}

/**
 * The kinds to report for one name: hide a layer, then take the top.
 *
 * Hiding is a filter over the layer list, never an edit to the session,
 * and it runs before the winner is picked. That order is what keeps the
 * winner honest: `type -f` reports the layer under a shadowing function,
 * where filtering afterwards would report nothing at all.
 */
export function locations(
  name: string,
  session: SessionState,
  registry: MountRegistry,
  allMode: boolean,
  drop: NameKind | null = null,
  hasFile: boolean | null = null,
): NameKind[] {
  let kinds = classifyAll(name, session, registry, hasFile)
  if (drop !== null) kinds = kinds.filter((kind) => kind !== drop)
  return allMode ? kinds : kinds.slice(0, 1)
}

/** The path of a program's file, where PATH finds it. */
export function programFile(name: string): string {
  return `${BIN_PREFIX}/${name}`
}

/** Render the verbose line `command -V` and `type` print. A function's line
 * is followed by its body as `declare -f` prints it, and a file's names where
 * PATH found it (`onPath`), or that the shell remembered it there (`hash`).
 * `session` is needed to read an alias's value and a function's body; every
 * other kind renders from the name alone. */
export function describe(
  name: string,
  kind: NameKind,
  session?: SessionState,
  parser?: ParseScope,
  onPath?: OnPath | null,
): string {
  if (kind === NameKind.ALIAS && session !== undefined) {
    return `${name} is aliased to \`${sessionEntry(session.aliases, name) ?? ''}'`
  }
  const body = session === undefined ? undefined : sessionEntry(session.functions, name)
  if (kind === NameKind.FUNCTION && session !== undefined && body !== undefined)
    return `${name} is a function\n${storedFunctionText(name, body, parser, bodyAliasValues(session, session.functionSite(name, body)))}`
  const file = onPath?.files[0]
  if (kind === NameKind.FILE && file !== undefined) {
    return onPath?.hashed === true ? `${name} is hashed (${file})` : `${name} is ${file}`
  }
  if (kind === NameKind.FILE) return `${name} is ${programFile(name)}`
  return `${name} is ${DESCRIPTIONS[kind] ?? ''}`
}

/** Options to `pathFiles`. */
export interface PathFilesOptions {
  /** Each file that may run rather than the first (`type -a`). */
  readonly every?: boolean
  /** Name only files that may run (`which`). */
  readonly runnable?: boolean
  /**
   * The PATH searched when it is not the shell's own (`command -p`, a
   * program's); undefined searches the shell's own, which reads its hash
   * table, null one unset.
   */
  readonly path?: string | null
}

/**
 * What bash's command search finds on PATH for each name, as `type`,
 * `command -v` and `which` report it. The shell answers a name it
 * remembered (`hash`) from there, and counts the look-up as a hit; a
 * function or builtin of its own never reads the table. `every` (`type -a`)
 * searches the whole of PATH instead, as does a search on another PATH
 * (`command -p`, a program's), which has no table of the shell's. Where no
 * file on PATH may run, the shell still names the first it found without an
 * execute bit, and `which` names none. Mirrors Python's `path_files`.
 */
export async function pathFiles(
  names: readonly string[],
  session: SessionState,
  registry: MountRegistry,
  dispatch: DispatchFn,
  links: NamespaceLinks | null,
  options: PathFilesOptions = {},
): Promise<Map<string, OnPath>> {
  session.syncHash()
  const own = options.path === undefined
  const path = own ? (visibleEnv(session).PATH ?? null) : (options.path ?? null)
  const every = options.every ?? false
  const stat = statBy(dispatch)
  const answered = new Map<string, OnPath>()
  for (const name of names) {
    if (name === '' || name.includes('/') || answered.has(name)) continue
    const hashed =
      own && !every && searchesPath(name, session, registry)
        ? await remembered(name, session, registry, stat, links)
        : null
    if (hashed !== null) {
      answered.set(name, { files: [hashed.path], hashed: true })
      continue
    }
    const found = await searchPath(name, session, registry, stat, links, path, every)
    answered.set(name, {
      files: found
        .filter((file) => file.executable || options.runnable !== true)
        .map((file) =>
          path !== null && path !== '' ? file.path : resolvePath(file.path, session.cwd),
        ),
      hashed: false,
    })
  }
  return answered
}
