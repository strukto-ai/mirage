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
import { invokedEnvNames, suppliedEnvNames } from '../../commands/cli/walk.ts'
import { YieldBudget } from '../../io/yield_budget.ts'
import type { Runtime } from '../../runtime/base.ts'
import { WHOLE_LINE } from '../../runtime/constants.ts'
import type { RouteDecision } from '../../runtime/types.ts'
import { WorkspaceRuntime } from '../../runtime/workspace.ts'
import { SecretsError } from '../../secrets/errors.ts'
import { fieldSummary } from '../../secrets/summary.ts'
import { fetchSecret } from '../../secrets/registry.ts'
import type { ResolvedSource } from '../../secrets/types.ts'
import { ShellArray } from '../../shell/array.ts'
import { SHOPT_DEFAULTS } from '../../shell/constants.ts'
import {
  arithReads,
  assignmentValues,
  commandInvocations,
  commandWords,
  envReads,
  identifierNames,
  implicitReads,
  opaqueReads,
  referencedNames,
} from '../../shell/parse/index.ts'
import { walkNamedOutsideDefs } from '../../shell/parse/names.ts'
import { type ManagedRef, type ShellVar, VarAttr, withValue } from '../../shell/variable.ts'
import type { TSNodeLike } from '../../shell/types.ts'
import { varHidden } from '../../utils/hidden.ts'
import { lookup } from '../lookup/lookup.ts'
import { Consumer } from '../lookup/types.ts'
import type { MountRegistry } from '../mount/registry.ts'
import { parseFunction } from '../../shell/helpers.ts'
import type { SessionManager } from '../session/manager.ts'
import { type SessionState, sessionEntry } from '../session/session.ts'
import { deref } from '../session/state.ts'
import type { CLIInstall } from '../tools/types.ts'
import { parse } from '../../shell/parse/parse.ts'
import { compareCodePoints } from '../../stdlib/str.ts'
import { abortable, makeAbortError } from '../../stdlib/asyncio.ts'

// Appended to an alias value before parsing it for the read walk: the
// rest of the invoking line lands there at dispatch, so the trailing
// command's arguments are statically unknowable, never absent. "$@" is
// bash's own spelling for those words, and it parses as a special
// variable no read walk collects -- a synthetic *name* here would be a
// real variable a workspace could manage, and every alias would read it.
const ALIAS_REST = ' "$@"'

// A substitution runs commands of its own, read when it runs: a prefix
// assignment holding one runs code before the masks land, and one in a
// stored body reads the aliases of that moment, not the body's saved ones.
const SUBSTITUTIONS: ReadonlySet<string> = new Set(['command_substitution', 'process_substitution'])

/**
 * Function bodies the line itself defines, every one per name.
 *
 * A name defined more than once on the line keeps every body: which
 * definition an invocation runs depends on where it sits between them
 * (`f() { :; }; f; f() { ...; }; f` runs both), so all of them may be
 * selected.
 */
function definedBodies(node: TSNodeLike): Map<string, TSNodeLike[]> {
  const out = new Map<string, TSNodeLike[]>()
  const stack: TSNodeLike[] = [node]
  for (;;) {
    const current = stack.pop()
    if (current === undefined) break
    if (current.type === 'function_definition') {
      const nameNode = current.childForFieldName?.('name') ?? null
      const body = current.childForFieldName?.('body') ?? null
      if (nameNode !== null && nameNode.text !== '' && body !== null) {
        const bodies = out.get(nameNode.text)
        if (bodies === undefined) out.set(nameNode.text, [body])
        else bodies.push(body)
      }
    }
    for (const child of current.namedChildren) stack.push(child)
  }
  return out
}

/**
 * The line's tree plus every body its command words can run.
 *
 * A body runs at invocation, not where it is defined, so the read
 * walks skip definition subtrees; this is where an invoked body joins
 * back in. A command word pulls in every body it could select, all of
 * them rather than the likeliest: the session's stored function AND
 * the line's own redefinition (`f; f() { :; }` runs the stored body
 * first, so neither may shadow the other), and a stored alias's
 * expansion, reparsed here because dispatch reparses it after this
 * pass has already run. The line, and a body it defines, read the live
 * aliases, only under `expand_aliases` (the gate alias expansion applies
 * at dispatch); a stored function's body reads the ones its definition
 * saved, except in a substitution, which is read when it runs and so
 * reads the live ones. Each name resolves once per alias table, so mutual
 * recursion terminates; over-selection only ever over-fetches,
 * under-selection is the bug.
 */
