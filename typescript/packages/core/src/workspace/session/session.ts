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

import { VersionHistory } from '../../cache/versions.ts'
import type { DevicePipe } from '../../core/dev/pipe.ts'
import { releaseInputs, type SharedInput } from '../../io/async_line_iterator.ts'
import type { NetworkSetting } from '../../io/network.ts'
import type { UnreadableInput } from '../../io/types.ts'
import { commandLimitsToJSON, parseCommandLimits } from '../../policy/builtin/output_cap.ts'
import type { AdmissionRules, Decision, HideReason, ProfileScripts } from '../../policy/types.ts'
import {
  DEFAULT_PROCESS_PERMISSIONS,
  layerProcesses,
  type ProcessPermissions,
} from '../../execution/process/config.ts'
import { ShellVars } from '../../rs/session.ts'
import { EnvVar, type EnvEntries } from '../../secrets/config.ts'
import { ShellArray } from '../../shell/array.ts'
import {
  type Channel,
  type JobOutput,
  type StreamOwner,
  Terminal,
} from '../../shell/console/index.ts'
import {
  DEFAULT_PATH,
  FD_STDERR,
  FD_STDOUT,
  IFS_DEFAULT,
  SHELL_ARGV0,
} from '../../shell/constants.ts'
import type { Descriptor, FileDescription, Inherited, Level } from '../../shell/descriptors.ts'
import type { JobTable, JobWaits } from '../../execution/job/index.ts'
import type { Held, Hold } from '../../execution/job/waits.ts'
import { lineRow, sourceRow } from '../../shell/helpers.ts'
import type { AliasExpansion, TSNodeLike } from '../../shell/types.ts'
import type { ManagedRef, ShellVar } from '../../shell/variable.ts'
import { attrsFromLetters, makeVar, storedAttrs, VarAttr } from '../../shell/variable.ts'
import type { Limit, MountMode } from '../../types.ts'
import { DEFAULT_VISIBILITY, type ShowEntry, type Visibility } from '../../types.ts'
import { SystemIdSource, secureDraw, type IdSource } from '../../utils/ids.ts'
import { compareCodePoints } from '../../utils/sort.ts'
import type { StatusWriter } from '../types.ts'
import { runCancellable } from '../../utils/abort.ts'
import type { Substitution } from '../node/types.ts'
import { STARTUP_VALUES } from './constants.ts'
import { functionSources, type FunctionSite } from './functions.ts'
import {
  commandsFromDict,
  commandsToDict,
  decisionFromDict,
  decisionToDict,
  scriptsFromDict,
  scriptsToDict,
  type DecisionJSON,
  type ScriptJSON,
  type TreeJSON,
} from './serialize.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.workspace.session.session')

// The file-creation mask a fresh shell starts with, as bash's.
const FRESH_UMASK = 0o022

/**
 * Read one entry of a session record, ignoring anything inherited from
 * `Object.prototype`. Shell names are script-controlled, so a plain
 * `record[name]` lookup would hand back `Object.prototype` (or one of
 * its methods) for a name like `__proto__` or `toString`; Python's dicts
 * have no such shadow, so this guard is the TypeScript side only.
 */
export function sessionEntry<T>(record: Record<string, T>, name: string): T | undefined {
  return Object.hasOwn(record, name) ? record[name] : undefined
}

/**
 * Write one entry of a session record as an own property. A plain
 * `record[name] = value` on the name `__proto__` runs the inherited
 * setter instead: it silently drops a string value and rewrites the
 * record's prototype for an array one.
 */
export function setSessionEntry<T>(record: Record<string, T>, name: string, value: T): void {
  Object.defineProperty(record, name, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  })
}

/**
 * A copy of `record` with a null prototype. Session records (env,
 * functions, arrays) hold script-controlled names, so they must not
 * inherit from `Object.prototype`: on a plain object, reading a name
 * like `toString` hands back an inherited function and assigning
 * `__proto__` runs the inherited setter instead of storing the value.
 * With no prototype, every name is an ordinary key. Python's dicts
 * need no equivalent.
 */
export function ownRecord<T>(record?: Record<string, T>): Record<string, T> {
  return Object.assign(Object.create(null) as Record<string, T>, record)
}

/**
 * A live view of the names `readonly` has marked: a lookup reads the one
 * record it names. Mirrors Python's `_ReadonlyNames`.
 */
export class ReadonlyNames {
  constructor(private readonly vars: ShellVars) {}

  has(name: string): boolean {
    return this.vars.get(name)?.attrs.has(VarAttr.Readonly) === true
  }

  *[Symbol.iterator](): Iterator<string> {
    for (const [name, v] of this.vars.records()) {
      if (v.attrs.has(VarAttr.Readonly)) yield name
    }
  }
}

/**
 * A live, read-only view of the records holding one kind of value, as
 * stored: hidden names and references are not resolved, and a lookup reads
 * the one record it names, so `session.arrays[key]` costs one record however
 * many the session holds. Mirrors Python's `_Records`.
 */
function records<T>(
  vars: ShellVars,
  pick: (value: ShellVar['value']) => T | undefined,
): Readonly<Record<string, T>> {
  const lookup = (name: string | symbol): T | undefined => {
    if (typeof name !== 'string') return undefined
    const v = vars.get(name)
    return v === undefined ? undefined : pick(v.value)
  }
  return new Proxy(ownRecord<T>(), {
    get: (_, name) => lookup(name),
    has: (_, name) => lookup(name) !== undefined,
    ownKeys: () =>
      vars
        .records()
        .filter(([, v]) => pick(v.value) !== undefined)
        .map(([name]) => name),
    getOwnPropertyDescriptor: (_, name) => {
      const value = lookup(name)
      return value === undefined
        ? undefined
        : { value, enumerable: true, configurable: true, writable: false }
    },
    set: () => false,
    defineProperty: () => false,
    deleteProperty: () => false,
  })
}

export interface SessionInit {
  sessionId: string
  cwd?: string
  logicalCwd?: string | undefined
  vars?: ShellVars | Readonly<Record<string, ShellVar>>
  createdAt?: number
  functions?: Record<string, string>
  readonlyFunctions?: Set<string>
  exportedFunctions?: Set<string>
  lastExitCode?: number
  positionalArgs?: string[]
  scriptName?: string | null
  shellOptions?: Record<string, boolean>
  /**
   * Per-mount mode caps for this session. `null` (the default) means
   * no restriction: every mount in the workspace is reachable at its own
   * mode. When provided, a mount absent from the map is invisible
   * (dispatch / handle_command / Files reject it with a capability error)
   * and a present mount is narrowed to the weaker of its own mode and
   * the session's mode. The workspace always implicitly grants its own
   * infrastructure mounts (implicit scratch root, observer, /dev).
   */
  mountModes?: ReadonlyMap<string, MountMode> | null
  /**
   * What exists for this session: the profile's hides, shows, hidden
   * variables and process scope, compiled once. The views
   * and the op boundary read it; fork carries it, toJSON serializes.
   * A field left out hides nothing, as `DEFAULT_VISIBILITY` says.
   */
  visibility?: Partial<Visibility>
  /**
   * The operator's reasons for grouped hides: never rendered to the
   * agent (a reason on ENOENT would confirm the path exists),
   * persisted so the host's read-back entry points survive a restart.
   */
  hideReasons?: readonly HideReason[]
  /**
   * The profile's command trees, normalised: the top-level tree, each
   * mount entry's, and inline permissions', each judged on its own. A
   * durable restriction like visibility, so it persists.
   */
  commands?: AdmissionRules | null
  /**
   * The profile's policy programs by method, run by ScriptPolicy at
   * that method. A durable restriction like commands, so it persists.
   */
  scripts?: ProfileScripts
  /**
   * The name of the profile the session runs under, null for no profile
   * (root), empty for a document passed without a name (a uid with no
   * name). Who the session runs as. Stamped by the profile like script, so
   * it persists.
   */
  profile?: string | null
  commandLimits?: Readonly<Record<string, Limit>>
  /**
   * Where the session's lines may connect besides the workspace's
   * network, from its profile. A durable restriction like commands.
   */
  network?: NetworkSetting | null
  processes?: ProcessPermissions
  processId?: number | null
  shellPid?: number | null
  /** When the running shell started, in epoch microseconds (`frame`). */
  shellStartedUs?: number
  processDepth?: number
  shellNesting?: number
  /**
   * The host's standing answers to asked lines (design 3.9): session
   * state like functions and cwd, persisted, read and written through
   * the manager by id so a fork shares them, never another session's.
   */
  decisions?: readonly Decision[]
  generation?: number
  lastBgJobId?: number | null
}

/**
 * Variable records for a plain name/value map. The one conversion from
 * the shape an embedder speaks (a process environment) to the shape the
 * session stores.
 *
 * Every seeded name is exported, because a process environment is by
 * definition the exported set: these are the names the embedder means a
 * child runtime to inherit, and `envSnapshot` hands on only what carries
 * the attribute. Seeding them plain would leave them visible to `$X` and
 * invisible to every runtime, which is not what an embedder passing an
 * env record is asking for.
 */
export function varsFromEnv(env: Record<string, string>): Record<string, ShellVar> {
  const out = ownRecord<ShellVar>()
  const exported: ReadonlySet<VarAttr> = new Set([VarAttr.Export])
  for (const [name, value] of Object.entries(env)) out[name] = makeVar(value, exported)
  return out
}

