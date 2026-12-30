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

import type { PathSpec, Limit } from '../types.ts'
import type { IdSource } from '../utils/ids.ts'
import type { ByteSource, CommandOutput } from '../io/types.ts'
import type { FlagValue, CommandSpec } from './spec/types.ts'
import type { Files } from '../workspace/files.ts'
import type { SessionView } from '../view/types.ts'
import type { SessionProcesses } from '../execution/process/session.ts'
import type { ShellFn, CommandRuntime } from '../runtime/types.ts'
import type { EntryGate } from '../policy/types.ts'
import type { FindExpr } from '../rs/find.ts'
import type { BackendClient } from '../core/api/base.ts'

export type WalkCharge = (scope: PathSpec, limit: number, read: number, separate: boolean) => void
export type WalkScopeCharge = (
  scope: PathSpec,
  limit: number,
  read: number,
  stopsOwner: boolean,
  separate: boolean,
) => void

/**
 * Everything a handler gets besides its handle and its operands.
 *
 * A command handler is `fn(client, paths, texts, ctx)` and a CLI leaf too,
 * with the install's client: the same `ctx`, the facts a runtime execution
 * takes too. Files are reached through `vfs`, the session's files, which
 * judge every call at the workspace dispatcher, as `session.vfs` and a
 * policy's `ctx.vfs` do; the session through `session`. A handler reads the
 * fields it needs and ignores the rest; the workspace builds one per command
 * or CLI, and `Mount.runCommand` adds the grammar it resolved (`spec`).
 * Mirrors Python's `Context`.
 */
export interface Context {
  /**
   * Where the command draws generated names and random values (`mktemp`,
   * `shuf`): the workspace's source, so a seeded workspace replays them.
   * Omitted means the system source.
   */
  ids?: IdSource
  /** Piped standard input, if any. */
  stdin: ByteSource | null
  /** The parsed flags. Read them through a spec-bound `FlagView`. */
  flags: Record<string, FlagValue>
  /** The working directory. */
  cwd: PathSpec
  /** A snapshot of the session environment; live access uses `session`. */
  env?: Record<string, string>
  /**
   * The words after the head as typed, for a diagnostic that quotes one
   * (`cmp: missing operand after '-s'`). Absent when a line runs split per
   * operand or per mount.
   */
  argv?: readonly string[]
  /** The installed CLI head word for a CLI handler. */
  cliName?: string
  /** The resolved grammar; its `name` is the command's. */
  spec?: CommandSpec
  /** The session's files, run as the line's session. */
  vfs?: Files
  /** The live session, with policy applied to writes; `env` stays the snapshot. */
  session?: SessionView
  /** The session's processes. */
  processes?: SessionProcesses
  /** Run a nested line in the calling session, as `sh -c` would (awk's pipes and `system()`). */
  shell?: ShellFn
  admission?: EntryGate | null
  /**
   * Where an interpreter command runs its code, and what policy lets that
   * code start and load.
   */
  runtime?: CommandRuntime
  /**
   * find's expression, read once by mirage-rs for the whole line; `find`
   * reads it in place of its words.
   */
  find?: FindExpr
  /**
   * The operand of a cross-mount search whose walk this run carries on over
   * one part of its tree: the directories from here down to the run's own
   * operand are ones that walk came through, so their ignore files govern the
   * run, and it looks for parent ignore files up to the root of the mount this
   * operand is on. A file other than it is one the walk found, not one the
   * line named. Absent for a run that starts its own walk.
   */
  walkRoot?: string
  /** Accounts for a delegated directory read with its scope, limit, and reads so far. */
  chargeWalkRead?: WalkCharge
  signal?: AbortSignal
  timeoutSeconds?: number
}

export type CommandFnResult = CommandOutput | null

/**
 * A command handler: `(client, paths, texts, ctx)`. Generic on the
 * client so a backend's handler can take its own client type.
 */
export type CommandFn<A extends BackendClient = BackendClient> = (
  client: A,
  paths: PathSpec[],
  texts: string[],
  ctx: Context,
) => Promise<CommandFnResult> | CommandFnResult

export type AggregateFn = (results: [path: string, data: Uint8Array][]) => Uint8Array

/**
 * One command as a mount registers it: the grammar (with `--help` and
 * `--version` added), the backend it belongs to, the file extension it
 * handles (null for every file), the handler, how to merge a run split
 * across mounts, whether it changes files, and its output limit.
 */
export class Command {
  readonly name: string
  readonly spec: CommandSpec
  readonly vfs: string | null
  readonly filetype: string | null
  readonly fn: CommandFn
  readonly aggregate: AggregateFn | null
  readonly write: boolean
  readonly limit: Limit | null

  constructor(
    init: Pick<Command, 'name' | 'spec' | 'vfs' | 'fn'> &
      Partial<Pick<Command, 'filetype' | 'aggregate' | 'write' | 'limit'>>,
  ) {
    this.name = init.name
    this.spec = init.spec
    this.vfs = init.vfs
    this.filetype = init.filetype ?? null
    this.fn = init.fn
    this.aggregate = init.aggregate ?? null
    this.write = init.write ?? false
    this.limit = init.limit ?? null
    Object.freeze(this)
  }
}
