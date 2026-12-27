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

import type { ByteSource, IOResult, OpReport } from '../io/types.ts'
import type { FileStat, JsonValue, PathSpec, SetAttrFields } from '../types.ts'
import type { StoredValues } from './stored.ts'

/**
 * Whose code mode a program's functions answer as: what a call returns and
 * how one that fails says so. Mirrors Python's `CodeMode`.
 */
export type CodeMode = 'codex' | 'claude_code'
/** A true result asks the runtime to print a notification in stdout order. */
export type CodeControl = (kind: 'yield' | 'notify' | 'limit', text: string) => boolean | undefined

export interface CallBudget {
  admit(name: string, size: number, pending: number): void
  invoke(
    name: string,
    call: FunctionCall,
    given: Readonly<Record<string, JsonValue>>,
    signal: AbortSignal,
  ): Promise<JsonValue>
}

/** One function a program may call: its one arguments object in, its answer out. */
export type FunctionCall = (
  given: Readonly<Record<string, JsonValue>>,
  signal?: AbortSignal,
) => Promise<JsonValue>

/** The runtime metadata shared by routing and capability checks. */
export interface RuntimeIdentity {
  readonly name: string
  readonly captures: readonly string[]
  readonly reach: RuntimeReach
}

/**
 * The one-line placement decision the dispatcher consults.
 *
 * Both fields hold runtimes: the decision IS "which runtime runs which
 * command". The workspace runtime is a legal value in either; a command
 * placed on it is served by the workspace executor itself.
 */
export interface RouteDecision<R extends RuntimeIdentity> {
  /**
   * Every command some entry captures, resolved for this line: the
   * runtime it runs on, or null when a route to the workspace keeps the
   * line off its only capturer, an `@line` line executor (exit 126, never a
   * silent fallback to the workspace).
   */
  readonly bindings: Readonly<Record<string, R | null>>
  /**
   * Where commands no entry captures run: the catch-all workspace runtime,
   * or null when the workspace runtime declares captures; unbound commands
   * then exit 126.
   */
  readonly fallback: R | null
  /**
   * The machine the line or the command names (`execute({ machine })`, a
   * policy's `Route`), which a command Mirage runs itself is then about;
   * absent when none is named, and for a route that keeps the line in
   * Mirage.
   */
  readonly machine?: string
}

/**
 * Where an interpreter command (python3, js) runs its code, as the line
 * placed it, and what policy lets that code start and load. Mirrors Python's
 * `CommandRuntime`, less its `unavailable`: TypeScript refuses a missing
 * runtime before the command runs.
 */
export interface CommandRuntime {
  /** The runtime the line bound the command to; absent when none is. */
  readonly bound?: RuntimeIdentity
  /** Whether policy lets the command start an interpreter. */
  readonly execAllowed: boolean
  /**
   * Whether policy lets an interpreter load code from a path; absent outside
   * a workspace, where `execAllowed` decides.
   */
  readonly execPathAllowed?: (virtual: string) => boolean
  /**
   * What the workspace does once the program's run ends, since the program
   * may have written past the dispatcher; absent outside a workspace.
   */
  readonly settle?: () => Promise<void>
  /**
   * The functions the code may call by name, each an installed CLI's
   * subcommand run as its own line in the session; absent for none.
   */
  readonly functions?: Readonly<Record<string, FunctionCall>>
  /** Whose code mode the functions answer as; absent for `CODE_MODE`. */
  readonly codeMode?: CodeMode
  /**
   * What the session's programs keep for a later one, `store(key, value)`
   * and `load(key)`; absent outside a workspace, where a run keeps its own.
   */
  readonly stored?: StoredValues
  /**
   * Build the session's visible tools when a program reads `ALL_TOOLS`:
   * TypeScript declarations for JavaScript, MCP definitions for Python.
   */
  readonly catalog?: () => JsonValue
  /** The cell's progress and yield handler. */
  readonly codeControl?: CodeControl
  /** Tool call limits for this program. */
  readonly budget?: CallBudget
}

/**
 * The languages a runtime can interpret, one name for both entry points (run
 * and eval). A union, not string, so a typo is a type error instead of
 * a selector that silently matches nothing and reports "no runtime".
 */
export type Language = 'python' | 'js'

/**
 * The sandboxes `code_execute` runs a program on, by the name a machine's
 * `runtime:` gives them: Monty runs Python, QuickJS JavaScript. Each hands a
 * program the workspace's functions (`CodeModeMixin`). Mirrors Python's
 * `CodeRuntime`.
 */
export type CodeRuntime = 'monty' | 'quickjs'

/**
 * Which entry points code executed by a runtime has to the outside world.
 *
 * The workspace dispatch is a gate: it checks mount modes, session
 * grants, and policy, records the op, and only then touches the real
 * backend behind the mount (S3, disk, an API). Reach states whether
 * that gate is avoidable, not where bytes physically end up; a 'workspace'
 * write to an S3 mount still lands in real S3, but only after the
 * gate said yes.
 *
 * - 'workspace': the gate is the code's only entry point. The engine runs as an
 *   in-process guest with no syscalls, so its I/O can only travel the
 *   VFS bridge (or the workspace executor itself) and a mount-mode or
 *   policy refusal is final.
 * - 'process': the code has host entry points around the gate. It is, or
 *   spawns, a real process on this machine with the user's own
 *   filesystem and network, so it can reach the same backends (and
 *   everything else) without the gate seeing it.
 * - 'remote': the code runs on another machine and acts on that
 *   machine's world; the gate never sees those effects.
 */