/**
 * Variable records for a stored session's two halves, the restore side
 * of `toJSON`. `env` carries every scalar and `attrs` the letter cluster
 * for the names that have one, so a name in `attrs` alone is bash's
 * declared-but-unset third state (`export Z`) and restores with no value.
 *
 * Not `varsFromEnv`: that one reads a bare record as a *process*
 * environment and exports all of it, which is right for an embedder
 * handing over an env record and wrong here, where the attributes were
 * recorded. Restoring through it promoted every plain `X=hello` to an
 * exported one on the first reload.
 */
export function varsFromDict(
  env: Record<string, string>,
  attrs: Record<string, string>,
): Record<string, ShellVar> {
  const out = ownRecord<ShellVar>()
  for (const [name, value] of Object.entries(env)) {
    out[name] = makeVar(value, attrsFromLetters(attrs[name] ?? ''))
  }
  for (const [name, letters] of Object.entries(attrs)) {
    if (!(name in out)) out[name] = makeVar(null, attrsFromLetters(letters))
  }
  return out
}

/**
 * Variable records for a workspace env block.
 *
 * The declaration side of the env plane: a bare string is the literal
 * short form (exported, like `varsFromEnv`), a mapping is coerced
 * through `EnvVar`, and a managed entry becomes bash's third
 * state -- exported, unset -- carrying the pointer as `ManagedRef`.
 * After this translation the session vars are the only truth the fill
 * step reads.
 */
export function varsFromEntries(entries: EnvEntries): Record<string, ShellVar> {
  const out = ownRecord<ShellVar>()
  for (const [name, rawEntry] of Object.entries(entries)) {
    const entry = EnvVar.parse(typeof rawEntry === 'string' ? { value: rawEntry } : rawEntry)
    const attrs = new Set<VarAttr>()
    if (entry.from !== undefined) {
      const managed: ManagedRef = {
        source: entry.from,
        ref: entry.ref,
        key: entry.key ?? name,
        eager: entry.fetch === 'eager',
      }
      attrs.add(VarAttr.Export)
      if (entry.readonly) attrs.add(VarAttr.Readonly)
      out[name] = { value: null, attrs, managed }
      continue
    }
    if (entry.export) attrs.add(VarAttr.Export)
    if (entry.readonly) attrs.add(VarAttr.Readonly)
    out[name] = makeVar(entry.value ?? null, attrs)
  }
  return out
}

/** The wire shape `varsToFields` writes and `varsFromFields` reads. */
export interface VarFields {
  env?: Record<string, string>
  var_attrs?: Record<string, string>
  managed?: Record<string, { from: string; ref: string; key: string; fetch?: string }>
}

/**
 * The stored shape of a bare variable table.
 *
 * The three keys a stored session writes (`toJSON`): `env` holds the
 * plain scalars, `var_attrs` the letter clusters, `managed` the
 * pointers -- and a managed name serializes as its pointer, never its
 * value, the same rule the session codec states. This exists for the
 * workspace env template, a variable table with no session around it,
 * so a snapshot or copy can carry the declaration.
 */
export function varsToFields(table: Record<string, ShellVar>): VarFields {
  const managed = ownRecord<ManagedRef>()
  const env = ownRecord<string>()
  const letters = ownRecord<string>()
  for (const [name, v] of Object.entries(table)) {
    if (v.managed !== undefined) managed[name] = v.managed
    if (v.attrs.size > 0) letters[name] = storedAttrs(v)
  }
  for (const [name, v] of Object.entries(table)) {
    if (typeof v.value === 'string' && !Object.hasOwn(managed, name)) env[name] = v.value
  }
  const fields: VarFields = { env, var_attrs: letters }
  if (Object.keys(managed).length > 0) {
    const refs = ownRecord<{ from: string; ref: string; key: string; fetch?: string }>()
    for (const [name, ref] of Object.entries(managed)) {
      const entry: { from: string; ref: string; key: string; fetch?: string } = {
        from: ref.source,
        ref: ref.ref,
        key: ref.key,
      }
      if (ref.eager) entry.fetch = 'eager'
      refs[name] = entry
    }
    fields.managed = refs
  }
  return fields
}

/**
 * The variable table a `varsToFields` payload restores.
 *
 * `varsFromDict` reads the two plain halves; each managed name then
 * restores declared-but-unfetched, its value forced back to null so a
 * payload that smuggles one in is discarded rather than trusted --
 * exactly how `fromJSON` restores a stored session's vars.
 */
export function varsFromFields(data: VarFields): Record<string, ShellVar> {
  return restoredVars(data.env ?? {}, data.var_attrs ?? {}, data.managed)
}

/**
 * The restore side of `toJSON`'s three env keys. A managed name
 * restores declared-but-unfetched: the value is forced back to null,
 * because a stored session must never carry the plaintext, so one a
 * tampered payload smuggles into `env` is discarded rather than
 * trusted.
 */
function restoredVars(
  env: Record<string, string>,
  attrs: Record<string, string> | undefined,
  managed:
    | Record<string, { from: string; ref: string; key: string; fetch?: string }>
    | null
    | undefined,
  arrays: Record<string, Record<string, string>> = {},
  assocs: Record<string, Record<string, string>> = {},
  unassigned: readonly string[] = [],
): Record<string, ShellVar> {
  const out = attrs === undefined ? varsFromEnv(env) : varsFromDict(env, attrs)
  for (const [name, elements] of Object.entries(arrays)) {
    const indexed = Object.entries(elements).map(
      ([index, value]) => [BigInt(index), value] as const,
    )
    setSessionEntry(
      out,
      name,
      makeVar(new ShellArray(indexed), attrsFromLetters(attrs?.[name] ?? '')),
    )
  }
  for (const [name, entries] of Object.entries(assocs)) {
    setSessionEntry(out, name, makeVar(ownRecord(entries), attrsFromLetters(attrs?.[name] ?? '')))
  }
  for (const name of unassigned) {
    if (sessionEntry(out, name) === undefined) setSessionEntry(out, name, makeVar(null, new Set()))
  }
  for (const [name, m] of Object.entries(managed ?? {})) {
    const base = sessionEntry(out, name) ?? makeVar(null, new Set([VarAttr.Export]))
    setSessionEntry(out, name, {
      value: null,
      attrs: base.attrs,
      managed: { source: m.from, ref: m.ref, key: m.key, eager: m.fetch === 'eager' },
    })
  }
  return out
}

/**
 * Close the streams readers opened on a pipe that ends: a later read finds
 * the end of input either way, and nothing is left open. Mirrors Python's
 * close_readers.
 */
export async function closeReaders(endpoint: DevicePipe): Promise<void> {
  const readers = [...endpoint.readers]
  endpoint.readers.clear()
  for (const reader of readers) await reader.deref()?.close()
}

/** End a process substitution's side of its pipe: the reader of a `<( )`, the input of a `>( )`. */
function endPipe(child: Substitution): void {
  if (child.endpoint.readable) child.endpoint.pipe.closeReader()
  else child.endpoint.pipe.end()
}

/**
 * Give a kept process substitution's path back once it has run out. Mirrors
 * Python's _settle.
 */
async function settle(child: Substitution): Promise<void> {
  try {
    await runCancellable(child.task, child.signal)
  } catch (error) {
    logger.debug?.(`a kept process substitution was stopped ${String(error)}`)
    child.abort.abort()
  }
  await closeReaders(child.endpoint)
  child.release()
}

/**
 * End a kept process substitution's pipe without waiting for its command,
 * which may be reading an input that stays open. Mirrors Python's _let_go.
 */
function letGo(child: Substitution): void {
  endPipe(child)
  void settle(child)
}

/**
 * A holder's end lets go of the substitutions it held
 * (`SessionState.holdSubstitutions`): the last holder of one its shell let go
 * of ends its pipe, and goes on without waiting for its command, as bash's
 * job does not wait for a `<( )` it inherited. Mirrors Python's let_go_held.
 */
export function letGoHeld(held: Substitution[]): void {
  for (const child of held) {
    child.holds -= 1
    if (child.holds === 0 && child.letGo) letGo(child)
  }
}

/** A shell's draw from an id source, which holds no session: its secure draw (`secureDraw`). */
function drawFrom(ids: IdSource): () => number {
  return secureDraw(ids)
}

/** Where the shell found a command on PATH, as `hash` remembers it. Mirrors Python's `HashedCommand`. */
export interface HashedCommand {
  /** The file, as the search spelled it. */
  readonly path: string
  /** How often the shell has looked the name up here. */
  readonly hits: number
  /** The search passed an entry for the working directory before it, which is looked at again first. */
  readonly pastDot: boolean
}