export async function lineNodes(
  node: TSNodeLike,
  session: SessionState,
  budget: YieldBudget,
): Promise<TSNodeLike[]> {
  const defined = definedBodies(node)
  const live: Readonly<Record<string, string>> =
    (session.shopts.expand_aliases ?? SHOPT_DEFAULTS.get('expand_aliases') ?? false)
      ? session.aliases
      : {}
  const nodes: TSNodeLike[] = [node]
  const seen = new Map<Readonly<Record<string, string>>, Set<string>>()
  const expanded = new Map<Readonly<Record<string, string>>, Set<string>>()
  const frontier: [TSNodeLike, Readonly<Record<string, string>>][] = [[node, live]]
  for (;;) {
    const next = frontier.pop()
    if (next === undefined) break
    await budget.run()
    const [current, aliases] = next
    let done = seen.get(aliases)
    if (done === undefined) seen.set(aliases, (done = new Set()))
    let spread = expanded.get(aliases)
    if (spread === undefined) expanded.set(aliases, (spread = new Set()))
    const nested: ReadonlySet<string> = aliases !== live ? SUBSTITUTIONS : new Set()
    for (const outer of walkNamedOutsideDefs(current, nested)) {
      for (const child of outer.namedChildren)
        if (nested.has(child.type)) frontier.push([child, live])
    }
    const plain = commandWords(current, nested, true)
    for (const word of commandWords(current, nested)) {
      await budget.run()
      const found: [TSNodeLike, Readonly<Record<string, string>>][] = []
      if (!done.has(word)) {
        done.add(word)
        const stored = Object.hasOwn(session.functions, word) ? session.functions[word] : undefined
        const site = session.functionSites.get(word)
        const saved = site?.source === stored && site?.aliases != null ? site.aliases : live
        if (stored !== undefined) {
          for (const body of parseFunction(stored, (line) =>
            parse(line, new Set(Object.keys(saved))),
          ))
            found.push([body, saved])
        }
        for (const body of defined.get(word) ?? []) found.push([body, live])
      }
      // A quoted head runs past an alias, so the alias is visited apart: a
      // bare use later on (a body's) still expands it.
      const aliased = plain.has(word) && !spread.has(word) ? sessionEntry(aliases, word) : undefined
      // An alias is a textual prefix: dispatch appends the
      // invocation's rest to the value, so the value's trailing
      // command is parsed with a dynamic rest-word. That keeps its
      // argument list honest -- a CLI named in an alias reads as
      // "verbs unknowable" (whole spec tree) rather than "no verb
      // selected".
      if (aliased !== undefined) {
        spread.add(word)
        const others = new Set(Object.keys(aliases).filter((name) => name !== word))
        found.push([parse(aliased + ALIAS_REST, others), aliases])
      }
      for (const [body] of found) nodes.push(body)
      for (const item of found) frontier.push(item)
    }
  }
  return nodes
}

/**
 * Whether any of the line's commands runs on a guest runtime.
 *
 * A guest receives the exported environment as one snapshot, so every
 * managed name may be read whatever the line spells --
 * `python3 -c 'os.environ[...]'` never writes a `$NAME` the walk could
 * see. The workspace runtime is the executor itself, whose commands read
 * vars one at a time, so it does not count. Keyed on the walked set's
 * own command words (stored function bodies included) because the
 * static table binds every captured command in the workspace, not this
 * line's.
 */
export async function guestBound(
  nodes: TSNodeLike[],
  decision: RouteDecision<Runtime>,
  budget: YieldBudget,
): Promise<boolean> {
  const bindings = decision.bindings
  if (Object.keys(bindings).length === 0) return false
  const words = new Set<string>([WHOLE_LINE])
  for (const node of nodes) {
    await budget.run()
    for (const word of commandWords(node)) words.add(word)
  }
  for (const word of words) {
    const runtime = Object.hasOwn(bindings, word) ? bindings[word] : undefined
    if (runtime != null && !(runtime instanceof WorkspaceRuntime)) return true
  }
  return false
}

/**
 * The installed CLIs a line runs, and what they read: each one's installation, by
 * the name it runs under, and the env names they read.
 */