export type RuntimeReach = 'workspace' | 'process' | 'remote'

/**
 * The workspace dispatch: run the function `name` against the mount
 * owning `path` and return its result with the accounting IOResult.
 * Defined here, on
 * the consumer side, because runtimes receive it through a binding while the
 * workspace provides it, and the runtime package imports no workspace
 * module — the home of Python's DispatchFn protocol (runtime/types).
 * `report`, when a caller passes one, is stamped by the dispatcher the moment
 * the op completes, so an observer reads what ran even when a later
 * step throws the result away; runtimes and combiners never pass it.
 */
export type DispatchFn = (
  name: string,
  path: PathSpec,
  args?: readonly unknown[],
  kwargs?: Record<string, unknown>,
  report?: OpReport,
) => Promise<[unknown, IOResult]>

/**
 * Run one shell line in the calling session and return its result, the
 * line reading the given input (null keeps the ambient one): the entry point a
 * command handler reaches the executor through, as awk's command pipes
 * and system() do. Defined beside DispatchFn for the same reason: the
 * consumer receives it, the workspace provides it.
 */
export type ShellFn = (
  line: string,
  stdin?: ByteSource | null,
  signal?: AbortSignal,
) => Promise<IOResult>

/**
 * Per-op modifiers riding the bridge's attrs slot: setattr's fields,
 * stat's `nofollow` (the caller's lstat), mkdir's `parents`
 * (pathlib's mkdir(parents=True), forwarded to the backend op the way
 * python forwards it as a dispatch kwarg), and setxattr's `create` and
 * `replace` (XATTR_CREATE and XATTR_REPLACE).
 */
export type BridgeOpAttrs = SetAttrFields & {
  /** Check writable-open admission or stat's command path rules without backend I/O. */
  admitOnly?: boolean
  parents?: boolean
  create?: boolean
  replace?: boolean
  /** A ranged read, or where a pwrite lands: where it starts and how long it is. */
  offset?: number
  size?: number
  /** The length a truncate leaves. */
  length?: number
  /** A read of the stored bytes rather than a rendering. */
  raw?: boolean
  /** A read of what the backend holds now, past the file cache. */
  direct?: boolean
  /** A retained read or stat answer, checked without backend I/O. */
  retained?: Uint8Array | FileStat
}

/**
 * The narrow bridge a sandboxed guest's file I/O rides: fixed op names,
 * string paths, positional payloads (the guest cannot build PathSpecs).
 *
 * `dst` carries a rename's destination, a symlink's target and an
 * extended attribute's name: each is the op's second string, and a link
 * target is stored verbatim rather than resolved, so there is nothing a
 * second slot would say. `bytes` carries setxattr's value and `attrs`
 * its create/replace flags beside every op's `nofollow`.
 */
export type BridgeDispatchFn = (
  op:
    | 'read'
    | 'write'
    | 'append'
    | 'pwrite'
    | 'readdir'
    | 'stat'
    | 'create'
    | 'truncate'
    | 'unlink'
    | 'mkdir'
    | 'rmdir'
    | 'rename'
    | 'symlink'
    | 'readlink'
    | 'setattr'
    | 'getxattr'
    | 'listxattr'
    | 'setxattr'
    | 'removexattr',
  path: string,
  bytes?: Uint8Array,
  dst?: string,
  attrs?: BridgeOpAttrs,
) => Promise<unknown>

/**
 * Live view of the workspace mount prefixes, read per run so mounts
 * added or removed after construction are always picked up.
 */
export type PrefixSource = () => string[]

/**
 * Live view of the link names one directory owns, read per listing so a
 * link created after construction is always seen.
 */
export type LinkChildrenSource = (directory: string) => Set<string>

/**
 * One program a language runtime runs, as it resolved it from its
 * operands: what the `Context` does not already carry. The runtime reads
 * the working directory, the environment, the interpreter switches, the
 * signal and the limit off `ctx`; this is the rest, the source and the
 * argv it found. Mirrors Python's `Program`.
 */
export interface Program {
  /** The source to run: a script's text, a `-c` payload, the program a `-m` runs, or piped stdin. */
  readonly code: string
  /** argv exposed to the program, argv[0] excluded. */
  readonly args: readonly string[]
  /**
   * argv[0]: the script as typed, `-c` for a CPython payload, the
   * installed head word of a script CLI; absent leaves the engine's own
   * spelling. '' is an answer (CPython's for a program piped in with no
   * operand).
   */
  readonly prog?: string
  /**
   * The input left after any read as source, still unread; an engine that
   * takes its input whole collects it.
   */
  readonly stdin: ByteSource | null
  /** The script the program was read from, `rawPath` as typed. */
  readonly scriptPath?: PathSpec
  /** An installed script CLI, which also finds its argv and stdin as program globals. */
  readonly scriptCli?: boolean
}