export class SessionState {
  versions = new VersionHistory()
  sessionId: string
  cwd: string
  // The spelling `cd` arrived at: `..` simplified textually, symlinks
  // left alone. bash reports it as $PWD and `pwd -L`, and applies the
  // next `cd`'s `..` to it. Undefined whenever it would equal `cwd`,
  // which is every session that has not walked through a symlink. `cwd`
  // stays physical because it is what every operand resolves against.
  logicalCwd: string | undefined
  // One record per variable: value plus attributes, held by the session's
  // mirage-rs shell. This is the whole variable store -- `env`, `arrays`
  // and `readonlyVars` are read-only projections of it, so a name cannot be
  // a scalar in one container and an array in another, and an attribute
  // cannot drift from the value it describes.
  private records!: ShellVars
  createdAt: number
  functions: Record<string, string>
  // The functions `readonly -f` has frozen. A set beside `functions`
  // rather than a flag on the body, because the readonly fact is the
  // session's, not the definition's. Kept apart from the readonly
  // *variable* set: `readonly -f f` and `readonly f` are two different
  // frozen things in bash, and each refuses in its own voice.
  readonlyFunctions: Set<string>
  // The functions `export -f` marked, which a nested shell inherits.
  exportedFunctions: Set<string>
  lastExitCode: number
  // `${PIPESTATUS[@]}`: the exit status of every segment of the last
  // pipeline, where a simple command is a one-segment pipeline. Written
  // only through `recordStatus` (`executor/statement.ts`), the one function
  // `$?` goes through as well, so the two can never disagree.
  // Empty in a fresh shell, as bash's is: the first `${PIPESTATUS[*]}`
  // expands to nothing until a statement records one.
  pipeStatus: readonly number[] = []
  // `${FUNCNAME[@]}`: the function frames on the call stack, innermost
  // first, a sourced file as `source` (`CallStack.functionNames`). Written
  // where a frame is pushed and popped, and answered by the arrays view
  // before the store, so an assignment to it is ignored. Null once
  // `unset FUNCNAME` has made it an ordinary name, as bash's unset does for
  // the rest of the shell.
  functionNames: readonly string[] | null = []
  // `${BASH_LINENO[@]}`: the line each frame on the call stack was called
  // from, innermost first (`CallStack.callLines`), written beside
  // `functionNames`; `unset` cannot end it.
  callLines: readonly number[] = []
  sourceFiles: readonly string[] = []
  // A pipeline's per-segment statuses, parked by `handlePipe` for the
  // statement boundary that closes it to claim. Null between them.
  pipeStatusPending: readonly number[] | null = null
  // Which line stamped the three fields above, so an aborted line only
  // puts back what it overwrote. Two `execute()` calls can share one
  // session, and an abort restoring its snapshot over a concurrent
  // line's finished status would resurrect a value that line already
  // superseded. Runtime identity, never serialized: a restored snapshot
  // has no line running on it.
  statusWriter: StatusWriter | null = null
  // Where `$RANDOM` draws its first seed: the workspace's id source, shared
  // by every fork and never serialized.
  private idSource: IdSource = new SystemIdSource()
  positionalArgs: string[]
  // What `$0` expands to. Null is the shell itself; a nested `bash`/`sh`
  // sets it to the script file it is running, or to the name given after
  // `-c`, and restores it afterwards.
  scriptName: string | null
  exitTrap: string | null = null
  exitTrapInherited = false
  // The shell reads its commands from a file or its input (`bash script`,
  // `bash < file`), not a `-c` string: an `exit` among the reader's own
  // statements runs the EXIT action where it stands, its redirections still
  // in place, as bash's reader does. Mirrors Python's `reads_input`.
  readsInput = false
  // The shell has ended, by `exit` or `set -e`, its EXIT action run: a
  // reader takes no further command from its input. Mirrors Python's
  // `shell_exited`.
  shellExited = false
  // The `trap ... ERR` and `trap ... RETURN` actions, '' for an ignored
  // one, and whether the running scope hides each: a child shell lists but
  // runs neither unless `set -E` / `set -T`, and a scope that sets one sees
  // it. Live shell state, like the EXIT action.
  errTrap: string | null = null
  returnTrap: string | null = null
  errTrapHidden = false
  returnTrapHidden = false
  // Whether each action is running in this shell: bash runs neither again
  // until it finishes, whatever the action registers meanwhile. A child
  // shell starts with neither running.
  errTrapRunning = false
  returnTrapRunning = false
  // The `trap ... TERM` actions by signal number, '' for an ignored signal.
  // A child shell keeps its parent's with `signalTrapsInherited` set: it
  // lists them, as bash's `trap -p` does there, and runs none, while one it
  // ignores stays ignored. A new shell keeps only the ignored ones.
  signalTraps = new Map<number, string>()
  signalTrapsInherited = false
  // The signals ignored as this shell started, which it can neither trap nor
  // reset: its parent's ignored ones, and a background job's INT and QUIT.
  entryIgnored: ReadonlySet<number> = new Set()
  // The signals this shell lists as ignored because its process is a
  // background job's, which ignores them (bash's INT, job control off): it
  // may still trap or reset them, and a shell it forks into a process of its
  // own lists none of them.
  jobIgnored: ReadonlySet<number> = new Set()
  // The trapped signals that arrived while a command ran, whose actions run
  // once it ends; a child shell starts with none.
  pendingSignals = new Set<number>()
  signalTrapRunning = false
  // The signal the shell ends of once its EXIT action runs, and `$?` then.
  fatalSignal: number | null = null
  statusBeforeSignal = 0
  // Resolved when a trapped signal arrives while `wait` waits.
  signalArrived: (() => void) | null = null
  trapStatus: number | null = null
  tty = new Terminal()
  jobOutput: JobOutput | null = null
  jobWaits: JobWaits | null = null
  // The captures this shell holds open as a child of the shell that started
  // it, which its redirects and its `exec` let go of; a fork starts with none.
  // `heldAs` is how they name its streams when it shares them with the shell it
  // took the place of, null for a file.
  holds: Hold[] = []
  heldAs: ReadonlyMap<StreamOwner, ReadonlyMap<Channel, Held | null>> = new Map()
  // The redirects this shell is running a command under, the outermost first.
  levels: Level[] = []
  // A per-call line's jobs, which a callback in it reaches; null otherwise.
  jobTable: JobTable | null = null
  shellOptions: Record<string, boolean>
  // Transient `set -e` marker: true when the failure just returned
  // came from a short-circuited &&/|| branch or a `!`-negated command,
  // which bash exempts from errexit. Reset on every node execution.
  errexitImmune: boolean
  // Whether the running command is in a context where bash ignores `set -e`:
  // an `if`/`while`/`until` test, the left of `&&`/`||`, or after `!`.
  // Everything run there, a function or a subshell included, ignores it
  // (`ignoringErrexit`); a child shell keeps the context.
  errexitIgnored = false
  // Whether `set -e` is ending the shell: its statements unwind without
  // running ERR or RETURN again, as bash's exit leaves at once.
  errexitExiting = false
  // Hidden `getopts` state: the char offset within the word being
  // scanned (0 = positioned at the word's leading dash), plus the OPTIND
  // that offset belongs to. A caller resetting OPTIND makes the seen
  // value stale, restarting the scan at the word's first letter, as bash
  // 5.2 does: after `getopts ab o` reads `a` from `-ab`, `OPTIND=1` makes
  // the next one read `a` again, not `b`.
  getoptsPos = 0
  getoptsOptind: number | null = null
  // `shopt` options, kept apart from `set -o` ones (bash keeps two
  // vocabularies). Only names set away from their default are stored.
  shopts: Record<string, boolean> = {}
  // `alias NAME=VALUE` definitions. Per read (the parse and the row a
  // command began on, joined) that changed aliases, their values as it
  // began (null: not defined), so the commands of that read keep them; per
  // read that ran `shopt` on `expand_aliases`, the option as it began
  // (both released when the typed line ends); and ownership of alias text,
  // so a self-referential value stops.
  aliases: Record<string, string> = {}
  // bash's hash table: the file each command name ran from on PATH,
  // which the shell runs again without searching until PATH is
  // assigned or `hash -r` forgets it. A subshell inherits it; a nested
  // shell starts empty. Not persisted: a restored session searches
  // afresh, as a new shell does.
  commandHash = new Map<string, HashedCommand>()
  aliasMarks = new Map<string, Map<string, string | null>>()
  expandAliasesMarks = new Map<string, boolean>()
  aliasExpansion: AliasExpansion | null = null
  // The aliases a running function's body expands, as its definition saw
  // them (`FunctionSite.aliases`); null reads the live table.
  aliasView: Readonly<Record<string, string>> | null = null
  parseSeq = 0
  parseCurrent = 0
  // The row the running parse starts on in the text that spelled it: 0
  // for a line, a function's definition row for its body, which is parsed
  // again from its own source but reads aliases where it was written.
  parseRow = 0
  // The same row as `$LINENO` counts it, every line as typed: a row the parse
  // joined to the next (a backslash before the newline) counts.
  lineRow = 0
  // What the running parse's diagnostics name as their source: null for the
  // shell's own input, `environment` for a function defined there, the file
  // for one sourced; and the command running in it, whose line is `$LINENO`
  // (`lineNumber`).
  parseName: string | null = null
  // What a syntax error in the running parse leads with: `eval`'s
  // `bash: eval: `, a sourced file's `name: `; null for the shell's own
  // input, `bash: -c: ` (`syntaxHead`).
  parseHead: string | null = null
  lineNode: TSNodeLike | null = null
  // The row the next nested parse starts on, which a sourced file (0) and
  // the rest of an input read again (its own parse's) set; null numbers it
  // on from the running command's line, as `eval` and `$( )` do, or from 0
  // for a shell's own input.
  parseFrom: number | null = null
  // Whether the next nested parse is a `$( )` or `<( )` body, which bash
  // reads again as it prints it; and that running parse's line per node,
  // and the line each ends on, by id (`rereadLines`), null when its rows
  // count as typed.
  reread = false
  lineRows: ReadonlyMap<number, readonly [number, number]> | null = null
  // Where each function was defined (`FunctionSite`), so its body expands
  // the aliases of that place and its approvals stand under it; a function
  // loaded from a stored session has none and runs as a parse of its own.
  functionSites = new Map<string, FunctionSite>()
  // The owner of this session's terminal streams, which an `exec` copy of
  // one names (`exec 3>&1`), and whether a line of the session is running,
  // whose outermost program routes what was written to them. Each fork gets
  // its own: a child shell writing to its parent's terminal is writing to a
  // stream it did not open. Mirrors Python's terminal and _line_open.
  readonly terminal: StreamOwner = Symbol('terminal')
  lineOpen = false
  // File-creation mask. bash's default for a fresh shell.
  umask = FRESH_UMASK
  // `exec` redirect-only state: where the shell's own stdout, stderr and
  // stdin point after a bare `exec > file`. Null is the terminal; `""`
  // is a closed descriptor whose writes drop. `execStdin` is the one
  // descriptor an `exec <` opened: every statement after it reads on
  // from where the one before stopped, across lines and into a child
  // shell, which shares it as bash's fork shares fd 0.
  // `execStdinUnreadable` is what fd 0 gives once an `exec` left it
  // unusable for reading: closed (`exec <&-`) or open for writing only
  // (`exec 0<&1`). `execStdoutInput`
  // and `execStderrInput` are the read end a stream holds after `exec
  // 1<f` or `exec 1<&0`, which a dup shares the offset of.
  descriptors = new Map<number, Descriptor>()
  execStdout: string | null = null
  execStdoutInput: SharedInput | null = null
  execStderr: string | null = null
  execStderrInput: SharedInput | null = null
  // Where the `exec` of the shell that forked this one had moved the stdout
  // and stderr it was handed: that shell sends on what comes up to it there,
  // so this one passes it up like any stream it was given (`moved`).
  readonly lent = new Map<number, Descriptor>()
  // The streams the shells around this one had set aside for the redirects it
  // was forked under, which it holds open while it stays a shell, as bash's
  // forked shell has a copy of each descriptor its parent saved
  // (`{ { sleep 1; } & } >/dev/null | cat` takes a second).
  kept: readonly Inherited[] = []
  execStdin: SharedInput | null = null
  execStdinUnreadable: UnreadableInput | null = null
  // What fd 0 holds when it is not its own read end: CLOSED after `exec
  // <&-`, a writing stream's identity after `exec 0<&1`, so a later dup
  // from fd 0 copies that (`exec 2<&0` then writes to stdout) or is
  // refused (`0: Bad file descriptor`); null for the read end itself.
  execStdinIdentity: string | null = null
  // The readers another shell, a redirect or the line's caller closes.
  borrowed: SharedInput[] = []
  // The process substitutions a descriptor of this shell kept past their
  // command (`exec 3< <(cmd)`), which it ends once none names them, or as it
  // ends; a fork starts with none. Mirrors Python's substitutions.
  substitutions: Substitution[] = []
  // The substitutions the shell that started this one kept which a
  // descriptor this one copied still names, held open until it closes them or
  // ends (`holdSubstitutions`); a fork starts with none. Mirrors Python's
  // held_substitutions.
  heldSubstitutions: Substitution[] = []
  // Set as the shell ends and its descriptors close, so a child it started
  // writes on the stream it was given whatever the shell's own last pointed
  // at. Mirrors Python's closed.
  closed = false
  // The records running prefix assignments set aside, held until put back.
  prefixSaves: ReadonlyMap<string, ShellVar | null>[] = []
  // Runtime memo of `positionalBytes`.
  positionalHeld: readonly [readonly string[], number] | null = null
  // Runtime memo of `envSnapshot`.
  envHeld: readonly [number, Readonly<Record<string, string>>] | null = null
  mountModes: ReadonlyMap<string, MountMode> | null
  private vis: Visibility | undefined
  hideReasons: readonly HideReason[]
  commands: AdmissionRules | null
  scripts: ProfileScripts
  profile: string | null
  commandLimits: Readonly<Record<string, Limit>>
  network: NetworkSetting | null
  terminalOutput = true
  processes: ProcessPermissions
  processId: number | null
  shellPid: number | null
  // When the running shell started, in epoch microseconds (`frame`).
  shellStartedUs: number
  processDepth: number
  // How deep the shell this session runs is nested: the levels the shells
  // that started it had re-entered, which its call stack counts on from
  // (`CallStack.nesting`).
  shellNesting: number
  decisions: readonly Decision[]
  generation: number
  lastBgJobId: number | null

