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

import type { RunAnswer, RunResult } from '../../runtime/types.ts'

export const MOUNT_SYNC_MODES = ['lifecycle', 'command', 'never'] as const

export type MountSyncMode = (typeof MOUNT_SYNC_MODES)[number]

interface MountSyncBlock extends Partial<ScratchPolicy> {
  readonly mode: MountSyncMode
}

export type MountSyncInput = MountSyncMode | MountSyncBlock

export interface ScratchPolicy {
  readonly exclude: readonly string[]
  readonly include: readonly string[]
}

export interface MountSyncConfig extends ScratchPolicy {
  readonly mode: MountSyncMode
}

/** Bulk bytes moved as numbered parts under the guest's `transfers/<id>/`. */
export interface GuestTransfer {
  readonly id: string
  readonly parts: number
  readonly size: number
  readonly sha256: string
}

/** A typed refusal from the guest: a code, a message and its details. */
export interface GuestFailure {
  readonly code: string
  readonly message: string
  readonly [detail: string]: unknown
}

/** A run's sealed capture, as the guest reports it. */
export interface SealedCapture {
  readonly archive: GuestTransfer
  readonly entries: number
  readonly noop: boolean
  readonly image: boolean
  readonly exit: number | null
  readonly proof: 'empty' | 'frozen'
  readonly blockers: readonly unknown[]
  readonly carry: GuestTransfer | null
  readonly scratch: readonly string[]
  readonly excluded: readonly string[]
}

/** One replica the guest keeps. */
export interface GuestRoot {
  readonly root: string
  readonly path: string
  readonly incarnation: string
  readonly cursor: number | null
  readonly pending: number | null
  readonly sealed: { readonly attempt: string; readonly sha256: string } | null
  readonly armed: string | null
  /** Whether the armed run's supervisor still runs; only `state` reports it. */
  readonly execActive: boolean
}

export const GUEST_CLAIMS = ['armed', 'sealed', 'finished'] as const

/** What a replica's root knows of a run it may have claimed. */
export type GuestClaim = (typeof GUEST_CLAIMS)[number]

/** What `state` reports: admission, the run groups and the replicas. */
export interface GuestState {
  readonly admission: Readonly<Record<string, unknown>>
  readonly group: Readonly<Record<string, unknown>>
  readonly roots: readonly GuestRoot[]
}

/** What `probe` reports of the guest build. */
export interface GuestProbe {
  readonly version: number
  readonly msync: number
  readonly packageVersion: string
  readonly roots: readonly GuestRoot[]
}

/**
 * How the host reaches one machine's guest: a control exchange, one
 * request line for one reply line, and transfer parts each way.
 */
export interface GuestSyncTransport {
  exchange(line: string, signal?: AbortSignal): Promise<string>
  upload(id: string, part: number, bytes: Uint8Array, signal?: AbortSignal): Promise<void>
  download(id: string, part: number, signal?: AbortSignal): Promise<Uint8Array>
}

/** What one supervised run's sync frame reports. */
export interface SyncFrame {
  readonly run: string
  /** Whether `pre` armed the run and its program started. */
  readonly started: boolean
  /** The program's status, once it ran. */
  readonly exit: number | null
  /** The run's sealed capture. */
  readonly sealed: SealedCapture | null
  /** Why the run's capture failed after its program ran. */
  readonly failed: GuestFailure | null
  /** Why `pre` refused the run, or why `post` itself failed. */
  readonly error: GuestFailure | null
  /** What the guest already knew of a run it had claimed before. */
  readonly claim: Readonly<Record<string, unknown>> | null
  /** The sealed archive, when the frame carried it inline. */
  readonly archive: Uint8Array | null
  /** The run's carry-back record, when the frame carried it inline. */
  readonly carry: Uint8Array | null
}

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

/** The calls a guest makes on its machine: Mirage's own lines, outside any run queue. */
export interface RawExec {
  execLine(
    line: string,
    stdin: Uint8Array | null,
    env: Record<string, string>,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<RunAnswer>
}