/**
 * Where a pipe's bytes go. `drain` resolves once the writer holds no more
 * unsent than it lets wait; node's `pipeWriter` makes one of a `Writable`.
 */
export interface PipeWriter {
  write(data: Uint8Array): void
  drain(): Promise<void>
  end(): void
}

/**
 * How one run ended: its exit status alone. What it wrote went to the
 * `OutputFn` sinks it was given as it ran, a transport that gets its answer
 * whole included, so no run holds its output.
 */
export interface RunResult {
  exitCode: number
}

/**
 * What a run answered, kept whole for its caller to read once it ends
 * (`answerOf`): one of Mirage's own probe lines on a machine (a check, a
 * scan, a status, a named pipe's path) or a policy program's verdict. Never
 * a command's output, which streams through `OutputFn` and leaves its run
 * only a status.
 */
export interface RunAnswer {
  exitCode: number
  stdout: Uint8Array
  stderr: Uint8Array
}

/**
 * What a caller asks of a runtime: run code in its language (`code`), a
 * whole shell line, `sh -c` with the line in `ctx.flags.c` (`line`), or a
 * program whose argv is the texts (`process`).
 */
export type ExecutionKind = 'code' | 'line' | 'process'

/** Where a streamed process's output goes, each write awaited before the next is read. */
export type OutputFn = (chunk: Uint8Array) => Promise<void>

/** Guest APIs for workspace files; policy and backend support still apply per operation. */
export type FilesystemOperation = 'read' | 'write' | 'list' | 'stat' | 'glob'

/**
 * A program's source: a policy program or a script CLI.
 *
 * A yaml `script:` value references a `.py` or `.js`/`.mjs` file whose
 * content is embedded here at load; code passes the text. It runs as a
 * program on the runtime its config names, never edited.
 */
export class ScriptSource {
  /**
   * `language` names the script's language ("python" or "js"), stamped
   * from the file extension at config load; the programmatic default
   * is "python".
   *
   * `module` says the source is an ES module (a `.mjs` file), so a js
   * engine must run it in module mode or `import` and top-level
   * `await` fail. It is stamped from the extension at load beside
   * `language`, since the path is gone once the source is embedded.
   */
  constructor(
    readonly source: string,
    readonly language: Language = 'python',
    readonly module = false,
  ) {}
}

/** One directory entry as the mounts report it. */
export interface VFSEntry {
  path: string
  size: number
  isDir: boolean
  // A namespace symlink. Marked so a guest walking a tree can skip it:
  // stat follows links, so a directory link would otherwise read as a
  // plain directory and a cyclic one would recurse the walk forever.
  isLink?: boolean
  // The stat's mode and stamp, absent on a row that carries no stat.
  // A backend that slash-marks its directories is listed without one,
  // which is the whole point of the mark, and so is an entry the
  // listing did not classify, so the row says "not known" rather than
  // inventing a default the guest cannot tell from an answer. A row
  // that did stat carries both, so a guest placing a directory's nodes
  // from one listing needs no second stat per file.
  mode?: number
  mtimeMs?: number
  // The access time and owner a stat reported, on the same rows.
  atimeMs?: number
  uid?: number
  gid?: number
  // Encoded logical major:minor; present only for a character device.
  rdev?: number
}

/** One path's metadata, in the shape every guest encoder needs. */
export interface VFSStat {
  size: number
  isDir: boolean
  // Milliseconds here and nanoseconds in python, on purpose: epoch
  // nanoseconds are past 2**53, so a number cannot hold them exactly.
  // Absent when the source reports none; a guest wire with no validity
  // channel spells that 0 at its own boundary.
  mtimeMs?: number
  // The full st_mode, type bits included, so a chmod the shell made is
  // what a guest's stat reports. A guest that has no mode field on its
  // own wire (preview1's filestat carries only a filetype) reads the
  // type bits and drops the rest. `isDir` and `isLink` are this
  // field's type bits spelled out; mode is the authority.
  mode: number
  // Only ever set for a stat the caller asked not to follow, since
  // every other answer is the target's.
  isLink?: boolean
  // Encoded logical major:minor; present only for a character device.
  rdev?: number
  // Access time, absent when the source reports none.
  atimeMs?: number
  // Numeric owner and group, absent when unknown or stored as a name.
  uid?: number
  gid?: number
  // The link count, absent when the backend counts none.
  nlink?: number
  // The 512-byte blocks the entry takes.
  blocks?: number
  /** Original row, preserving unknown size and backend metadata for retained stats. */
  source?: FileStat
  /** The path the row's file has once the links are followed, which names
   * its inode however the path that reached it was spelled; absent when
   * the row is not a mount's. */
  name?: string
  /** The prefix of the mount serving the row's file when it was asked
   * for, which names its device; absent when no mount serves it or the
   * row is not a mount's. */
  mount?: string
}