  constructor(init: SessionInit) {
    this.sessionId = init.sessionId
    this.errexitImmune = false
    this.cwd = init.cwd ?? '/'
    this.logicalCwd = init.logicalCwd
    this.vars = init.vars ?? {}
    this.createdAt = init.createdAt ?? Date.now() / 1000
    this.functions = functionSources(init.functions)
    this.readonlyFunctions = new Set(init.readonlyFunctions ?? [])
    this.exportedFunctions = new Set(init.exportedFunctions ?? [])
    this.lastExitCode = init.lastExitCode ?? 0
    this.positionalArgs = init.positionalArgs ?? []
    this.scriptName = init.scriptName ?? null
    this.shellOptions = init.shellOptions ?? {}
    this.mountModes = init.mountModes ?? null
    this.visibility = { ...DEFAULT_VISIBILITY, ...init.visibility }
    this.hideReasons = init.hideReasons ?? []
    this.commands = init.commands ?? null
    this.scripts = init.scripts ?? {}
    this.processId = init.processId ?? null
    this.shellPid = init.shellPid ?? null
    this.shellStartedUs = init.shellStartedUs ?? 0
    this.processDepth = init.processDepth ?? 0
    this.shellNesting = init.shellNesting ?? 0
    this.profile = init.profile ?? null
    this.commandLimits = { ...init.commandLimits }
    this.network = init.network ?? null
    this.processes = layerProcesses([init.processes])
    this.decisions = init.decisions ?? []
    this.generation = init.generation ?? 0
    this.lastBgJobId = init.lastBgJobId ?? null
    // A shell handed over whole, a fork's, is taken as it stands.
    if (init.vars instanceof ShellVars) return
    // bash exports $PWD from startup, so a session that has never run
    // `cd` still has one. Seeding here rather than at lookup time is what
    // makes it an ordinary variable: assignable, unsettable, and listed
    // by `env`. "Exports" is literal -- it carries the attribute, and `env`
    // lists only the exported set.
    if (!this.vars.has('PWD')) this.vars.set('PWD', makeVar(this.cwd, new Set([VarAttr.Export])))
    // A session starts with the PATH a machine's login hands root, and does
    // not export it: `env` does not list it and a child process, such as a
    // host interpreter or a program on a machine, keeps its own.
    if (!this.vars.has('PATH')) this.vars.set('PATH', makeVar(DEFAULT_PATH, new Set()))
    // bash sets IFS at startup and never exports it, so a fresh shell reads
    // `${#IFS}` as 3 and `OLDIFS=$IFS ... IFS=$OLDIFS` puts the default
    // back rather than an empty IFS that splits nothing.
    if (!this.vars.has('IFS')) this.vars.set('IFS', makeVar(IFS_DEFAULT, new Set()))
    // bash starts OPTIND (an integer) and OPTERR at 1 and never exports them,
    // so `shift $((OPTIND-1))` works before any `getopts`.
    for (const [name, start] of Object.entries(STARTUP_VALUES)) {
      if (!this.vars.has(name)) this.vars.set(name, start)
    }
  }

  /** The session's variables; a table assigned here starts a shell holding it. */
  get vars(): ShellVars {
    return this.records
  }

  set vars(value: ShellVars | Readonly<Record<string, ShellVar>>) {
    this.records = value instanceof ShellVars ? value : ShellVars.of(value)
    // The shell draws a first `$RANDOM` seed from the session's ids, so a new
    // shell binds as it lands, as a new source does.
    this.records.shell.useIds(drawFrom(this.idSource))
    this.hideVars()
  }

  get ids(): IdSource {
    return this.idSource
  }

  set ids(ids: IdSource) {
    this.idSource = ids
    this.records.shell.useIds(drawFrom(ids))
  }

  /** What exists for this session; the shell takes its hidden names as it lands. */
  get visibility(): Visibility {
    return this.vis ?? DEFAULT_VISIBILITY
  }

  set visibility(visibility: Visibility) {
    this.vis = visibility
    this.hideVars()
  }

  /**
   * Hand the shell the names the session's visibility hides. The shell holds
   * them itself, so a new visibility, or a new shell, takes them as it lands,
   * wherever it is set. Mirrors Python's hide_vars.
   */
  hideVars(): void {
    if (this.vis === undefined) return
    this.records.shell.hide(...this.hiddenVars())
  }

  /** The names and the patterns the session's visibility hides. Mirrors Python's hidden_vars. */
  hiddenVars(): [string[], string[]] {
    const hidden = this.vis?.vars ?? null
    return [
      hidden === null ? [] : [...(hidden.names ?? [])],
      hidden === null ? [] : [...(hidden.patterns ?? [])],
    ]
  }

