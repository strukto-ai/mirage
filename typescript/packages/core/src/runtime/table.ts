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

import { MachineHandle } from '../machine/handle.ts'
import { buildMachine } from '../machine/registry.ts'
import { isPlainObject } from '../utils/records.ts'
import { compareCodePoints } from '../utils/sort.ts'
import { Runtime } from './base.ts'
import type { RuntimeOptions } from './config.ts'
import type { RouteDecision } from './types.ts'
import {
  EXTERNAL_COMMANDS,
  HOST,
  IN_PROCESS,
  JS_GROUP,
  LANGUAGE_COMMANDS,
  REMOTE,
  PYTHON_GROUP,
  WHOLE_LINE,
} from './constants.ts'
import { LanguageRuntime } from './language.ts'
import { isLineExecutor, isProcessExecutor, type LineExecutorMixin } from './mixin.ts'
import { RemoteRuntime } from './machine/runtime.ts'
import { remoteUrl, type MontyConfig } from './python/monty/config.ts'
import { MontyRuntime } from './python/monty/index.ts'
import { WorkspaceRuntime } from './workspace.ts'

// Null prototype: runtime names come from config, and a name like
// `constructor` must miss instead of resolving an `Object.prototype`
// member as a runtime class.
const NAMED: Record<
  string,
  (new (options?: RuntimeOptions<never>) => Runtime) & Pick<typeof Runtime, 'configFields'>
> = Object.assign(
  Object.create(null) as Record<
    string,
    (new (options?: RuntimeOptions<never>) => Runtime) & Pick<typeof Runtime, 'configFields'>
  >,
  {
    monty: MontyRuntime,
    workspace: WorkspaceRuntime,
    remote: RemoteRuntime,
  },
)

// The runtimes @struktoai/mirage-node registers when it is imported.
const NODE_RUNTIMES: readonly string[] = ['local', 'sandlock']

// The in-process engines `runtime/engines` registers for the node and browser hosts.
const ENGINE_RUNTIMES: readonly string[] = ['pyodide', 'quickjs']

/** Why a name a config may carry is not registered here, and where it lives; a host may word its own. */
export const RUNTIME_HINTS: Record<string, string> = {
  ...Object.fromEntries(
    NODE_RUNTIMES.map((name) => [
      name,
      "a host machine's programs run through @struktoai/mirage-node; import that package " +
        "to register them. Browser worlds run 'monty', 'pyodide' and 'quickjs' in process",
    ]),
  ),
  ...Object.fromEntries(
    ENGINE_RUNTIMES.map((name) => [
      name,
      `runtime '${name}' runs on the node and browser hosts; import @struktoai/mirage-node ` +
        'or @struktoai/mirage-browser to register it',
    ]),
  ),
  wasi:
    "runtime 'wasi' is Python-only (a CPython WASI build); TypeScript runs " +
    "'monty', 'pyodide' and 'quickjs' in process",
}

/**
 * The providers a `machines:` entry names for a runtime of Mirage's own
 * rather than a machine it reaches: in its process, as native programs on
 * its host, or on a remote server.
 */
const ENGINE_PROVIDERS: readonly string[] = [IN_PROCESS, HOST, REMOTE]

// Where each builtin runtime runs, when that is not in process. Null
// prototype: names come from config.
const PLACED: Record<string, string> = Object.assign(
  Object.create(null) as Record<string, string>,
  {
    local: HOST,
    sandlock: HOST,
    remote: 'a machine provider',
    workspace: IN_PROCESS,
  },
)

/** A runtime class, as the registry holds one. */
type RuntimeClass = (new (options?: RuntimeOptions<never>) => Runtime) &
  Pick<typeof Runtime, 'configFields'>

/** What a `machines:` entry may be: a machine handle, a runtime, or the entry as config spells it. */
export type MachineSpec = MachineHandle | Runtime | Record<string, unknown>

/** A workspace's `machines`: the entries by name, or handles and runtimes named by their own `name`. */
export type MachineSpecs = Record<string, MachineSpec> | readonly (MachineHandle | Runtime)[]