export interface CliReads {
  readonly installs: ReadonlyMap<string, CLIInstall>
  readonly names: ReadonlySet<string>
}

/**
 * The installed CLI a command's name runs; null when it runs another thing, such
 * as a function of the name.
 */
function cliRun(
  name: string,
  session: SessionState,
  registry: MountRegistry,
  asProgram: boolean,
): CLIInstall | null {
  const install = registry.tools.get(name)
  if (install === null) return null
  const consumer = lookup(name, session, registry, undefined, asProgram)
  return consumer === Consumer.CLI ? install : null
}

/**
 * Whether each name still runs the installation found for it.
 *
 * While the policy pass waits, the host can uninstall a CLI or a function can take
 * its name, and the pass then judges what the name runs instead.
 * Installing a CLI again makes a new installation, so one found again here was
 * there for the pass.
 */
export function stillRun(
  installs: ReadonlyMap<string, CLIInstall>,
  session: SessionState,
  registry: MountRegistry,
  asProgram: boolean,
): boolean {
  return [...installs].every(
    ([name, install]) => cliRun(name, session, registry, asProgram) === install,
  )
}

/**
 * What the line's installed CLIs are about to read from the env.
 *
 * An installed CLI reads a managed name through `Argument.env` with no
 * `$NAME` in the line's text, so the fill set has to be told. A head
 * word counts only when dispatch would actually run the CLI (`lookup`):
 * a function (unless the line's commands run `asProgram`), builtin or
 * namespace command shadowing the name wins routing, and a head the
 * session's profile hides never runs at all.
 * The invocation's literal words then prune the tree
 * (`invokedEnvNames`), so `ntn api get` contributes the api and get
 * chain rather than every sibling verb's options, minus the options
 * the invocation itself supplies (`suppliedEnvNames`): typed outranks
 * environment, so the parser never reads those. A tree a mount serves is
 * filled when its mount runs it (`MountRegistry.fillEnv`): which mount's tree
 * a head word reaches is known only then, after any `cd` before it on the
 * line.
 */
export async function cliReads(
  nodes: TSNodeLike[],
  session: SessionState,
  registry: MountRegistry,
  asProgram: boolean,
  budget: YieldBudget,
): Promise<CliReads> {
  const installs = new Map<string, CLIInstall>()
  const out = new Set<string>()
  for (const node of nodes) {
    await budget.run()
    for (const [head, args] of commandInvocations(node)) {
      if (head === null) continue
      const install = cliRun(head, session, registry, asProgram)
      if (install === null) continue
      installs.set(head, install)
      const literal = args.filter((arg): arg is string => arg !== null)
      const whole = literal.length === args.length
      const words = whole ? new Set(literal.filter((arg) => !arg.startsWith('-'))) : null
      const supplied = whole ? suppliedEnvNames(install.cli.spec, literal) : new Set<string>()
      for (const name of invokedEnvNames(install.cli.spec, words)) {
        if (!supplied.has(name)) out.add(name)
      }
    }
  }
  return { installs, names: out }
}

/**
 * The session's unfetched managed names, hidden ones excluded.
 *
 * A hidden name never fetches at all: the snapshot filters it and
 * expansion reads it as unset, so no fetch could ever be visible.
 */
function pendingOf(session: SessionState): Map<string, ManagedRef> {
  const out = new Map<string, ManagedRef>()
  for (const [name, v] of session.vars.records()) {
    if (v.managed === undefined || v.value !== null) continue
    if (varHidden(session.visibility, name)) continue
    out.set(name, v.managed)
  }
  return out
}

/**
 * Whether an assignment's subtree defeats the masking premise.
 *
 * A command or process substitution runs code before the prefix is
 * over, and an opaque read (`${!name}`) reads a name no walk can
 * spell, so neither may sit inside a masking statement.
 */
function replacementBlocked(part: TSNodeLike): boolean {
  if (opaqueReads(part)) return true
  const stack = [...part.namedChildren]
  for (;;) {
    const current = stack.pop()
    if (current === undefined) break
    if (SUBSTITUTIONS.has(current.type)) return true
    for (const child of current.namedChildren) stack.push(child)
  }
  return false
}

/**
 * The names a standalone assignment statement definitely replaces.
 *
 * Null when the statement is not a plain replacement: a `+=` reads the
 * standing value into the result, a subscript writes one element, a
 * substitution in the value runs code mid-prefix, and a declaration
 * operand that is not an assignment (a flag word, a bare name) leaves
 * the statement's effect to the builtin's own rules.
 */