  /**
   * Return a copy of this session with `overrides` applied. Mutable
   * containers (env, functions, readonlyVars, arrays, positionalArgs)
   * are shallow-copied so mutations on the fork do not leak back into
   * the source. Every field — including capability fields like
   * `mountModes` — is propagated, so callers cannot accidentally
   * forget one when adding new fields.
   *
   * A caller that moves the fork with `cwd` supplies a physical path
   * with no typed spelling behind it, so the source's logical name is
   * dropped rather than left describing where the fork is not — the same
   * reasoning as `shell_dirs.setCwd`. Deciding it here rather than at
   * each call site is what keeps `execute({cwd})` from reporting the
   * persistent session's old directory from `pwd`. `??` cannot express
   * this, since the value being chosen is `undefined`.
   *
   * A fork is the same shell going on, so a startup variable the source
   * unset stays unset (`unset IFS; ( ... )`) and the shell's records carry
   * over whole; a fork given new variables starts them.
   */
  fork(overrides: Partial<SessionInit> = {}): SessionState {
    return this.forkWith(overrides, null)
  }

  /**
   * The session as it stands, for a reader that waits: a shallow copy with its
   * own variables, functions, definition sites, aliases and options, which
   * change in place. Every other container is this session's own, so the copy
   * is only to be read. A fork gives a child shell its own of each, twice the
   * work. The copy's shell is the caller's to close.
   */
  shallowCopy(): SessionState {
    const copy = Object.create(SessionState.prototype) as SessionState
    Object.assign(copy, this)
    copy.records = this.records.fork()
    copy.functions = { ...this.functions }
    copy.functionSites = new Map(this.functionSites)
    copy.aliases = { ...this.aliases }
    copy.shopts = { ...this.shopts }
    return copy
  }

  private forkWith(overrides: Partial<SessionInit>, given: ShellVars | null): SessionState {
    const movedTo = 'logicalCwd' in overrides ? undefined : overrides.cwd
    const records = given ?? (overrides.vars === undefined ? this.vars.fork() : null)
    // $PWD names where the session is, so it follows the move even when
    // the caller also supplied variables to layer on.
    if (movedTo !== undefined) {
      const pwd = makeVar(movedTo, new Set([VarAttr.Export]))
      const moved = records ?? overrides.vars
      if (moved instanceof ShellVars) moved.set('PWD', pwd)
      else if (moved !== undefined) setSessionEntry(moved as Record<string, ShellVar>, 'PWD', pwd)
    }
    const forked = new SessionState({
      sessionId: overrides.sessionId ?? this.sessionId,
      cwd: overrides.cwd ?? this.cwd,
      logicalCwd: movedTo !== undefined ? undefined : (overrides.logicalCwd ?? this.logicalCwd),
      vars: records ?? overrides.vars ?? {},
      createdAt: overrides.createdAt ?? this.createdAt,
      functions: overrides.functions ?? { ...this.functions },
      readonlyFunctions: overrides.readonlyFunctions ?? new Set(this.readonlyFunctions),
      exportedFunctions: overrides.exportedFunctions ?? new Set(this.exportedFunctions),
      lastExitCode: overrides.lastExitCode ?? this.lastExitCode,
      positionalArgs: overrides.positionalArgs ?? [...this.positionalArgs],
      scriptName: overrides.scriptName ?? this.scriptName,
      shellOptions: overrides.shellOptions ?? { ...this.shellOptions },
      mountModes: overrides.mountModes ?? this.mountModes,
      visibility: overrides.visibility ?? this.visibility,
      hideReasons: overrides.hideReasons ?? this.hideReasons,
      commands: overrides.commands ?? this.commands,
      scripts: overrides.scripts ?? this.scripts,
      profile: overrides.profile ?? this.profile,
      commandLimits: overrides.commandLimits ?? this.commandLimits,
      network: overrides.network ?? this.network,
      processes: overrides.processes ?? this.processes,
      processId: overrides.processId ?? this.processId,
      shellPid: overrides.shellPid ?? this.shellPid,
      shellStartedUs: overrides.shellStartedUs ?? this.shellStartedUs,
      processDepth: overrides.processDepth ?? this.processDepth,
      shellNesting: overrides.shellNesting ?? this.shellNesting,
      decisions: overrides.decisions ?? this.decisions,
      generation: overrides.generation ?? this.generation,
      lastBgJobId: overrides.lastBgJobId ?? this.lastBgJobId,
    })
    forked.versions = this.versions
    forked.ids = this.ids
    forked.terminalOutput = this.terminalOutput
    forked.pipeStatus = [...this.pipeStatus]
    forked.functionNames = this.functionNames
    forked.callLines = this.callLines
    forked.sourceFiles = this.sourceFiles
    forked.exitTrap = this.exitTrap
    forked.exitTrapInherited = this.exitTrapInherited
    forked.readsInput = this.readsInput
    forked.errTrap = this.errTrap
    forked.returnTrap = this.returnTrap
    forked.errTrapHidden = this.errTrapHidden
    forked.returnTrapHidden = this.returnTrapHidden
    forked.signalTraps = new Map(this.signalTraps)
    forked.signalTrapsInherited = this.signalTrapsInherited
    forked.entryIgnored = this.entryIgnored
    forked.jobIgnored = this.jobIgnored
    forked.tty = this.tty
    forked.jobOutput = this.jobOutput
    forked.jobWaits = this.jobWaits
    forked.jobTable = this.jobTable
    forked.getoptsPos = this.getoptsPos
    forked.errexitIgnored = this.errexitIgnored
    forked.getoptsOptind = this.getoptsOptind
    forked.shopts = { ...this.shopts }
    forked.aliases = { ...this.aliases }
    forked.commandHash = new Map(this.commandHash)
    forked.parseSeq = this.parseSeq
    forked.aliasMarks = new Map([...this.aliasMarks].map(([read, began]) => [read, new Map(began)]))
    forked.expandAliasesMarks = new Map(this.expandAliasesMarks)
    forked.aliasView = this.aliasView
    forked.functionSites = new Map(this.functionSites)
    forked.umask = this.umask
    forked.descriptors = new Map(this.descriptors)
    forked.execStdout = this.execStdout
    forked.execStdoutInput = this.execStdoutInput
    forked.execStderr = this.execStderr
    forked.execStderrInput = this.execStderrInput
    forked.execStdin = this.execStdin
    forked.execStdinUnreadable = this.execStdinUnreadable
    forked.execStdinIdentity = this.execStdinIdentity
    forked.borrowed = [...this.borrowed, ...this.openInputs()]
    return forked
  }

  /**
   * A child shell of this session: a fork that reads on from here. `fork`
   * copies what a session keeps; a child shell (a command substitution, a
   * subshell) also inherits the reader's position, the aliases being
   * expanded and the local scopes, and reseeds `$RANDOM` on its first draw
   * instead of replaying this session's seed. It lists this session's signal
   * actions and runs none of them (`timeout` signalling the program it runs).
   * `records` are the child's
   * variables when a running expansion made them (a substitution's child
   * shell); null copies this session's. Mirrors Python.
   */
  subshell(records: ShellVars | null = null): SessionState {
    const child = this.forkWith({}, records ?? this.vars.subshell())
    child.parseCurrent = this.parseCurrent
    child.parseRow = this.parseRow
    child.lineRow = this.lineRow
    child.lineRows = this.lineRows
    child.parseName = this.parseName
    child.parseHead = this.parseHead
    child.lineNode = this.lineNode
    child.aliasExpansion = this.aliasExpansion
    child.signalTrapsInherited = [...child.signalTraps.values()].some((action) => action !== '')
    this.lend(child)
    return child
  }

  /**
   * A new shell started from this session, as a nested `bash` is. bash runs
   * a nested shell as a program of its own, which inherits the working
   * directory, the umask, the open files and the environment: the exported
   * variables, as plain exported strings (no array, no other attribute), and
   * the functions `export -f` marked. The rest starts as a fresh shell's
   * does: the other variables and functions, the aliases, the `set` and
   * `shopt` options, `$?`, `$!`, `$RANDOM`'s sequence, `getopts`'s place,
   * the call stack, any test its caller is in (`if bash -ec 'false; ...'`
   * still ends at `false`) and the startup variables, which bash never reads
   * from its environment: IFS is dropped and `STARTUP_VALUES` restart. A
   * managed variable not yet fetched crosses as its pointer, which the
   * nested shell fetches through. `HOME` crosses as a machine's login exports
   * it, though the session holds it unexported so a program keeps the home
   * its own machine gives it. Mirrors Python.
   */
  newShell(): SessionState {
    const vars = ownRecord<ShellVar>()
    for (const [name, v] of this.vars.records()) {
      if (name === 'HOME' && typeof v.value === 'string') {
        vars[name] = makeVar(v.value, new Set(v.attrs.has(VarAttr.Export) ? [VarAttr.Export] : []))
        continue
      }
      if (!v.attrs.has(VarAttr.Export) || name === 'IFS') continue
      if (typeof v.value !== 'string' && v.managed === undefined) continue
      const start = sessionEntry(STARTUP_VALUES, name)
      vars[name] =
        start === undefined
          ? {
              value: v.value,
              attrs: new Set([VarAttr.Export]),
              ...(v.managed === undefined ? {} : { managed: v.managed }),
            }
          : makeVar(start.value, new Set([...start.attrs, VarAttr.Export]))
    }
    const functions = Object.fromEntries(
      Object.entries(this.functions).filter(([name]) => this.exportedFunctions.has(name)),
    )
    const child = this.fork({
      vars,
      functions,
      exportedFunctions: new Set(Object.keys(functions)),
      readonlyFunctions: new Set(),
      shellOptions: {},
      lastExitCode: 0,
    })
    // A new shell takes an inherited RANDOM as its seed already drawn, so it
    // draws a sequence of its own, as Python's `.subshell()` does.
    const started = child.vars
    child.vars = started.subshell()
    started.shell.close()
    child.functionSites = new Map(
      [...this.functionSites].filter(([name]) => name in child.functions),
    )
    child.aliases = {}
    child.commandHash = new Map()
    child.aliasMarks = new Map()
    child.expandAliasesMarks = new Map()
    child.shopts = {}
    child.pipeStatus = []
    child.lastBgJobId = null
    child.functionNames = []
    child.callLines = []
    child.sourceFiles = []
    child.getoptsPos = 0
    child.getoptsOptind = null
    child.errexitIgnored = false
    this.lend(child)
    child.kept = []
    return child
  }

