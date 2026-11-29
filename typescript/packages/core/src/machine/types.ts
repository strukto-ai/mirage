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

import type { PipeWriter } from '../runtime/types.ts'

/**
 * How a machine sees the workspace: `ssh` serves every prefix from the
 * host over SFTP, `fuse` leaves them to the machine's own mirage, and
 * `both` serves from the host what the machine does not mount itself.
 */
/**
 * What a run's pid line says (`RUN_WRAPPER`): its program's pid and start in
 * clock ticks, null when the line gives none. Mirrors Python's `RunStatus`.
 */
export interface RunStatus {
  readonly pid: number
  readonly started: number | null
}

/**
 * Who serves the workspace's files to a machine: the host through sshfs
 * (`ssh`) or mirage-fuse (`mirage`), the machine's own Mirage (`own`), or
 * the machine's own mounts where it has them and mirage-fuse for the rest
 * (`both`).
 */
export type MountType = 'ssh' | 'mirage' | 'own' | 'both'

/** How the host serves a machine the prefixes it serves. */
export type Transport = 'ssh' | 'mirage'

/** What a provider does to its machine when the workspace pauses. */
export type PauseAction = 'pause'

/**
 * The process that holds a machine start under way: the host it runs on
 * (its name and boot, empty where a host cannot say), its pid and when it
 * started, so a pid the host gave to another process since is not taken
 * for it. Mirrors Python's `MachineOwner`.
 */
export interface MachineOwner {
  readonly host: string
  readonly pid: number
  readonly started: number
}

/**
 * A start of a machine Mirage is making, kept before the provider is asked:
 * `tag` is set on the machine the provider makes, so a later build finds it
 * when the answer naming it never came; `at` is when the start was kept, in
 * seconds since the epoch. Mirrors Python's `MachineStart`.
 */
export interface MachineStart {
  readonly tag: string
  readonly owner: MachineOwner
  readonly at: number
}

/**
 * Where a workspace keeps the machines Mirage started for it, each its
 * provider's id by the machine's name, so a later build of the workspace
 * reaches the one it started instead of starting another, and each start
 * under way until the machine it made is kept. Mirrors Python's
 * `MachineMemory`.
 */
export interface MachineMemory {
  /** The workspace's id, which names the mounts it serves into a machine (`sourceName`). */
  readonly workspaceId: string
  /** The machine Mirage started for `name`; null when it started none. */
  recall(name: string): Promise<string | null>
  /** Keep `instance` as the machine Mirage started for `name`, ending the start of `name` under way. */
  remember(name: string, instance: string): Promise<void>
  /** Drop the machine kept for `name`, once it is gone, and the start of `name` under way. */
  forget(name: string): Promise<void>
  /** Every machine kept, its provider's id by the machine's name. */
  remembered(): Promise<Record<string, string>>
  /** The start of `name` under way; null when none is. */
  startOf(name: string): Promise<MachineStart | null>
  /** Every start under way, by the machine's name. */
  machineStarts(): Promise<Record<string, MachineStart>>
  /**
   * Keep `start` as the start of `name` under way unless one already is,
   * answering the one kept: `start` itself, or the one another build began
   * first; null, keeping nothing, when a machine is already kept for `name`.
   */
  beginStart(name: string, start: MachineStart): Promise<MachineStart | null>
  /**
   * Keep `instance`, which the start tagged `tag` made, as the machine for
   * `name`, ending that start; whether it is kept now. A start with another
   * tag stays.
   */
  adopt(name: string, tag: string, instance: string): Promise<boolean>
  /**
   * Keep the start of `name` tagged `tag` for a later build to find its
   * machine by, owned by no process: its attempt ended not knowing whether
   * it made one.
   */
  releaseStart(name: string, tag: string): Promise<void>
  /** Drop the start of `name` tagged `tag`, which made no machine; one with another tag stays. */
  endStart(name: string, tag: string): Promise<void>
  /** This process, as a start it keeps names its owner. */
  owner(): Promise<MachineOwner>
  /** Whether `owner` still runs; null when this process cannot tell, as for one on another host. */
  ownerRuns(owner: MachineOwner): Promise<boolean | null>
}

/** How the host names this process and tells whether another still runs. */
export interface MachineOwners {
  owner(): Promise<MachineOwner>
  ownerRuns(owner: MachineOwner): Promise<boolean | null>
}

/** A command a machine runs with its stdin and stdout held open. */
export interface MachinePipe {
  /** What the command writes. */
  readonly reader: ReadableStream<Uint8Array>
  /** What the command reads. */
  readonly writer: PipeWriter
  /** Ends the command. */
  stop(): Promise<void>
  /** Bounded startup diagnostics, when available. */
  diagnostic?(): Promise<string>
}

/**
 * What turns a scan's raw figures into usage: seconds since boot, clock ticks
 * a second, the page size in bytes and the memory in KiB. Mirrors Python's
 * `ScanFacts`.
 */
export interface ScanFacts {
  readonly upSeconds: number
  readonly ticks: number
  readonly page: number
  readonly memory: number
}