function assignmentMasks(stmt: TSNodeLike): ReadonlySet<string> | null {
  const parts = stmt.type === 'variable_assignment' ? [stmt] : [...stmt.namedChildren]
  const names = new Set<string>()
  for (const part of parts) {
    if (part.type !== 'variable_assignment') return null
    if (part.children.some((child) => child.type === '+=')) return null
    const nameNode = part.childForFieldName?.('name') ?? null
    if (nameNode?.type !== 'variable_name') return null
    if (nameNode.text === '') return null
    if (replacementBlocked(part)) return null
    names.add(nameNode.text)
  }
  return names
}

// The declaring builtins whose plain assignments land like `X=v`:
// `declare`/`typeset`/`export`/`readonly` assign in any context.
// `local` is gated on the body flag because outside a function it
// refuses without writing, so the standing value stays readable.
const DECLARATION_MASK_HEADS: ReadonlySet<string> = new Set([
  'declare',
  'typeset',
  'export',
  'readonly',
])

/**
 * Whether a declaration statement's assignments land as writes.
 *
 * `inBody` says the statement sits in a function body, where `local`
 * writes; at top level it refuses without writing.
 */
function declarationReplaces(stmt: TSNodeLike, inBody: boolean): boolean {
  const head = stmt.children[0]?.text
  if (head === 'local') return inBody
  return head !== undefined && DECLARATION_MASK_HEADS.has(head)
}

/**
 * The names a plain `unset` statement definitely removes.
 *
 * Null when anything is unprovable: a flag other than `-v`/`--` (`-f`
 * touches functions, `-n` the nameref itself), an operand no static
 * read can spell, or a head that is not `unset` at all (the grammar
 * parses `unsetenv` into the same node type, and no builtin answers
 * it).
 */
function unsetMasks(stmt: TSNodeLike): ReadonlySet<string> | null {
  const head = stmt.children[0]
  if (head?.text !== 'unset') return null
  const names = new Set<string>()
  for (const child of stmt.namedChildren) {
    if (child.type === 'word') {
      if (child.text !== '-v' && child.text !== '--') return null
    } else if (child.type === 'variable_name') {
      if (child.text === '') return null
      names.add(child.text)
    } else {
      return null
    }
  }
  return names
}

/**
 * Names one unit definitely replaces before anything can read them, each
 * with the offset its replacing statement ends at.
 *
 * The unit's leading run of plain statements that only assign,
 * declare-with-value or unset masks its names for everything after:
 * the write lands before any command runs, invoked bodies and CLIs
 * only run from later statements, and even an opaque read there
 * observes the replacement. The prefix ends at the first statement
 * that is anything else, that runs in the background (`&` detaches it
 * to a subshell, so nothing persists), or that touches a readonly name
 * (the write fails and the standing value stays observable). A name
 * read while still unmasked (`TOKEN=$TOKEN`) stays fetched: within a
 * statement the read precedes the write. A replaced name stays replaced,
 * so its one offset tells every later statement of the unit whether the
 * replacement ran before it.
 *
 * The unit is the typed line for the top-level prefix, and a defined
 * body for that body's own reads (`ownMasks`); `inBody` says which,
 * because `local` writes only inside a function and refuses at top
 * level with the standing value still readable.
 */
export async function maskedNames(
  node: TSNodeLike,
  session: SessionState,
  budget: YieldBudget,
  inBody = false,
): Promise<ReadonlyMap<string, number>> {
  const masked = new Map<string, number>()
  const needed = new Set<string>()
  const children = node.children
  for (let idx = 0; idx < children.length; idx += 1) {
    const stmt = children[idx]
    if (stmt === undefined) break
    await budget.run()
    if (stmt.isNamed === false || stmt.type === 'comment') continue
    let masks: ReadonlySet<string> | null
    if (stmt.type === 'variable_assignment' || stmt.type === 'variable_assignments') {
      masks = assignmentMasks(stmt)
    } else if (stmt.type === 'declaration_command') {
      masks = declarationReplaces(stmt, inBody) ? assignmentMasks(stmt) : null
    } else if (stmt.type === 'unset_command') {
      masks = unsetMasks(stmt)
    } else {
      break
    }
    if (masks === null) break
    const following = children[idx + 1]
    if (following?.type === '&') break
    const readonlyHit = [...masks].some((name) => {
      const record = session.vars.get(name)
      return record?.attrs.has(VarAttr.Readonly) ?? false
    })
    if (readonlyHit) break
    for (const name of referencedNames(stmt)) {
      for (const target of [name, deref(session, name)]) {
        if (!masked.has(target)) needed.add(target)
      }
    }
    const end = stmt.endIndex ?? Infinity
    for (const name of masks) {
      if (!needed.has(name) && !masked.has(name)) masked.set(name, end)
    }
  }
  return masked
}

