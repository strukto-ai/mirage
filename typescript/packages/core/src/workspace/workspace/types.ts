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

import type { SpanContext } from '@opentelemetry/api'
import type { CacheConfig, RedisCacheConfig } from '../../cache/file/config.ts'
import type { IndexConfig, RedisIndexConfig } from '../../cache/index/config.ts'
import type { ToolRegistration, CLIInvocation } from '../tools/types.ts'
import type { Connection } from '../../auth/types.ts'
import type { IOConfig } from '../../io/config.ts'
import type { NetworkSetting } from '../../io/network.ts'
import type { ByteSource } from '../../io/types.ts'
import type { ObserverStore } from '../../observe/store.ts'
import type { AskHandler, Policy } from '../../policy/index.ts'
import type { SessionProfile } from '../../policy/profile.ts'
import type { ProcessesBlock } from '../../execution/process/config.ts'
import type { HandOff } from '../../policy/types.ts'
import type { Runtime } from '../../runtime/base.ts'
import type { MachineSpecs } from '../../runtime/table.ts'
import type { RouteRule } from '../../runtime/routing/index.ts'
import type { CodeMode, RouteDecision } from '../../runtime/types.ts'
import type { CodeModeLimits } from '../code_mode/config.ts'
import type { EnvEntries, SecretEntries } from '../../secrets/config.ts'
import type { CallStack } from '../../shell/call_stack.ts'
import type { JobConsole, Terminal } from '../../shell/console/index.ts'
import type { JobTable } from '../../execution/job/index.ts'
import type {
  Ceilings,
  DriftPolicy,
  Limit,
  MountMode,
  ReadSpec,
  PolicyDecision,
  WritePolicy,
} from '../../types.ts'
import type { Clock } from '../../utils/clock.ts'
import type { IdSource } from '../../utils/ids.ts'
import type { VFS } from '../../vfs/base.ts'
import type { EvaluationContext } from '../evaluation.ts'
import type { LineHandle } from '../../execution/line/handle.ts'
import type { NamespaceStore } from '../mount/namespace/store.ts'
import type { Mount } from '../mount/spec.ts'
import type { SessionState } from '../session/session.ts'
import type { WorkspaceStateStore } from '../store/base.ts'

/**
 * One mount entry: a bare VFS takes the workspace default mode, a
 * `[VFS, mode]` pair pins the mount's own mode, and an optional
 * third element attaches per-command limits (mirrors the Python
 * `(VFS, mode, limits)` tuple form).
 */
export type MountSpec =
  | VFS
  | readonly [VFS, MountMode]
  | readonly [VFS, MountMode, Record<string, Limit>]
  | Mount

