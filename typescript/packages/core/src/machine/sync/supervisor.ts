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

import type { RunResult } from '../../runtime/types.ts'
import { PROCESS } from '../constants.ts'
import type { SyncFrame } from './frame.ts'
import { CONTROL_VERSION, type GuestTransfer } from './guest_helper.ts'
import type { ScratchPolicy } from './types.ts'

/** Where one machine's guest is: a `mirage-fuse` that speaks sync, and its home. */
export interface GuestInstall {
  readonly fuse: string
  readonly home: string
  /** The run cgroups' home, where it is not the machine's default. */
  readonly cgroupHome?: string
  /** The cgroup filesystem's root, where it is not the machine's default. */
  readonly cgroupRoot?: string
}

/** The host's half of one supervised run's request: its lease and boundary. */
export interface SyncExecRequest {
  readonly root: string
  readonly incarnation: string
  readonly run: string
  readonly generation: number
  readonly epoch: number
  readonly head: number
  readonly scratch: ScratchPolicy
  /** Acknowledges the last seal as published. */
  readonly ack?: { readonly attempt: string; readonly sha256: string; readonly revision: number }
  /** Drops the last seal, which was not published. */
  readonly discard?: { readonly attempt: string; readonly sha256: string }
  /** The host's changes since `base`, uploaded, to apply before the program runs. */
  readonly patch?: { readonly base: number; readonly archive: GuestTransfer }
  readonly freezeMs?: number
}

/** One supervised run: what the guest needs to start it, and the host's request. */
export interface SyncLaunch {
  readonly install: GuestInstall
  readonly request: SyncExecRequest
  /**
   * How long the supervisor's exec is kept after the caller lets go, by
   * abort or a closed pipe, so it can still report the run's frame.
   */
  readonly graceSeconds: number
}

/** A supervised run's result, and the sync frame it wrote; null when none came whole. */
export interface SyncedRun {
  readonly result: RunResult
  readonly frame: SyncFrame | null
  /**
   * Whether the program cannot have started: nothing reached the machine,
   * or the exec ended before the pid mark the guest writes ahead of the
   * program. A lost connection leaves it false.
   */
  readonly neverStarted: boolean
  /**
   * Why the caller let go before the run ended, its abort or the closed
   * pipe; null when it waited. The run's frame still settles the boundary.
   */
  readonly cut: Error | null
}

/** The run's own facts, which the handle settles as it starts the run. */
export interface SupervisedRun {
  /** The run's own word, which its marks and frame carry. */
  readonly nonce: string
  /** Where the program starts. */
  readonly cwd: string
  /** The run's tag, set in the program's environment alone. */
  readonly tag: string
  /** The cgroup the program joins; empty where runs join none. */
  readonly group: string
  /** The session's umask for the program; null for the machine's own. */
  readonly umask: number | null
  /**
   * Whether the program's stderr joins its stdout, for a caller that reads
   * both as one stream (`2>&1`). The supervisor's own stderr keeps the frame.
   */
  readonly joined?: boolean
}

/** Runs the program after it with its stderr joined to its stdout. */
const JOINED_CHILD = ['/bin/sh', '-c', 'exec 2>&1; exec "$@"', 'sh']

/**
 * The `mirage-fuse sync` options that say where the guest keeps its state
 * and finds the run cgroups. Mirrors Python's `guest_args`.
 *
 * @param install where the guest is.
 */
export function guestArgs(install: GuestInstall): string[] {
  const args = ['--home', install.home]
  if (install.cgroupHome !== undefined) args.push('--cgroup-home', install.cgroupHome)
  if (install.cgroupRoot !== undefined) args.push('--cgroup-root', install.cgroupRoot)
  return args
}

/**
 * The argv that runs `argv` as one supervised run: `mirage-fuse sync exec`
 * owns the run from `pre` to its exit mark. The handle runs it from `/`, so
 * a `cwd` the host patch creates still works; the program starts in
 * `run.cwd`. The run's tag goes to the program's environment alone, so a
 * stop by tag never reaches the supervisor. Mirrors Python's
 * `supervisor_argv`.
 *
 * @param launch where the guest is, and the host's request.
 * @param run the run's own facts.
 * @param argv the program and its arguments.
 */
export function supervisorArgv(
  launch: SyncLaunch,
  run: SupervisedRun,
  argv: readonly string[],
): string[] {
  const { request } = launch
  const body: Record<string, unknown> = {
    v: CONTROL_VERSION,
    root: request.root,
    incarnation: request.incarnation,
    run: request.run,
    generation: request.generation,
    epoch: request.epoch,
    head: request.head,
    nonce: run.nonce,
    cwd: run.cwd,
    scratch: { exclude: [...request.scratch.exclude], include: [...request.scratch.include] },
    env: { [PROCESS]: run.tag },
  }
  if (request.ack !== undefined) {
    const { attempt, sha256, revision } = request.ack
    body.ack = { attempt, sha256, revision }
  }
  if (request.discard !== undefined) {
    const { attempt, sha256 } = request.discard
    body.discard_attempt = { attempt, sha256 }
  }
  if (request.patch !== undefined) body.patch = request.patch
  if (request.freezeMs !== undefined) body.freeze_ms = request.freezeMs
  if (run.group !== '') body.group = run.group
  if (run.umask !== null) body.umask = run.umask.toString(8).padStart(4, '0')
  return [
    launch.install.fuse,
    'sync',
    'exec',
    ...guestArgs(launch.install),
    '--request',
    JSON.stringify(body),
    '--',
    ...(run.joined === true ? JOINED_CHILD : []),
    ...argv,
  ]
}