// A defined body joins the walk as one of these containers; an alias
// parses to a program, the shape the typed line has.
const BODY_CONTAINERS: ReadonlySet<string> = new Set(['compound_statement', 'subshell'])

/** The stored body a walked unit stands in, for as long as the walk stays in it. */
interface Body {
  /** Its node; null for a unit in no stored body. */
  readonly key: number | TSNodeLike | null
  /** The names its leading statements replace, with the offset each is replaced by (`maskedNames`). */
  readonly replaced: ReadonlyMap<string, number>
  /** The names arithmetic need not follow again for its later units, which come in order (`followArithmetic`), added to. */
  readonly followed: Set<string>
}

/** The names replaced before a walked unit can read them. */
class Masks {
  constructor(
    /** Those its own leading statements replace. */
    private readonly own: ReadonlyMap<string, number>,
    /** The stored body it stands in. */
    readonly body: Body,
    /** The offset it starts at in that body. */
    private readonly start: number,
  ) {}

  /** Whether the body replaced the name, for its later units too. */
  lasts(name: string): boolean {
    const replaced = this.body.replaced.get(name)
    return replaced !== undefined && replaced <= this.start
  }

  /** Whether the name was replaced before the unit reads it. */
  hides(name: string): boolean {
    return this.own.has(name) || this.lasts(name)
  }
}

/**
 * A walked unit's own leading masks, discounting its own reads.
 *
 * A defined body's prefix masks the body's later reads exactly as the
 * line's prefix masks the line's: the body runs its statements in
 * order, so `local TOKEN=x` shadows before anything after it can read,
 * whatever scope the invocation runs in. An alias expansion is a
 * program run mid-line, where `local` refuses without writing, so only
 * the context-free forms mask there. A stored body joins as its
 * statements, one node each (the granularity the per-statement policy
 * pass judges at), but the stored list keeps the original container
 * alive, so each statement recovers its body scope through its parent:
 * the prefix that runs before it discounts its reads exactly as a
 * same-line body's prefix would. A body's statements follow one another
 * in the walked set, so its prefix is read once: `last` is the body of
 * the unit before, which this one stands in too when it is the next
 * statement of it.
 */
async function ownMasks(
  node: TSNodeLike,
  session: SessionState,
  last: Body,
  budget: YieldBudget,
): Promise<Masks> {
  let own: ReadonlyMap<string, number> = new Map()
  if (BODY_CONTAINERS.has(node.type)) own = await maskedNames(node, session, budget, true)
  else if (node.type === 'program') own = await maskedNames(node, session, budget)
  const start = node.startIndex ?? 0
  const parent = node.parent ?? null
  if (parent === null || !BODY_CONTAINERS.has(parent.type)) {
    return new Masks(own, { key: null, replaced: new Map(), followed: new Set() }, start)
  }
  const key = parent.id ?? parent
  if (key === last.key) return new Masks(own, last, start)
  const replaced = await maskedNames(parent, session, budget, true)
  return new Masks(own, { key, replaced, followed: new Set() }, start)
}

/**
 * The names an arithmetic read of one name reads next: its nameref
 * target, and the names spelled in its session value and in what the
 * line's own assignments may leave in it (`assigned`). Any element of an
 * array or map value may be the one the recursion lands on
 * (`arr=(TOKEN); $((arr))` reads arr[0]), so every string in the
 * structure counts.
 */
function spelledNames(
  session: SessionState,
  name: string,
  assigned: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
  const out = new Set<string>([deref(session, name), ...(assigned.get(name) ?? [])])
  const value = session.vars.get(name)?.value ?? null
  let texts: Iterable<string> = []
  if (typeof value === 'string') texts = [value]
  else if (value instanceof ShellArray) texts = value.elements.values()
  else if (value !== null) texts = Object.values(value)
  for (const text of texts) for (const spelled of identifierNames(text)) out.add(spelled)
  out.delete(name)
  return out
}