export interface WorkspaceOptions {
  io?: Partial<IOConfig>
  mode?: MountMode
  /**
   * The read policy a mount inherits when it declares none. There is
   * deliberately no workspace-level bound: `ttl:` exists only inside a
   * mount block, where it cannot be confused with `index: {ttl:}`.
   */
  read?: ReadSpec
  /** The write policy a mount inherits when it declares none. */
  write?: WritePolicy
  /**
   * Workspace defaults keyed by command name. A session profile's
   * `commandLimits` and a mount's own table take precedence.
   */
  commandLimits?: Record<string, Limit>
  /**
   * Behaviour for the post-load drift check on fingerprinted reads. Only
   * consulted by `Workspace.load` / `Workspace.fromState`; fresh
   * workspaces never have fingerprints to check.
   *
   * - `STRICT` (load default): raise `ContentDriftError` on the first
   *   mismatch when the workspace's first `dispatch`/`shell` runs.
   * - `OFF`: skip drift checks entirely and evict the snapshot cache
   *   for fingerprinted paths.
   */
  driftPolicy?: DriftPolicy
  sessionId?: string
  /**
   * What the RAM mounts store and what a command builds may hold together, a
   * size like `32MB` or a count of bytes; null runs uncapped. Defaults to
   * `MAX_MEMORY`.
   */
  maxMemory?: string | number | null
  maxBodyBytes?: string | number | null
  /**
   * What each session's variables, functions and aliases may hold, a size
   * like `2MB` or a count of bytes; null runs uncapped. Defaults to
   * `MAX_ENV`.
   */
  maxEnv?: string | number | null
  /**
   * Where the workspace's connections may go: true for anywhere, false for
   * nowhere, or `{ allow: [...] }` hosts, `*.` suffixes, addresses and CIDR
   * ranges. Defaults to true.
   */
  network?: NetworkSetting
  /**
   * The workspace's time when it starts, an ISO 8601 instant with an offset
   * (`2026-03-02T09:00:00Z`); it then ticks with `clock`. What `date`, file
   * times and the runtimes show. Unset is the host's time.
   */
  systemTime?: string | null
  /**
   * The workspace's byte cache, described the way `index` is: the
   * config to build one from. Unset, the workspace keeps no file
   * content and every read asks the backend; `{}` keeps up to 32MB in
   * memory. A store core cannot build reaches `buildFileCache` by
   * registering a factory for its `type` (`registerFileCacheStore`),
   * the seam node's redis store already uses — so the workspace always
   * builds this cache, and always closes it.
   */
  cache?: CacheConfig | RedisCacheConfig
  index?: IndexConfig | RedisIndexConfig
  /**
   * The clock the RAM file cache and every mount's index store read
   * time from; omitted means the real one. A copy keeps its origin's.
   */
  clock?: Clock
  /**
   * Where the workspace draws its generated ids (its own and its default
   * session's when not given, each mount's) and the random values commands
   * use (`mktemp`, `shuf`); omitted means the system source. A seeded source
   * replays them. A copy keeps its origin's.
   */
  ids?: IdSource
  observe?: ObserverStore
  namespaceStore?: NamespaceStore
  sessionStore?: NamespaceStore
  workspaceId?: string
  /**
   * The id of the daemon this workspace runs on, which the workspace's
   * lease in its store names. One daemon runs a workspace's lines at a
   * time; a server passes the id it keeps on disk, so a restarted one
   * holds its workspaces again. Omitted is a fresh one. Mirrors Python's
   * `daemon_id`.
   */
  daemonId?: string
  store?: WorkspaceStateStore
  /**
   * Whether a passed `store` is this workspace's to close. A provider
   * may be shared with sibling workspaces, so a passed one is borrowed
   * by default; a caller that built the store for this workspace alone
   * (the config loader, the daemon's disk default) sets this so its
   * client is released on close. Mirrors Python's `owns_store`.
   */
  ownsStore?: boolean
  /**
   * The machines commands run on, by name, in capture order: each a handle,
   * a runtime, or the entry as config spells it (`{ provider: 'docker',
   * container: 'tools', captures: ['@external'] }`, `{ provider: 'in_process',
   * runtime: 'monty' }`); or handles and runtimes named by their own
   * `name`. Unset = none: the workspace runs every command itself. Mirrors
   * Python's `machines`.
   */
  machines?: MachineSpecs
  /**
   * The global route policy: a function taking the RouteContext naming
   * the machine for a line, or null to leave each command on its first
   * capturer; or a program, `{script, runtime}`, that prints the same
   * answer. Ladder: the machine argument > route policy > first capturer.
   */
  routePolicy?: RouteRule
  /**
   * The profiles (`profiles:` in YAML). A profile is the whole permission
   * document a session runs under, so there is no workspace-wide block
   * and no mount-owned block above it. Each is a parsed profile, not the
   * document as written: run the document through `SessionProfile`
   * first (the config loader already does). Python validates here
   * instead, because pydantic can tell a built model from a document and
   * a plain interface cannot; parsing twice is not a no-op, since a
   * mapping-form rule compiles to commands beside paths, which the
   * document grammar refuses.
   */
  profiles?: Readonly<Record<string, SessionProfile>> | null
  /**
   * Which profile shapes a session created without one, the workspace's own
   * session included. A name this document does not define is an error.
   */
  profile?: string | null
  /**
   * The workspace's `processes`: whose processes a session sees and stops,
   * and how many it holds. Each profile's block overrides it field by
   * field; unstated, a session holds at most `MAX_PROCESSES`.
   */
  processes?: ProcessesBlock | null
  /**
   * The host's ceilings: the most this workspace's `max_memory`, any
   * session's `processes.max` and a line's time limit reach, whatever its
   * config, profiles or snapshot set. A server passes its own to every
   * workspace it builds.
   */
  ceilings?: Ceilings | null
  /**
   * Admission policies registered after the document's deny rules.
   * Code only: each defines the lifecycle methods it cares about; on a
   * pre method the first Deny wins and adding a policy can only tighten
   * the workspace.
   */
  policies?: readonly Policy[]
  /**
   * How the host answers an asked line (design 3.9): a blocking
   * a coroutine over the decisions' own record, or nothing for the
   * recording default the host reads through `ws.decisions`.
   */
  onAsk?: AskHandler
  /**
   * Host functions a profile's policy program on monty, or the
   * `routePolicy` program, may call by name, sync or async, with plain
   * data in and out. Code only: no document or API can add one, and no
   * other runtime or agent program sees them.
   */
  policyFunctions?: Readonly<Record<string, (...args: never[]) => unknown>>
  /**
   * Installed CLIs, fully separate from mounts: key = installed head
   * word, value = a registered CLI name (the YAML `cli:` key) or a
   * CLI instance, its config and an optional code mode flag. Every entry
   * installs through the same fail-loud path as registerCli.
   */
  tools?: Record<string, ToolRegistration>
  /**
   * Whose code mode a program's functions answer as: `codex`, the default,
   * or `claude_code`.
   */
  codeMode?: CodeMode
  codeModeLimits?: Partial<CodeModeLimits>
  /**
   * The environment plane: one map, name -> entry. A bare string is
   * the literal short form; a mapping is an env entry, either a
   * literal with attrs or a managed pointer (`from`/`ref`/`key`/
   * `fetch`). Managed values are fetched lazily at the pre-command
   * boundary and live only on session vars.
   */
  env?: EnvEntries
  /**
   * The source table: one map, instance name -> declaration, spelled
   * the way `mounts:` is. A managed env entry's `from` names an
   * instance here, or a source directly when the deployment has one
   * account of it and nothing to configure.
   */
  secrets?: SecretEntries
  /** Resolved host credentials for this workspace's live tool registrations. */
  connections?: Readonly<Record<string, Connection>>
}