  /**
   * Where an `exec` of this shell moved its stdout or stderr (`fd`, 1 or 2);
   * null while it still is what the shell, or the redirect running it, was
   * given there. `depth` is how many running redirects (`levels`) the asker
   * runs under, the ones past it being looked beneath; all of them by default.
   * Mirrors Python's moved.
   */
  moved(fd: number, depth: number = this.levels.length): Descriptor | null {
    for (let i = depth; i < this.levels.length; i++) {
      const shadow = this.levels[i]?.shadowed.get(fd)
      if (shadow !== undefined) return shadow.moved
    }
    if ((fd === FD_STDOUT ? this.execStdout : this.execStderr) === null) return null
    const descriptor = this.descriptors.get(fd)
    return descriptor === undefined || descriptor === this.lent.get(fd) ? null : descriptor
  }

  /**
   * What an `exec` pointed stdout or stderr at since the innermost running
   * redirect began, or the shell did; null while it stands as it did then.
   * Mirrors Python's rebound.
   */
  rebound(fd: number): Descriptor | null {
    const began = this.levels.at(-1)?.began.get(fd) ?? null
    return this.moved(fd) === began ? null : (this.descriptors.get(fd) ?? null)
  }

  /**
   * Hand `child`, which this shell forks, its stdout and stderr as they are
   * (`lent`), and what its redirects set aside (`kept`). One that takes no
   * write (`exec 1<f`) refuses the child's own, so the child has it like one it
   * moved. Mirrors Python's lend.
   */
  lend(child: SessionState): void {
    for (const [fd, bound] of [
      [FD_STDOUT, this.execStdout],
      [FD_STDERR, this.execStderr],
    ] as const) {
      const held = bound === null ? undefined : this.descriptors.get(fd)
      if (held !== undefined && (held.file ?? held.stream ?? null) !== null)
        child.lent.set(fd, held)
    }
    child.kept = this.setAside()
  }

  /**
   * The streams this shell holds open under no descriptor of its own: what the
   * redirects it runs a command under took over, and what the shells around it
   * had set aside (`kept`). Mirrors Python's set_aside.
   */
  setAside(): Inherited[] {
    const streams = [...this.kept]
    for (const { shadowed } of this.levels)
      for (const { held } of shadowed.values()) if (held !== null) streams.push(held)
    return streams
  }

  /**
   * The files the shell's descriptors hold open to write, those a running
   * redirect took over among them. Mirrors Python's open_files.
   */
  *openFiles(): Iterable<FileDescription> {
    for (const table of [this.descriptors, ...this.levels.map(({ before }) => before)])
      for (const { file } of table.values()) if (file !== null) yield file
  }

  /** The site recorded for this definition, if present. */
  functionSite(name: string, body: string): FunctionSite | null {
    const site = this.functionSites.get(name)
    return site?.source === body ? site : null
  }

  /** Remove a function with its definition site and export mark. */
  removeFunction(name: string): void {
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
    delete this.functions[name]
    this.functionSites.delete(name)
    this.exportedFunctions.delete(name)
  }

  /**
   * The line of the command running, `$LINENO`: its row in the text that
   * spelled it, as a body read again counts it (`lineRows`), numbered on
   * from where that text's parse starts (`lineRow`).
   */
  get lineNumber(): number {
    const row = this.lineNode === null ? 0 : this.countedLine(this.lineNode)
    return this.lineRow + row + 1
  }

  /** The line `$LINENO` reads while a node of the running parse runs. */
  lineOf(node: TSNodeLike): number {
    return this.lineRow + this.countedLine(node) + 1
  }

  /**
   * The line of the running parse's text a node is numbered by (`lineRow`), or
   * ends on (`end`), as its lines count it: as typed, or as bash prints a body
   * it reads again (`lineRows`).
   */
  countedLine(node: TSNodeLike, end = false): number {
    const found = node.id === undefined ? undefined : this.lineRows?.get(node.id)
    if (found !== undefined) return end ? found[1] : found[0]
    return end ? sourceRow(node, true) : lineRow(node)
  }

  /**
   * The process running the command, `$BASHPID`: the subshell, stage or
   * substitution it runs in, else the shell itself. Mirrors Python's bash_pid.
   */
  get bashPid(): number {
    return this.processId ?? this.shellPid ?? 0
  }

  /**
   * What `$0` expands to. Null is the shell itself; a nested `bash`/`sh`
   * sets it to the script it is running, or to the name given after
   * `-c`. An empty name is a name, so it is not folded into the default:
   * GNU `bash -c 'echo "[$0]"' ""` prints `[]`.
   */
  get argv0(): string {
    return this.scriptName ?? SHELL_ARGV0
  }

  /**
   * The scalar variables, by name.
   *
   * A live read-only projection of `vars`, not a container: a writer
   * goes through `SessionView.set` (or `seedVar` when seeding a session
   * before it is narrowed), so a hidden or readonly name refuses every
   * write.
   * `state.ts` has always documented that rule; refusing writes to the
   * projection is what stops it being walked around by assigning into
   * storage, and an assignment into a plain object would land in a
   * throwaway and vanish -- silent loss is the exact failure this store
   * removes.
   */
  get env(): Readonly<Record<string, string>> {
    return records(this.vars, (value) => (typeof value === 'string' ? value : undefined))
  }

  /** The indexed arrays, by name. Read-only, like `env`. */
  get arrays(): Readonly<Record<string, ShellArray>> {
    return records(this.vars, (value) => (value instanceof ShellArray ? value : undefined))
  }

  /** The associative arrays, by name. Read-only, like `env`. */
  get assocs(): Readonly<Record<string, Record<string, string>>> {
    return records(this.vars, (value) =>
      value !== null && typeof value === 'object' && !(value instanceof ShellArray)
        ? value
        : undefined,
    )
  }

  /** The names `readonly` has marked. Read-only, like `env`. */
  get readonlyVars(): ReadonlyNames {
    return new ReadonlyNames(this.vars)
  }

  openInputs(): SharedInput[] {
    return [
      this.execStdin,
      this.execStdoutInput,
      this.execStderrInput,
      ...[...this.descriptors.values()].map((descriptor) => descriptor.source),
    ].filter((source): source is SharedInput => source !== null)
  }

  /** Close the readers among `inputs` that this shell no longer names and did not inherit. */
  releaseInputs(inputs: SharedInput[]): Promise<void> {
    return releaseInputs(inputs, [...this.openInputs(), ...this.borrowed])
  }

  /** Leave `source` to whoever handed it over to close, unless this shell opened it. */
  borrowInput(source: SharedInput): void {
    const held = [...this.openInputs(), ...this.borrowed]
    if (held.every((other) => other.lines !== source.lines))
      this.borrowed = [...this.borrowed, source]
  }

  /**
   * Close the readers this child shell opened, as it ends; the ones it
   * inherited stay with the shell that opened them. Mirrors Python's
   * close_inputs.
   */
  async closeInputs(): Promise<void> {
    await releaseInputs(this.openInputs(), this.borrowed)
    await this.endSubstitutions()
  }

  /**
   * How this shell answers `signal` sent to `pid`: true when it keeps it for
   * its action, which runs once the running command ends and cuts a `wait`
   * short; false when it ignores it (`trap '' TERM`); null when it leaves it
   * to what the signal does. An action it only lists, its parent's, is not
   * its own, and a signal sent to the shell whose process it runs in
   * (`$(kill $$)`) is not for it. Mirrors Python's catch_signal.
   */
  catchSignal(signal: number, pid: number): boolean | null {
    const action = this.signalTraps.get(signal)
    if (
      action === undefined ||
      (action !== '' && this.signalTrapsInherited) ||
      (this.processId !== null && pid !== this.processId)
    )
      return null
    if (action === '') return false
    this.pendingSignals.add(signal)
    this.signalArrived?.()
    return true
  }

  /**
   * Whether this shell takes `signal` sent to `pid`, one it neither traps nor
   * ignores, to run its EXIT action before it ends of it, as bash does: at
   * once, its running command cut short and a `wait` too, with `$?` as the
   * signal found it. Only an EXIT action of its own counts, and none while it
   * runs. Mirrors Python's takes_fatal_signal.
   */
  takesFatalSignal(signal: number, pid: number): boolean {
    if (
      this.exitTrap === null ||
      this.exitTrap === '' ||
      this.exitTrapInherited ||
      this.trapStatus !== null ||
      (this.processId !== null && pid !== this.processId)
    )
      return false
    if (this.fatalSignal === null) {
      this.fatalSignal = signal
      this.statusBeforeSignal = this.lastExitCode
    }
    this.signalArrived?.()
    return true
  }