/** The names the line's own assignments may lead each name to. */
async function assignedReads(
  nodes: TSNodeLike[],
  budget: YieldBudget,
): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
  const assigned = new Map<string, Set<string>>()
  for (const node of nodes) {
    await budget.run()
    for (const [name, literal, reads] of assignmentValues(node)) {
      const names = assigned.get(name) ?? new Set<string>()
      assigned.set(name, names)
      for (const read of reads) names.add(read)
      if (literal !== null) for (const spelled of identifierNames(literal)) names.add(spelled)
    }
  }
  return assigned
}

/**
 * Add the pending names one unit's arithmetic may read to `referenced`.
 *
 * Arithmetic resolution recurses: a name's value is evaluated as an
 * expression of its own, so `name=TOKEN; echo $((name))` reads TOKEN.
 * The chase follows every name the unit reads so (`reads`) through its
 * session value, its nameref target and the line's own assignments
 * (`assigned`), tokenizing values with `identifierNames`. Which value lands
 * is not modelled: every candidate counts, which only over-fetches. A
 * pending managed name has no value yet, so the chase stops there: what
 * its fetched value may spell is unknowable before the fetch. The executor
 * closes that hole by planning again once the values land, so a fetched
 * value naming another managed variable is reached on the next pass.
 *
 * A name is not followed again once nothing it leads to can be added: for
 * the rest of the line (`followed`) when every pending name it reached is
 * read, for the rest of the body when the others are ones the body replaced
 * (`Masks.lasts`). Where only the unit's own statements replaced one, the
 * next unit follows it again.
 */
async function followArithmetic(
  session: SessionState,
  reads: Iterable<string>,
  masks: Masks,
  pending: ReadonlyMap<string, ManagedRef>,
  assigned: ReadonlyMap<string, ReadonlySet<string>>,
  followed: Set<string>,
  referenced: Set<string>,
  budget: YieldBudget,
): Promise<void> {
  const seen = new Set<string>()
  const hidden = new Set<string>()
  let inBody = false
  const frontier = [...reads]
  for (let name = frontier.pop(); name !== undefined; name = frontier.pop()) {
    await budget.run()
    if (seen.has(name) || followed.has(name)) continue
    if (masks.body.followed.has(name)) {
      inBody = true
      continue
    }
    seen.add(name)
    if (pending.has(name) || pending.has(deref(session, name))) {
      ;(masks.hides(name) ? hidden : referenced).add(name)
    }
    for (const next of spelledNames(session, name, assigned)) frontier.push(next)
  }
  const left = [...hidden].filter((name) => !referenced.has(name))
  if (left.length === 0 && !inBody) for (const name of seen) followed.add(name)
  else if (left.every((name) => masks.lasts(name))) {
    for (const name of seen) masks.body.followed.add(name)
  }
}

/**
 * The pending names the line's walked set is about to read.
 *
 * An opaque read (`opaqueReads`) or a command head no static read can
 * spell (`$tool api ...` -- the program that runs is not decidable
 * before expansion, so neither is its read set) selects everything
 * pending; otherwise the set is the walk's references (nameref targets
 * resolved through the session), the printing forms' explicit targets,
 * the implicit reads (`implicitReads`: a tilde reads `$HOME`, a bare
 * `cd` does too), the names an arithmetic read reaches through stored
 * values (`followArithmetic`: `name=TOKEN; echo $((name))` reads TOKEN),
 * the routed CLIs' env names, the eager-marked entries, and, when some
 * command renders the whole environment,
 * everything pending except what every such render provably skips
 * (`env -u TOKEN`, an assignment prefix; the `excluded` third of
 * `envReads`). Each walked unit's reads are discounted by that unit's
 * own leading masks first (`ownMasks`: a body's `local` shadows its
 * own later reads), and the line's masked names come off last, the
 * opaque selections included: a masked name is replaced before
 * anything at all runs, so whatever the line turns out to read
 * observes the replacement, eagerness notwithstanding.
 */