// The names mirage ships: core's own, and the ones its packages register
// when they load, so `registerRuntime` can refuse to shadow one the way
// the VFS and CLI registries refuse a builtin name. A package's own
// registration is the first under its name; any later one shadows it.
const BUILTIN_RUNTIMES: ReadonlySet<string> = new Set([
  ...Object.keys(NAMED),
  ...NODE_RUNTIMES,
  ...ENGINE_RUNTIMES,
])

/**
 * Register a runtime class under a config name. Host-side only, like
 * `registerVfs` and `registerCliSpec`: the embedding program calls it,
 * never a line the agent types. Once registered the name is a `runtime` an
 * `in_process` machine entry may name. Runtime packages use the same entry
 * point for their own runtimes (`local` and `sandlock` from
 * `@struktoai/mirage-node`). Mirrors `register_runtime` in
 * `mirage/runtime/table.py`: a core builtin cannot be shadowed, and
 * re-registering any other name replaces it.
 */
export function registerRuntime(
  name: string,
  cls: (new (options?: RuntimeOptions<never>) => Runtime) & Pick<typeof Runtime, 'configFields'>,
): void {
  if (BUILTIN_RUNTIMES.has(name) && NAMED[name] !== undefined) {
    throw new Error(`cannot register '${name}': shadows a builtin`)
  }
  NAMED[name] = cls
}

/** Every name `buildRuntime` can resolve, builtin and registered. */
export function knownRuntimes(): string[] {
  return Object.keys(NAMED).sort(compareCodePoints)
}

/**
 * Construct a runtime by name, failing loud on unknown names (with a
 * cross-language hint for Python-only names) and on unknown options, as
 * Python's constructor signature does.
 */
export function buildRuntime(name: string, options: Record<string, unknown> = {}): Runtime {
  const cls = runtimeClass(name)
  for (const key of Object.keys(options)) {
    if (key !== 'captures' && key !== 'config')
      throw new Error(`unknown ${name} runtime option '${key}' (expected: 'captures', 'config')`)
  }
  return new cls(options as RuntimeOptions<never>)
}

// The `machines:` entry each engine provider's runtime was built from, so
// a copy can build it again.
const BUILT_FROM = new WeakMap<Runtime, Record<string, unknown>>()

/** The `machines:` entry an engine provider's runtime was built from; undefined for a machine provider's runtime or one the host built. */
export function builtFrom(runtime: Runtime): Record<string, unknown> | undefined {
  return BUILT_FROM.get(runtime)
}

/**
 * The machine one `machines:` entry describes, and the runtime that runs
 * what it captures there. A machine provider (docker, ssh, ...) builds its
 * handle and the remote runtime that runs its `captures` through it. An
 * engine provider builds the runtime alone: `in_process` the one its
 * `runtime` names (a registered name, or a class a `source:Class` reference
 * loaded), `host` the host's own programs, confined by sandlock when a
 * `sandbox` block grants paths. The entry's other keys are the runtime's
 * config. `remote` builds the runtime it names, monty for now, on the server
 * its `url` or Logfire `apiKey` names. Mirrors Python's `build_entry`.
 *
 * Throws:
 *   Error: the reserved name `workspace` or the workspace's own runtime, a
 *   runtime its provider does not run, an `in_process` entry with no
 *   `runtime`, a `sandbox` that is not a mapping, a `remote` entry with no
 *   server to reach or a remote server's keys on another, or what `buildMachine`
 *   refuses.
 */