  /**
   * Keep a process substitution a descriptor of this shell names past its
   * command. A `<( )` gives its path back, as bash closes the pipe's own
   * descriptor once it is duplicated: the descriptors reading it go on
   * through their line buffers (`readers`). Mirrors Python's
   * keep_substitution.
   */
  keepSubstitution(child: Substitution): void {
    if (child.endpoint.readable) {
      for (const descriptor of this.descriptors.values()) {
        const source = descriptor.source
        if (source?.pipe?.virtual !== child.path) continue
        if (!child.readers.includes(source.lines)) child.readers.push(source.lines)
        source.pipe = null
      }
      child.release()
    }
    this.substitutions.push(child)
  }

  /**
   * Hold open each process substitution this shell kept that a child's copied
   * descriptors name (`exec 3< <(cmd); cat <&3 &`, a later `>( )` writing to
   * `&3`) until the child closes the last of them or ends
   * (`heldSubstitutions`), as a forked child's copy keeps a pipe open.
   * Mirrors Python's hold_substitutions.
   */
  holdSubstitutions(job: SessionState): void {
    const held = this.substitutions.filter((child) => job.names(child))
    for (const child of held) child.holds += 1
    job.heldSubstitutions.push(...held)
  }

  /**
   * Let go of every substitution this shell holds of the shell that started
   * it, as it ends (`holdSubstitutions`). Mirrors Python's let_go_of_held.
   */
  letGoOfHeld(): void {
    letGoHeld(this.heldSubstitutions.splice(0))
  }

  /**
   * Whether a descriptor of this shell still reads or writes a process
   * substitution it kept. Mirrors Python's _names.
   */
  private names(child: Substitution): boolean {
    if (!child.endpoint.readable) return this.namedPipes().has(child.path)
    return this.keptDescriptors().some(
      (descriptor) => descriptor.source !== null && child.readers.includes(descriptor.source.lines),
    )
  }

  /** This shell's descriptors, and the ones a running redirect took over and puts back. */
  private keptDescriptors(): Descriptor[] {
    const taken = this.levels.flatMap((level) =>
      [...level.shadowed.values()].flatMap((shadow) => shadow.kept ?? []),
    )
    return [...this.descriptors.values(), ...taken]
  }

  /** The paths of the live pipes this shell's descriptors read or write. */
  namedPipes(): Set<string> {
    const named = new Set<string>()
    for (const descriptor of this.keptDescriptors()) {
      const pipe = descriptor.source?.pipe
      if (pipe != null) named.add(pipe.virtual)
      if (descriptor.file?.pipe === true) named.add(descriptor.file.where.virtual)
    }
    return named
  }

  /**
   * End the input of each process substitution this shell kept that no
   * descriptor names any more (`exec 3<&-`), as closing the last descriptor
   * on a pipe does: a `<( )` finds its reader gone, a `>( )` reads to the
   * end. One that has ended gives its path back, and one a job still holds
   * is the job's to end. One of its parent's this shell held and names no
   * more it lets go of. Mirrors Python's let_go_substitutions.
   */
  async letGoSubstitutions(): Promise<void> {
    letGoHeld(this.heldSubstitutions.filter((child) => !this.names(child)))
    this.heldSubstitutions = this.heldSubstitutions.filter((child) => this.names(child))
    const left: Substitution[] = []
    for (const child of this.substitutions) {
      const named = this.names(child)
      if (!named && child.holds > 0) {
        child.letGo = true
        continue
      }
      if (!named) endPipe(child)
      if (named || !child.done) left.push(child)
      else {
        await closeReaders(child.endpoint)
        child.release()
      }
    }
    this.substitutions = left
  }

  /**
   * End every process substitution this shell kept, as the shell ends,
   * each `>( )` run out first unless `wait` is false or its line was cancelled.
   * One a job still holds is the job's to end, unless they are stopped. A `<( )`
   * may be reading an input that stays open, so it goes on with no reader, as
   * bash waits for none. Mirrors Python's end_substitutions.
   */
  async endSubstitutions(wait = true): Promise<void> {
    this.closed = true
    let ending = this.substitutions
    this.substitutions = []
    if (wait) {
      for (const child of ending) child.letGo ||= child.holds > 0
      ending = ending.filter((child) => child.holds === 0)
      for (const child of ending) if (child.endpoint.readable) letGo(child)
      ending = ending.filter((child) => !child.endpoint.readable)
    }
    for (const child of ending) {
      endPipe(child)
      if (!wait) child.abort.abort()
    }
    try {
      await Promise.all(
        ending.map(async (child) => {
          try {
            await runCancellable(child.task, child.signal)
          } catch (error) {
            logger.debug?.(`a kept process substitution was stopped ${String(error)}`)
            child.abort.abort()
          }
        }),
      )
    } finally {
      for (const child of ending) {
        await closeReaders(child.endpoint)
        child.release()
      }
    }
  }

  /**
   * The durable-field payload the session table and snapshots persist.
   * Keys are snake_case, byte-identical to Python's `SessionState.to_dict`,
   * so both languages can share one store (a py daemon creates the
   * session, a node kernel tier binds it).
   */
  toJSON(): Record<string, unknown> {
    return this.toDict()
  }

  /**
   * The record's keys the variables fill: `env`, `arrays`, `assocs`,
   * `var_attrs`, `unassigned` and `managed`.
   */
  variablesToDict(): Record<string, unknown> {
    // A managed name serializes as its pointer, never its value: a
    // stored session may leak only where a secret lives. `env` skips
    // the name (the fetched plaintext must not land in the record)
    // while `var_attrs` keeps its letters, so a payload with the
    // `managed` key stripped still restores the name as
    // attributed-unset rather than dropping it. `$_` is the last command's
    // last word, the shell's own and gone by the next one, so no record
    // keeps it: `echo $TOKEN` would store the secret.
    const records = this.vars.records().filter(([name]) => name !== '_')
    const managed = ownRecord<ManagedRef>()
    for (const [name, v] of records) {
      if (v.managed !== undefined) managed[name] = v.managed
    }
    // `env` is every scalar and `var_attrs` the letters set on the names
    // that carry any, rather than one key holding both: `env` is the
    // shape an embedder writes and the other language reads, so it stays
    // a plain name/value map, and the attributes ride beside it. Without
    // the second key a reload could only guess, and guessing "exported"
    // turned every plain `X=hello` into an exported one on the first
    // round trip.
    const scalars = ownRecord<string>()
    for (const [name, v] of records) {
      if (typeof v.value === 'string' && !Object.hasOwn(managed, name)) scalars[name] = v.value
    }
    const data: Record<string, unknown> = { env: scalars }
    // Arrays ride beside `env`, which stays the plain name/value map an
    // embedder reads: an indexed array by index, an associative one in the
    // order its keys were first assigned.
    const arrays = ownRecord<Record<string, string>>()
    const assocs = ownRecord<Record<string, string>>()
    for (const [name, v] of records) {
      if (v.value instanceof ShellArray) {
        arrays[name] = Object.fromEntries(
          [...v.value.elements].map(([index, value]) => [String(index), value]),
        )
      } else if (v.value !== null && typeof v.value === 'object') assocs[name] = { ...v.value }
    }
    if (Object.keys(arrays).length > 0) data.arrays = arrays
    if (Object.keys(assocs).length > 0) data.assocs = assocs
    const letters = ownRecord<string>()
    for (const [name, v] of records) {
      if (v.attrs.size > 0) letters[name] = storedAttrs(v)
    }
    // Always written, even empty, because its *presence* is the
    // discriminator: a payload without it is read as a bare process
    // environment and every name in it comes back exported. Writing it
    // only when non-empty made `export -n X` (or any session whose last
    // attribute was cleared) serialize as a process environment, so the
    // reload re-exported everything it held.
    data.var_attrs = letters
    // A name declared and never assigned (`declare x`, `declare -a y`) holds
    // no value: with no attribute either it would not be saved at all, and
    // an array would come back assigned and empty.
    const shell = this.vars.shell
    const unassigned = records
      .filter(
        ([name, v]) =>
          !Object.hasOwn(managed, name) && (v.value === null || shell.isUnassigned(name)),
      )
      .map(([name]) => name)
      .sort(compareCodePoints)
    if (unassigned.length > 0) data.unassigned = unassigned
    if (Object.keys(managed).length > 0) {
      const refs = ownRecord<Record<string, string>>()
      for (const [name, ref] of Object.entries(managed)) {
        const entry: Record<string, string> = { from: ref.source, ref: ref.ref, key: ref.key }
        if (ref.eager) entry.fetch = 'eager'
        refs[name] = entry
      }
      data.managed = refs
    }
    return data
  }

  /**
   * Forget where each command was found once a write landed on PATH: bash
   * empties its hash table on any assignment to PATH, the same value
   * included, a prefix's, and `unset PATH`.
   */
  syncHash(): void {
    if (this.vars.shell.takePathWritten()) this.commandHash.clear()
  }

  /** Apply the `dotglob` setting the last write to GLOBIGNORE made. */
  syncShopts(): void {
    const dotglob = this.vars.shell.takeDotglob()
    if (dotglob !== null) this.shopts.dotglob = dotglob
  }