async function wanted(
  session: SessionState,
  nodes: TSNodeLike[],
  pending: Map<string, ManagedRef>,
  lineCliEnvNames: ReadonlySet<string>,
  masked: ReadonlyMap<string, number>,
  budget: YieldBudget,
): Promise<Set<string>> {
  const unmaskedPending = (): Set<string> =>
    new Set([...pending.keys()].filter((name) => !masked.has(name)))
  const referenced = new Set<string>()
  const printed = new Set<string>()
  const implicit = new Set<string>()
  let renderedAny = false
  let renderedExcluded: ReadonlySet<string> | null = null
  const evaluated = new Map<number, ReadonlySet<string>>()
  for (const [position, node] of nodes.entries()) {
    await budget.run()
    if (opaqueReads(node) || commandInvocations(node).some(([head]) => head === null)) {
      return unmaskedPending()
    }
    const reads = arithReads(node)
    if (reads.size > 0) evaluated.set(position, reads)
  }
  const assigned = evaluated.size === 0 ? new Map() : await assignedReads(nodes, budget)
  const followed = new Set<string>()
  let masks = new Masks(new Map(), { key: null, replaced: new Map(), followed: new Set() }, 0)
  for (const [position, node] of nodes.entries()) {
    await budget.run()
    if (position > 0) masks = await ownMasks(node, session, masks.body, budget)
    const reads = envReads(node)
    if (reads.whole) {
      renderedAny = true
      const prior: ReadonlySet<string> | null = renderedExcluded
      // The parameter annotation breaks tsc's circular inference:
      // `renderedExcluded` is assigned from an arrow whose context is
      // itself.
      renderedExcluded =
        prior === null
          ? reads.excluded
          : new Set([...prior].filter((name: string) => reads.excluded.has(name)))
    }
    for (const name of reads.names) if (!masks.hides(name)) printed.add(name)
    for (const name of implicitReads(node)) if (!masks.hides(name)) implicit.add(name)
    for (const name of referencedNames(node)) if (!masks.hides(name)) referenced.add(name)
    const evaluates = evaluated.get(position)
    if (evaluates !== undefined) {
      await followArithmetic(
        session,
        evaluates,
        masks,
        pending,
        assigned,
        followed,
        referenced,
        budget,
      )
    }
  }
  const out = new Set<string>([...printed, ...implicit, ...lineCliEnvNames])
  for (const [name, ref] of pending) {
    if (ref.eager) out.add(name)
  }
  for (const name of referenced) {
    await budget.run()
    out.add(name)
    out.add(deref(session, name))
  }
  if (renderedAny) {
    const skipped = renderedExcluded ?? new Set<string>()
    for (const name of pending.keys()) {
      if (!skipped.has(name)) out.add(name)
    }
  }
  return new Set([...out].filter((name) => pending.has(name) && !masked.has(name)))
}

/**
 * The session as it stands, for one plan to read.
 *
 * A plan takes turns, and what runs at one may write to the session. Read
 * from a copy, a plan never mixes two states. Its shell is the caller's to
 * close.
 */
export function planningSession(session: SessionState): SessionState {
  return session.shallowCopy()
}

/** Whether the session still is as a plan's copy (`planningSession`) has it. */
export function isCurrent(held: SessionState, session: SessionState): boolean {
  const tables: [[string, unknown][], [string, unknown][]][] = [
    [Object.entries(held.functions), Object.entries(session.functions)],
    [[...held.functionSites], [...session.functionSites]],
    [Object.entries(held.aliases), Object.entries(session.aliases)],
    [Object.entries(held.shopts), Object.entries(session.shopts)],
  ]
  return (
    held.vars.shell.sameVars(session.vars.shell) &&
    tables.every(
      ([was, now]) =>
        was.length === now.length &&
        was.every(([name, value], i) => now[i]?.[0] === name && now[i][1] === value),
    )
  )
}

/** A budget that takes no turn, for a plan nothing may change under. */
export class AtOnce extends YieldBudget {
  override run(): undefined {
    return undefined
  }
}

/**
 * The managed names one line is about to read, without fetching.
 *
 * Pure planning, split from `fillEnv` so the executor can consult the
 * admission text-pass between deciding and fetching: a line already
 * denied on its literal words never reaches a source. Masks come off
 * each unit's own leading prefix: the line's, which `lineNodes` puts
 * first, masks everything after it (a stored body or alias runs at an
 * invocation point, after the masking prefix), and a defined body's
 * masks only that body's reads (`ownMasks`).
 */