export function buildEntry(name: string, spec: MachineSpec): [MachineHandle | null, Runtime] {
  if (name === 'workspace') throw new Error(`machine name '${name}' is reserved for the workspace`)
  if (spec instanceof WorkspaceRuntime)
    throw new Error(`machine '${name}': the workspace's runtime is not a machine`)
  let runtime: Runtime
  if (spec instanceof Runtime) {
    runtime = spec
  } else if (spec instanceof MachineHandle || !ENGINE_PROVIDERS.includes(spec.provider as string)) {
    const handle = buildMachine(name, spec)
    const captures = (handle.config as { captures?: readonly string[] }).captures
    return [handle, new RemoteRuntime(name, captures === undefined ? {} : { captures })]
  } else {
    const { provider, captures, sandbox, runtime: named, ...fields } = spec
    if (sandbox !== undefined && !isPlainObject(sandbox))
      throw new Error(`machine '${name}': sandbox must be a mapping`)
    const cls = runtimeFor(
      name,
      provider as string,
      named as string | RuntimeClass | undefined,
      sandbox,
    )
    if (
      provider !== REMOTE &&
      (cls === MontyRuntime || cls.prototype instanceof MontyRuntime) &&
      ('url' in fields || 'apiKey' in fields)
    )
      throw new Error(
        `machine '${name}': a remote monty server is provider ${REMOTE}, not ${String(provider)}`,
      )
    const config = { ...fields, ...sandbox }
    runtime = new cls({
      ...(captures === undefined ? {} : { captures: captures as string[] }),
      ...(Object.keys(config).length > 0 ? { config: config as never } : {}),
    })
    if (provider === REMOTE && remoteUrl(runtime.config as MontyConfig) === null)
      throw new Error(
        `machine '${name}': a ${REMOTE} machine names its url, or a Logfire api_key that names its region`,
      )
    if (runtime instanceof WorkspaceRuntime)
      throw new Error(`machine '${name}': the workspace's runtime is not a machine`)
    BUILT_FROM.set(runtime, { ...spec })
  }
  runtime.name = name
  return [null, runtime]
}

function runtimeFor(
  name: string,
  provider: string,
  runtime: string | RuntimeClass | undefined,
  sandbox: Record<string, unknown> | undefined,
): RuntimeClass {
  if (sandbox !== undefined && provider !== HOST)
    throw new Error(`machine '${name}': only a host takes a sandbox`)
  if (provider === HOST) {
    if (runtime !== undefined)
      throw new Error(`machine '${name}': a host runs its own programs, not a runtime`)
    return runtimeClass(sandbox !== undefined ? 'sandlock' : 'local')
  }
  if (provider === REMOTE) {
    if (runtime === undefined)
      throw new Error(`machine '${name}': a ${REMOTE} machine names its runtime`)
    if (runtime !== 'monty' && runtime !== MontyRuntime)
      throw new Error(`machine '${name}': a ${REMOTE} machine runs monty, not '${String(runtime)}'`)
    return MontyRuntime
  }
  if (runtime === undefined)
    throw new Error(`machine '${name}': an ${IN_PROCESS} machine names its runtime`)
  if (runtime === 'workspace')
    throw new Error(`machine '${name}': the workspace's runtime is not a machine`)
  if (typeof runtime === 'function') {
    if (!(runtime.prototype instanceof Runtime))
      throw new Error(`machine '${name}': its runtime is not a Runtime subclass`)
    return runtime
  }
  const placed = PLACED[runtime]
  if (placed !== undefined)
    throw new Error(`machine '${name}': '${runtime}' runs on ${placed}, not ${IN_PROCESS}`)
  return runtimeClass(runtime)
}

/** Every runtime an `in_process` machine may name. */
export function inProcessRuntimes(): string[] {
  return knownRuntimes().filter((name) => !(name in PLACED))
}

/**
 * The provider a runtime runs on and the name it is registered under. An
 * entry built from a `machines:` spec keeps the provider and the runtime
 * name it was built with; any other runtime is looked up by its class, on the
 * machine it names. A runtime registered under no name, such as a class a
 * `source:Class` reference loaded, runs in process. Mirrors Python's
 * `placement`.
 */
export function placement(runtime: Runtime): [string, string | null] {
  const spec = builtFrom(runtime)
  const named = spec?.runtime
  if (spec !== undefined && typeof named === 'string' && !named.includes(':'))
    return [String(spec.provider), named]
  const name = Object.keys(NAMED).find((key) => runtime.constructor === NAMED[key]) ?? null
  if (spec !== undefined) return [String(spec.provider), name]
  if (name === null) return [IN_PROCESS, null]
  return [PLACED[name] ?? runtime.machine?.provider ?? IN_PROCESS, name]
}

/**
 * The machine handles and the ordered runtimes `machines` describes, each
 * named for its machine. Mirrors Python's `split_machines`.
 */