  /**
   * The session's record; `variables` false leaves out the keys the variables
   * fill, for a flush that compares their store's version instead of reading
   * them.
   */
  toDict(variables = true): Record<string, unknown> {
    this.syncShopts()
    const data: Record<string, unknown> = {
      session_id: this.sessionId,
      cwd: this.cwd,
      created_at: this.createdAt,
      generation: this.generation,
    }
    if (variables) Object.assign(data, this.variablesToDict())
    if (Object.keys(this.functions).length > 0) data.functions = { ...this.functions }
    if (this.readonlyFunctions.size > 0)
      data.readonly_functions = [...this.readonlyFunctions].sort(compareCodePoints)
    if (this.exportedFunctions.size > 0)
      data.exported_functions = [...this.exportedFunctions].sort(compareCodePoints)
    // The rest of what a shell keeps between lines, each only when it
    // differs from a fresh shell's, so a host that forgets its memory
    // brings the session back as it was left.
    if (Object.keys(this.aliases).length > 0) data.aliases = { ...this.aliases }
    // Each function's body runs the aliases its definition saw, not the
    // ones defined since, so the view goes with it.
    const views = ownRecord<Record<string, string>>()
    const files = ownRecord<string>()
    for (const [name, source] of Object.entries(this.functions)) {
      const site = this.functionSite(name, source)
      if (site === null) continue
      if (site.aliases != null) views[name] = { ...site.aliases }
      if (site.name !== undefined && site.name !== 'environment') files[name] = site.name
    }
    if (Object.keys(views).length > 0) data.function_aliases = views
    if (Object.keys(files).length > 0) data.function_files = files
    if (Object.keys(this.shellOptions).length > 0) data.shell_options = { ...this.shellOptions }
    if (Object.keys(this.shopts).length > 0) data.shopts = { ...this.shopts }
    if (this.umask !== FRESH_UMASK) data.umask = this.umask
    if (this.logicalCwd !== undefined) data.logical_cwd = this.logicalCwd
    if (this.exitTrap !== null) data.exit_trap = this.exitTrap
    if (this.errTrap !== null) data.err_trap = this.errTrap
    if (this.returnTrap !== null) data.return_trap = this.returnTrap
    if (this.signalTraps.size > 0) {
      data.signal_traps = Object.fromEntries(
        [...this.signalTraps]
          .sort(([a], [b]) => a - b)
          .map(([signal, action]) => [String(signal), action]),
      )
    }
    if (this.mountModes !== null) {
      data.mount_modes = Object.fromEntries(this.mountModes)
    }
    const vis = this.visibility
    if (vis.paths !== null) {
      data.hidden_paths = {
        paths: [...(vis.paths.paths ?? [])],
        patterns: [...(vis.paths.patterns ?? [])],
      }
    }
    if (vis.shown !== null) {
      data.shown_paths = {
        entries: vis.shown.entries.map((e) =>
          e.mode == null ? { path: e.path } : { path: e.path, mode: e.mode },
        ),
      }
    }
    if (this.hideReasons.length > 0) {
      data.hide_reasons = this.hideReasons.map((g) => ({
        patterns: [...g.patterns],
        reason: g.reason,
      }))
    }
    if (vis.vars !== null) {
      data.hidden_vars = {
        names: [...(vis.vars.names ?? [])],
        patterns: [...(vis.vars.patterns ?? [])],
      }
    }
    if (this.commands !== null) data.command_trees = commandsToDict(this.commands)
    if (Object.keys(this.scripts).length > 0) data.scripts = scriptsToDict(this.scripts)
    if (Object.keys(this.commandLimits).length > 0)
      data.command_limits = commandLimitsToJSON(this.commandLimits)
    if (this.network !== null) data.network = this.network
    if (JSON.stringify(this.processes) !== JSON.stringify(DEFAULT_PROCESS_PERMISSIONS))
      data.processes = this.processes
    if (this.profile !== null) data.profile = this.profile
    if (this.decisions.length > 0) data.decisions = this.decisions.map(decisionToDict)
    return data
  }

  static fromDict(data: {
    session_id: string
    cwd?: string
    env?: Record<string, string>
    var_attrs?: Record<string, string>
    managed?: Record<string, { from: string; ref: string; key: string; fetch?: string }> | null
    arrays?: Record<string, Record<string, string>>
    assocs?: Record<string, Record<string, string>>
    unassigned?: string[]
    created_at?: number
    mount_modes?: Record<string, MountMode> | null
    hidden_paths?: { paths?: string[]; patterns?: string[] } | null
    shown_paths?: { entries?: { path: string; mode?: MountMode }[] } | null
    hide_reasons?: { patterns?: string[]; reason?: string }[] | null
    hidden_vars?: { names?: string[]; patterns?: string[] } | null
    command_trees?: TreeJSON[] | null
    commands?: unknown
    scripts?: Record<string, ScriptJSON[]> | null
    profile?: string | null
    command_limits?: unknown
    network?: NetworkSetting | null
    processes?: ProcessPermissions
    decisions?: DecisionJSON[] | null
    generation?: number
    functions?: Record<string, string>
    readonly_functions?: string[]
    exported_functions?: string[]
    aliases?: Record<string, string>
    function_aliases?: Record<string, Record<string, string>>
    function_files?: Record<string, string>
    shell_options?: Record<string, boolean>
    shopts?: Record<string, boolean>
    umask?: number
    logical_cwd?: string | null
    exit_trap?: string | null
    err_trap?: string | null
    return_trap?: string | null
    signal_traps?: Record<string, string> | null
  }): SessionState {
    const older = data.command_trees == null && data.commands != null
    const commands = commandsFromDict(data.command_trees ?? undefined, data.commands ?? undefined)
    if (older) {
      logger.warn?.(
        `session ${data.session_id}: its command rules were saved in an older format, so it is ` +
          "closed and its approvals are dropped; recreate it to run its profile's rules",
      )
    }
    const processes = layerProcesses([data.processes])
    const vars =
      data.env !== undefined || data.var_attrs !== undefined || data.managed != null
        ? restoredVars(
            data.env ?? {},
            data.var_attrs,
            data.managed,
            data.arrays,
            data.assocs,
            data.unassigned,
          )
        : undefined
    const session = new SessionState({
      sessionId: data.session_id,
      ...(data.functions === undefined ? {} : { functions: data.functions }),
      readonlyFunctions: new Set(data.readonly_functions ?? []),
      exportedFunctions: new Set(data.exported_functions ?? []),
      ...(data.shell_options != null ? { shellOptions: { ...data.shell_options } } : {}),
      ...(data.cwd !== undefined ? { cwd: data.cwd } : {}),
      // No `var_attrs` at all means the payload is a bare process
      // environment -- an embedder's record, or one another writer
      // hand-built -- so every name in it is exported, which is what a
      // process environment means. With the key present the attributes
      // were recorded and are restored as they were written.
      ...(vars === undefined ? {} : { vars }),
      ...(data.created_at !== undefined ? { createdAt: data.created_at } : {}),
      ...(data.generation !== undefined ? { generation: data.generation } : {}),
      mountModes: data.mount_modes != null ? new Map(Object.entries(data.mount_modes)) : null,
      visibility: {
        paths:
          data.hidden_paths != null
            ? { paths: data.hidden_paths.paths ?? [], patterns: data.hidden_paths.patterns ?? [] }
            : null,
        shown:
          data.shown_paths != null
            ? {
                entries: (data.shown_paths.entries ?? []).map((e): ShowEntry => ({
                  path: e.path,
                  mode: e.mode ?? null,
                })),
              }
            : null,
        vars:
          data.hidden_vars != null
            ? { names: data.hidden_vars.names ?? [], patterns: data.hidden_vars.patterns ?? [] }
            : null,
        processes: processes.list,
      },
      hideReasons:
        data.hide_reasons != null
          ? data.hide_reasons.map((g) => ({ patterns: g.patterns ?? [], reason: g.reason ?? '' }))
          : [],
      commands,
      scripts: scriptsFromDict(data.scripts ?? {}),
      profile: data.profile ?? null,
      commandLimits: parseCommandLimits(data.command_limits),
      network: data.network ?? null,
      processes,
      decisions: !older && data.decisions != null ? data.decisions.map(decisionFromDict) : [],
    })
    // A recorded session comes back as it was written, so a startup
    // variable it had unset stays unset rather than being seeded again; a
    // bare environment starts a new shell. The constructor seeded a copy.
    if (data.var_attrs !== undefined && vars !== undefined) {
      const seeded = session.vars
      session.vars = vars
      seeded.shell.close()
      for (const name of data.unassigned ?? []) {
        const value = sessionEntry(vars, name)?.value
        if (value instanceof ShellArray || (value !== null && typeof value === 'object'))
          session.vars.shell.unassigned(name)
      }
    }
    if (data.aliases != null) session.aliases = { ...data.aliases }
    const views = data.function_aliases ?? {}
    const files = functionSources(data.function_files ?? {})
    for (const [name, source] of Object.entries(session.functions)) {
      if (!Object.hasOwn(views, name) && !Object.hasOwn(files, name)) continue
      session.functionSites.set(name, {
        source,
        mark: [0, 0],
        origin: null,
        aliases: Object.hasOwn(views, name) ? { ...views[name] } : null,
        name: files[name] ?? 'environment',
      })
    }
    if (data.shopts != null) session.shopts = { ...data.shopts }
    if (data.umask != null) session.umask = data.umask
    if (data.logical_cwd != null) session.logicalCwd = data.logical_cwd
    session.exitTrap = data.exit_trap ?? null
    session.errTrap = data.err_trap ?? null
    session.returnTrap = data.return_trap ?? null
    session.signalTraps = new Map(
      Object.entries(data.signal_traps ?? {}).map(([signal, action]) => [Number(signal), action]),
    )
    return session
  }
}
