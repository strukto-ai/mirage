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

import type { FunctionSite } from '../../../session/functions.ts'
import { shellVoice } from '../../../../shell/voice.ts'
import type { RedirectResult } from '../../../../context/session_context.ts'
import { SHOPT_DEFAULTS } from '../../../../shell/constants.ts'
import { aliasRewrite, getText } from '../../../../shell/helpers.ts'
import type { TSNodeLike } from '../../../../shell/types.ts'
import { singleQuote } from '../../../../utils/quote.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import {
  ownRecord,
  sessionEntry,
  setSessionEntry,
  type SessionState,
} from '../../../session/session.ts'
import { scanOptions } from '../getopt.ts'
import { builtinUsage, fail, finish, ok, written } from '../shared.ts'
import type { BuiltinCall } from '../types.ts'
import { BAD_NAME_RE } from './constants.ts'
import type { AliasMark } from './types.ts'
import { checkEnv, entryBytes } from '../../../session/budget.ts'

/** Define or print aliases. `mark` is the read the definition sits in:
 * bash expands aliases as it reads, so the commands of that read still see
 * the value from before it. A definition whose name holds a metacharacter
 * is `invalid alias name`, while the same name looked up is only `not
 * found`, and `-p` with no alias defined is done before it reads an
 * operand (bash 5.2). */
export function handleAlias(
  args: string[],
  session: SessionState,
  mark: AliasMark,
): RedirectResult {
  const scan = scanOptions(args, 'p')
  if (scan.bad !== null)
    return fail(
      'alias',
      `${shellVoice()}alias: ${scan.bad}: invalid option\n${builtinUsage('alias')}`,
      2,
    )
  const operands = scan.operands
  const pieces: [boolean, string][] = []
  let failed = false
  if (scan.letters.includes('p') && Object.keys(session.aliases).length === 0) {
    return written('alias', pieces, 0)
  }
  if (operands.length === 0 || scan.letters.includes('p')) {
    for (const name of Object.keys(session.aliases).sort(compareCodePoints)) {
      pieces.push([false, `alias ${name}=${singleQuote(session.aliases[name] ?? '')}\n`])
    }
  }
  for (const word of operands) {
    const eq = word.indexOf('=')
    if (eq >= 0) {
      const name = word.slice(0, eq)
      if (name === '' || BAD_NAME_RE.test(name)) {
        failed = true
        pieces.push([
          true,
          name === ''
            ? `${shellVoice()}alias: ${word}: not found\n`
            : `${shellVoice()}alias: \`${name}': invalid alias name\n`,
        ])
        continue
      }
      const value = word.slice(eq + 1)
      const held = sessionEntry(session.aliases, name)
      checkEnv(session, held === undefined ? 0 : entryBytes(name, held), entryBytes(name, value))
      changing(session, name, mark)
      setSessionEntry(session.aliases, name, value)
      continue
    }
    const val = sessionEntry(session.aliases, word)
    if (val !== undefined) pieces.push([false, `alias ${word}=${singleQuote(val)}\n`])
    else {
      failed = true
      pieces.push([true, `${shellVoice()}alias: ${word}: not found\n`])
    }
  }
  return written('alias', pieces, failed ? 1 : 0)
}

/** Remove aliases: the named ones, or all under `-a`. The commands of the
 * read at `mark` still see the aliases it removes. */
export function handleUnalias(
  args: string[],
  session: SessionState,
  mark: AliasMark,
): RedirectResult {
  const scan = scanOptions(args, 'a')
  if (scan.bad !== null)
    return fail(
      'unalias',
      `${shellVoice()}unalias: ${scan.bad}: invalid option\n${builtinUsage('unalias')}`,
      2,
    )
  const operands = scan.operands
  if (scan.letters.includes('a')) {
    for (const name of Object.keys(session.aliases)) changing(session, name, mark)
    session.aliases = ownRecord<string>()
    return ok('unalias')
  }
  if (operands.length === 0) return fail('unalias', builtinUsage('unalias'), 2)
  const errors: string[] = []
  for (const name of operands) {
    if (sessionEntry(session.aliases, name) !== undefined) {
      changing(session, name, mark)
      // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
      delete session.aliases[name]
    } else errors.push(`${shellVoice()}unalias: ${name}: not found\n`)
  }
  return finish('unalias', errors)
}

/** Whether `expand_aliases` is on, which bash -c starts with off. */
export function aliasesOn(session: SessionState): boolean {
  return session.shopts.expand_aliases ?? SHOPT_DEFAULTS.get('expand_aliases') ?? false
}

/** Keep the value `name` had as the read at `mark` began, the first time
 * that read changes it, for the commands it read (`readValue`). Every read
 * keeps its own, so a nested one (`eval`) leaves the outer read's alone. */
function changing(session: SessionState, name: string, mark: AliasMark): void {
  let began = session.aliasMarks.get(mark.join())
  if (began === undefined)
    session.aliasMarks.set(mark.join(), (began = new Map<string, string | null>()))
  if (!began.has(name)) began.set(name, sessionEntry(session.aliases, name) ?? null)
}

function readValue(session: SessionState, name: string, mark: AliasMark): string | null {
  const began = session.aliasMarks.get(mark.join())
  if (began?.has(name) === true) return began.get(name) ?? null
  return sessionEntry(session.aliases, name) ?? null
}

function expanding(session: SessionState, mark: AliasMark): boolean {
  return session.expandAliasesMarks.get(mark.join()) ?? aliasesOn(session)
}