export function splitMachines(
  machines: MachineSpecs | undefined,
): [Record<string, MachineHandle>, Runtime[]] {
  const items: [string, MachineSpec][] =
    machines === undefined
      ? []
      : Array.isArray(machines)
        ? (machines as readonly (MachineHandle | Runtime)[]).map((m) => [m.name, m])
        : Object.entries(machines as Record<string, MachineSpec>)
  // Null prototype: machine names come from config.
  const handles = Object.create(null) as Record<string, MachineHandle>
  const entries: Runtime[] = []
  for (const [name, spec] of items) {
    const [handle, runtime] = buildEntry(name, spec)
    if (handle !== null) handles[name] = handle
    entries.push(runtime)
  }
  return [handles, entries]
}

/**
 * The machine that runs the programs nothing in Mirage resolves: the first
 * whose entry captures them, else the first machine; null for a workspace
 * without machines. Mirrors Python's `program_machine`.
 *
 * @param entries the `machines:` entries.
 * @param handles the machines by name.
 */
export function programMachine(
  entries: readonly Runtime[],
  handles: Record<string, MachineHandle>,
): string | null {
  for (const entry of entries) {
    if (entry instanceof RemoteRuntime && entry.captures.includes(EXTERNAL_COMMANDS))
      return entry.defaultMachine
  }
  return Object.keys(handles)[0] ?? null
}

/**
 * The runtime class a name resolves to. Mirrors Python's `runtime_class`.
 *
 * Throws:
 *   Error: unknown name, with a hint for one another package registers.
 */
export function runtimeClass(
  name: string,
): (new (options?: RuntimeOptions<never>) => Runtime) & Pick<typeof Runtime, 'configFields'> {
  const cls = NAMED[name]
  if (cls === undefined) {
    const hint = RUNTIME_HINTS[name]
    if (hint !== undefined) throw new Error(hint)
    const known = knownRuntimes()
      .map((n) => `'${n}'`)
      .join(', ')
    throw new Error(`unknown runtime: '${name}' (expected one of ${known})`)
  }
  return cls
}

/**
 * Resolve a machine a line names into a binding override map. Naming a
 * machine places a line's captured stages on it without touching
 * capability: only commands its entry captures rebind, everything else keeps
 * its normal binding. Throws for `workspace` and for no machine.
 */
export function machineBindingsFor(
  entries: readonly Runtime[],
  name: string,
): Record<string, Runtime> {
  if (name === 'workspace') {
    throw new Error(`'workspace' is the default executor, not a machine you can select`)
  }
  const entry = entries.find((e) => e.name === name)
  if (entry !== undefined) {
    // Null prototype: captures are arbitrary command names.
    const bindings: Record<string, Runtime> = Object.create(null) as Record<string, Runtime>
    for (const command of entry.captures) bindings[command] = entry
    return bindings
  }
  const known = entries
    .filter((e) => e.name !== 'workspace')
    .map((e) => `'${e.name}'`)
    .join(', ')
  throw new Error(`unknown machine: '${name}' (workspace machines: ${known || 'none'})`)
}

/**
 * Resolve the ordered world into a command -> runtime binding map.
 *
 * A command binds to the FIRST entry that captures it; a default workspace
 * runtime captures nothing, so only a workspace entry with declared captures
 * appears in the map. Duplicate names are rejected: a second entry
 * under the same name could never bind anything and always signals a
 * config mistake.
 */
export function bindCommands(entries: readonly Runtime[]): Record<string, Runtime> {
  // Null prototype: captures are arbitrary command names, so a capture
  // like `toString` must bind instead of reading as already-present.
  const bindings: Record<string, Runtime> = Object.create(null) as Record<string, Runtime>
  const seen = new Set<string>()
  for (const entry of entries) {
    for (const capture of entry.captures) {
      if (
        capture !== EXTERNAL_COMMANDS &&
        capture !== WHOLE_LINE &&
        (capture === '*' || capture.startsWith('@'))
      ) {
        throw new Error(
          `'${capture}' is not a program or a group; the groups are '${EXTERNAL_COMMANDS}', '${WHOLE_LINE}', '${PYTHON_GROUP}' and '${JS_GROUP}'`,
        )
      }
    }
    if (entry.captures.includes(WHOLE_LINE) && !isLineExecutor(entry))
      throw new Error(`${WHOLE_LINE} requires shell execution`)
    if (
      entry.captures.includes(EXTERNAL_COMMANDS) &&
      !isLineExecutor(entry) &&
      !isProcessExecutor(entry)
    ) {
      throw new Error('@external requires process or shell execution')
    }
    if (entry instanceof LanguageRuntime && !isLineExecutor(entry) && !isProcessExecutor(entry)) {
      const runs = LANGUAGE_COMMANDS[entry.language]
      for (const capture of entry.captures) {
        if (!runs.includes(capture)) {
          throw new Error(`machine '${entry.name}' does not run '${capture}'`)
        }
      }
    }
    if (seen.has(entry.name)) {
      throw new Error(`duplicate machine: '${entry.name}'`)
    }
    seen.add(entry.name)
    for (const command of entry.captures) {
      if (!(command in bindings)) bindings[command] = entry
    }
  }
  return bindings
}