export async function fillNames(
  session: SessionState,
  nodes: TSNodeLike[],
  whole: boolean,
  lineCliEnvNames: ReadonlySet<string>,
  budget: YieldBudget,
): Promise<ReadonlySet<string>> {
  const pending = pendingOf(session)
  if (pending.size === 0) return new Set()
  if (whole) return new Set(pending.keys())
  const first = nodes[0]
  const masked =
    first === undefined ? new Map<string, number>() : await maskedNames(first, session, budget)
  return wanted(session, nodes, pending, lineCliEnvNames, masked, budget)
}

/**
 * Fetch the named managed values into the session.
 *
 * The session is the truth, not the workspace's declaration: it may
 * carry entries the workspace never declared (per-session env, a
 * hydrated record), and a var that already holds a value never
 * refetches -- which also makes the re-entrant fill of a nested eval
 * idempotent. Fetches group by `(source, ref)`, one await per distinct
 * secret, and the fetched value lands directly in `session.vars` with
 * the pointer kept: this is the one host-tier writer, above the
 * agent's gated session view.
 *
 * A failed fetch, or a secret without the wanted field, throws
 * SecretsError naming the variable and the source -- never the ref,
 * never any value, and never the source's own words, which go to the
 * host log instead (an SDK error can spell paths or identifiers, and
 * stderr is the agent's to read). The executor folds it into the
 * line's result (exit 1), so a dead source fails exactly the commands
 * that need it.
 *
 * `sources` is the workspace's declared instances. A pointer naming
 * one fetches through its configured source; a pointer naming none
 * falls back to the source of that name, built from ambient defaults.
 *
 * `sessions` holds the session that `session` is, or is a copy of for one call:
 * it is given each value too where it still waits for it, so the next call
 * fetches none.
 */
export async function fillEnv(
  session: SessionState,
  names: ReadonlySet<string>,
  sources: Readonly<Record<string, ResolvedSource>>,
  sessions: SessionManager,
  signal?: AbortSignal,
): Promise<void> {
  if (names.size === 0) return
  const pending = pendingOf(session)
  interface Member {
    name: string
    key: string
    record: ShellVar
  }
  const groups = new Map<string, { source: string; ref: string; members: Member[] }>()
  for (const name of [...names].sort(compareCodePoints)) {
    const pointer = pending.get(name)
    const record = session.vars.get(name)
    if (pointer === undefined || record === undefined) continue
    const groupKey = JSON.stringify([pointer.source, pointer.ref])
    const member = { name, key: pointer.key, record }
    const group = groups.get(groupKey)
    if (group === undefined) {
      groups.set(groupKey, { source: pointer.source, ref: pointer.ref, members: [member] })
    } else {
      group.members.push(member)
    }
  }
  for (const { source, ref, members } of groups.values()) {
    const listed = members.map((m) => m.name).join(', ')
    // A declared instance is named by the deployment, so the summary
    // is told the source behind it: `{prod: {source: env}}` must
    // redact like `env`, not like an unknown name.
    const declared = Object.hasOwn(sources, source) ? sources[source] : undefined
    const provider = declared?.source ?? source
    let secret
    try {
      // Raced, not joined: a source that stalls must not hold the line,
      // and a value that arrives after the abort is not written, so the
      // line that was released cannot fill its session late.
      secret = await abortable(fetchSecret(source, ref, sources), signal)
    } catch (caught) {
      if (signal?.aborted === true) throw makeAbortError(signal)
      // Not logged, the rule the whole secrets plane keeps: a log is a
      // copy nobody redacted, and the source's own words ride the
      // `cause` chain.
      throw new SecretsError(`${listed}: cannot fetch from ${source}`, { cause: caught })
    }
    if (signal?.aborted === true) throw makeAbortError(signal)
    for (const { name, key, record } of members) {
      const value = Object.hasOwn(secret.fields, key) ? secret.fields[key] : undefined
      if (value === undefined) {
        throw new SecretsError(
          `${name}: wanted field '${key}', the ${source} secret has ` +
            fieldSummary(secret.fields, provider),
        )
      }
      session.vars.set(name, withValue(record, value))
      for (const { vars } of sessions.copies(session.sessionId)) {
        const kept = vars.get(name)
        const waits = kept?.value === null ? kept.managed : undefined
        if (kept && waits?.source === source && waits.ref === ref && waits.key === key)
          vars.set(name, withValue(kept, value))
      }
    }
  }
}