/**
 * Keep `expand_aliases` as the read at `mark` found it, before a `shopt` in
 * that read changes it: the commands of that read were expanded, or not,
 * already. Mirrors Python's note_expanding.
 */
export function noteExpanding(session: SessionState, mark: AliasMark): void {
  if (!session.expandAliasesMarks.has(mark.join()))
    session.expandAliasesMarks.set(mark.join(), expanding(session, mark))
}

/** The aliases in progress at each code unit of `node`: its slice of the
 * rewritten tree holding it, or the guards another tree inherits. */
function guards(session: SessionState, node: TSNodeLike): readonly ReadonlySet<string>[] {
  const scope = session.aliasExpansion
  const length = getText(node).length
  if (scope === null) return Array<ReadonlySet<string>>(length).fill(new Set())
  let root = node
  while (root.parent != null) root = root.parent
  if (root.id === scope.root) return scope.owners.slice(node.startIndex ?? 0, node.endIndex)
  return Array<ReadonlySet<string>>(length).fill(scope.names)
}

/**
 * The alias names a command word would expand as right now. bash checks a
 * word where a command starts for an alias before it checks for a reserved
 * word, so one of these names is a command there even when it is spelled
 * `fi` or `do`. Mirrors Python's expanding_aliases.
 */
export function expandingAliases(session: SessionState): ReadonlySet<string> {
  const blocked = session.aliasExpansion?.names
  const view = session.aliasView
  const names =
    view !== null ? Object.keys(view) : aliasesOn(session) ? Object.keys(session.aliases) : []
  return new Set(names.filter((name) => blocked?.has(name) !== true))
}

/**
 * The alias names a stored function's body is read with
 * (`bodyAliasValues`). Mirrors Python's body_aliases.
 */
export function bodyAliases(session: SessionState, site: FunctionSite | null): ReadonlySet<string> {
  return new Set(bodyAliasValues(session, site).keys())
}

/**
 * The aliases a stored function's body is read with: the ones its
 * definition saw, or the session's own for a definition that kept none (one
 * restored from a stored session). Mirrors Python's body_alias_values.
 */
export function bodyAliasValues(
  session: SessionState,
  site: FunctionSite | null,
): Map<string, string> {
  if (site?.aliases != null) return new Map(Object.entries(site.aliases))
  return new Map(aliasesOn(session) ? Object.entries(session.aliases) : [])
}

/**
 * The aliases a function defined by `node` keeps for its body. bash expands
 * a function's aliases as it reads the definition, so the body runs them as
 * they were then, whatever is defined or removed later: the aliases a use in
 * the read at `mark` would expand, none while `expand_aliases` is off, and
 * inside another function's body that body's own, less any alias being
 * expanded where the definition stands. What is read later (`eval`,
 * `source`, a trap action, `$( )`) reads the aliases as they are then.
 * Mirrors Python's alias_view.
 */
export function aliasView(
  session: SessionState,
  node: TSNodeLike,
  mark: AliasMark,
): Record<string, string> {
  const names = new Set(Object.keys(session.aliasView ?? session.aliases))
  if (session.aliasView === null)
    for (const name of session.aliasMarks.get(mark.join())?.keys() ?? []) names.add(name)
  const blocked = guards(session, node)[0] ?? new Set<string>()
  const view = ownRecord<string>()
  for (const name of names) {
    const value = aliasValue(session, name, mark, blocked)
    if (value !== null) setSessionEntry(view, name, value)
  }
  return view
}

/**
 * The alias text a command word expands to, or null. bash expands aliases
 * as it reads a command, so the word sees the aliases, and
 * `expand_aliases`, as the read at `mark` found them. Null when they are
 * not being expanded, when the word is no alias, or when it is guarded. In
 * a function's body the aliases are the ones its definition saw
 * (`aliasView`). Mirrors Python's alias_value.
 */
export function aliasValue(
  session: SessionState,
  name: string,
  mark: AliasMark,
  blocked: ReadonlySet<string>,
): string | null {
  if (blocked.has(name)) return null
  const view = session.aliasView
  if (view !== null) return sessionEntry(view, name) ?? null
  return expanding(session, mark) ? readValue(session, name, mark) : null
}

/**
 * Replace alias words, preserving the rest of the command and its guards.
 * Each insertion inherits the replaced word's guards and adds its name.
 * A trailing blank checks the next caller word through the same loop.
 */
export function aliasCommandText(
  session: SessionState,
  node: TSNodeLike,
  head: TSNodeLike,
  mark: AliasMark,
): [string, readonly ReadonlySet<string>[]] | null {
  return aliasRewrite(
    node,
    head,
    (name, blocked) => aliasValue(session, name, mark, blocked),
    guards(session, node),
  )
}

/** The read a command at `row` of the running parse belongs to (`readRow`).
 * Mirrors Python's alias_mark. */
export function aliasMark(session: SessionState, row: number): AliasMark {
  return [session.parseCurrent, session.parseRow + row]
}

/** The `alias` arm; the row marks the read the definition sits in. */
export function aliasBuiltin(call: BuiltinCall): Promise<RedirectResult> {
  const session = call.context.session
  return Promise.resolve(handleAlias([...call.argv.args], session, aliasMark(session, call.row)))
}

/** The `unalias` arm. */
export function unaliasBuiltin(call: BuiltinCall): Promise<RedirectResult> {
  const session = call.context.session
  return Promise.resolve(handleUnalias([...call.argv.args], session, aliasMark(session, call.row)))
}