/**
 * Each capture an earlier entry already takes, as [capture, winner,
 * shadowed], in list order. Mirrors Python's `shadowed_captures`.
 *
 * @param entries runtime instances in precedence order.
 */
export function shadowedCaptures(entries: readonly Runtime[]): [string, string, string][] {
  const winners = new Map<string, string>()
  const shadowed: [string, string, string][] = []
  for (const entry of entries) {
    for (const capture of new Set(entry.captures)) {
      const winner = winners.get(capture)
      if (winner !== undefined) shadowed.push([capture, winner, entry.name])
      else winners.set(capture, entry.name)
    }
  }
  return shadowed
}

/**
 * The runtime that runs this entire line, if any.
 *
 * Only an explicit WHOLE_LINE capture claims a whole line. Named captures
 * and EXTERNAL_COMMANDS execute individual commands. The workspace runtime never matches here
 * because it carries no capability: the workspace executor IS the
 * path a workspace-resolved line takes anyway, so there is no delegate.
 */
export function wholeLineRuntime(
  bindings: Readonly<Record<string, Runtime | null | undefined>>,
): (Runtime & LineExecutorMixin) | null {
  const whole = Object.hasOwn(bindings, WHOLE_LINE) ? bindings[WHOLE_LINE] : null
  if (whole != null && isLineExecutor(whole)) return whole
  return null
}

/**
 * Whether a runtime is a sandbox: a line executor on another machine.
 * Mirrors Python's `is_sandbox`.
 *
 * @param entry the runtime, null or undefined for none.
 */
export function isSandbox(entry: Runtime | null | undefined): entry is Runtime & LineExecutorMixin {
  return entry != null && isLineExecutor(entry) && entry.reach === 'remote'
}

/**
 * The decision a policy's route places a line or a command on.
 *
 * `workspace` keeps it in Mirage: no line executor (an `@line` capture)
 * takes it, and each command stays on its first other capturer. Any other
 * machine serves every command it captures over `bindings`; none leaves
 * each command where `bindings` put it. `bindings` are the static ones for
 * a line, the line's own for a command. Mirrors Python's `routed`.
 *
 * Throws:
 *   Error: no entry is the machine.
 */
export function routed(
  entries: readonly Runtime[],
  bindings: Readonly<Record<string, Runtime | null | undefined>>,
  machine: string | undefined,
  named?: string,
): RouteDecision<Runtime> {
  // Null prototype: captures are arbitrary command names.
  const placed = Object.create(null) as Record<string, Runtime | null>
  let about = named
  if (machine === 'workspace') {
    about = undefined
    for (const entry of entries) {
      for (const command of entry.captures) placed[command] = null
    }
    Object.assign(
      placed,
      bindCommands(entries.filter((entry) => !entry.captures.includes(WHOLE_LINE))),
    )
  } else {
    Object.assign(placed, bindings)
    if (machine !== undefined) {
      Object.assign(placed, machineBindingsFor(entries, machine))
      about = machine
    }
  }
  return {
    bindings: placed,
    fallback: catchAll(entries),
    ...(about === undefined ? {} : { machine: about }),
  }
}

/**
 * The runtime that serves commands no entry captures, if any.
 *
 * That is the world's WorkspaceRuntime, unless it is not among the given
 * entries.
 */
export function catchAll(entries: readonly Runtime[]): Runtime | null {
  for (const entry of entries) {
    if (entry instanceof WorkspaceRuntime) return entry
  }
  return null
}