export class ExecuteResult {
  readonly stdout: Uint8Array
  readonly stderr: Uint8Array
  readonly exitCode: number
  /**
   * Why the line did not run, when a policy or an unanswered ask refused
   * it; null on every ordinary run. stderr stays in bash's voice, this
   * carries the reason.
   */
  readonly decision: PolicyDecision | null
  /** The first recorded shell span's context for parenting work after the line ends. */
  readonly spanContext?: SpanContext

  constructor(
    stdout: Uint8Array,
    stderr: Uint8Array,
    exitCode: number,
    decision: PolicyDecision | null = null,
    spanContext?: SpanContext,
  ) {
    this.stdout = stdout
    this.stderr = stderr
    this.exitCode = exitCode
    this.decision = decision
    if (spanContext !== undefined) this.spanContext = spanContext
  }

  get stdoutText(): string {
    return new TextDecoder().decode(this.stdout)
  }

  get stderrText(): string {
    return new TextDecoder().decode(this.stderr)
  }
}

export interface ExecuteOptions {
  /** @internal The literal command of a Code Mode or MCP operation. */
  cliCall?: CLIInvocation
  /** Return a running execution with bounded output events. */
  stream?: boolean
  /** @internal Scheduling scope; background jobs create their own. */
  lineHandle?: LineHandle
  stdin?: ByteSource | null
  sessionId?: string
  /** @internal The calling evaluator for a nested line. */
  evaluation?: EvaluationContext
  /** @internal The exact session carried by an evaluator, including an unregistered fork. */
  session?: SessionState
  /**
   * @internal The terminal a per-call line writes to, its fork's own, as a
   * typed line writes to its session's.
   */
  tty?: Terminal
  /**
   * Abort the in-progress execution. Observed cooperatively at recursion
   * boundaries between LIST/PIPELINE/loop iterations and inside `sleep`.
   * Long-running synchronous primitives (e.g. a single large file read)
   * may still complete before the signal lands. On abort, throws
   * `DOMException('execute aborted', 'AbortError')`.
   */
  signal?: AbortSignal
  /**
   * When false, run without logging a history entry or opening a
   * recording context; ops emitted by the command flow into the
   * caller's recorder. Used by the executor's internal evaluations
   * ($(), eval, source, xargs) and available to SDK callers that need
   * an unrecorded run. Mirrors GNU: history is appended where the typed
   * line is read, never inside the evaluator.
   */
  record?: boolean
  /**
   * Per-call working directory. Providing this runs the command in a
   * subshell of its own, like `(cd <cwd> && cmd)`, beside the session's
   * other lines rather than after them, with jobs of its own. Mutations
   * (cd, export) inside the call do NOT persist back to the workspace's
   * session. To change the persistent cwd, assign `ws.cwd` directly or run
   * `ws.shell('cd <path>')` without this option.
   */
  cwd?: string
  /**
   * Per-call environment variable overrides, layered on top of the
   * session's env. Like `cwd`, providing this runs the command in a subshell
   * of its own, like `env FOO=bar cmd`. Mutations (export) inside the call do NOT
   * persist back to the workspace's session. To change the persistent env,
   * assign `ws.env` directly or run `ws.shell('export FOO=bar')` without
   * this option.
   */
  env?: Record<string, string>
  /**
   * Explicit machine for this line, by its `machines:` name. Stages the
   * machine captures rebind to it for this line only (nested evals inherit
   * it); everything else keeps its normal binding, so the argument
   * overrides policy, never capability. Throws for a name that is not a
   * workspace machine.
   */
  machine?: string
  /**
   * Stream the line's output into this console as it is produced,
   * instead of returning it whole. Each statement of a compound line
   * emits as it finishes (a single command still lands in one chunk,
   * since it has nothing to show before it completes), so a reader can
   * watch a long or compound line run. When set, the returned
   * `ExecuteResult` carries the exit code but empty stdout/stderr,
   * because the bytes went to the console; the caller owns the console
   * and decides when to `finish()` it (typically once this call
   * resolves, with the exit outcome). Every path answers this way, so
   * the console is the line's whole output: a line a whole-line runtime
   * (a MachineHandle) served, a syntax error, a policy denial and a
   * failed line all arrive there rather than in the result.
   */
  sink?: JobConsole
  /**
   * @internal The typed line's routing decision, forwarded to nested
   * evals so inner lines never re-route.
   */
  routingDecision?: RouteDecision<Runtime>
  /**
   * @internal The hand-off the line runs on, made by the executor's
   * nested evals under the outer line's so an inner line spends the
   * grants the outer line's pass claimed for it.
   */
  handed?: HandOff
  /**
   * @internal The frames of the caller a nested line runs in place of
   * (`eval`): its commands see the caller's positional parameters and
   * locals, and an `exit`, `return`, `break` or `continue` in it unwinds
   * into the caller instead of ending the line.
   */
  callStack?: CallStack
  /**
   * @internal The jobs of a child shell (`$( )`, `bash -c`) that the line
   * starts its own in, where its caller's `jobs` and `wait` never see
   * them; the session's when absent.
   */
  jobTable?: JobTable
}

/** `ExecuteOptions` with the session already fixed. */
export type SessionExecuteOptions = Omit<ExecuteOptions, 'sessionId'>
