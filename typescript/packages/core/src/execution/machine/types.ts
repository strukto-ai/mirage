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

import type { ProcessUsage } from '../process/types.ts'
import type { MachineName } from '../types.ts'

/**
 * How far Mirage reaches a machine, as its last check found it. Mirrors
 * Python's `MachineState`.
 *
 * - `managed`: the check reached it, and Mirage sees and stops every
 *   process its programs start there: it has `/proc` and the `sh`, `tr`
 *   and `grep` the scan runs, or it is the workspace's own host.
 * - `reachable`: the check reached it, but Mirage sees and stops only what
 *   it started itself.
 * - `unreachable`: the last check failed.
 * - `asleep`: not checked, since reaching it would start or resume it
 *   (`SleepState`'s `asleep`).
 */
export type MachineState = 'managed' | 'reachable' | 'unreachable' | 'asleep'

/**
 * Whether reaching a machine now would start or resume it, as its handle
 * tells without reaching it (`MachineHandle.sleepState`). Mirrors Python's
 * `SleepState`.
 *
 * - `awake`: it runs, and a call reaches it as it is.
 * - `asleep`: it is paused or never started, so a call would wake it.
 * - `unknown`: the handle cannot tell, as for a sandbox the user brought; a
 *   call reaches it as any does.
 */
export type SleepState = 'awake' | 'asleep' | 'unknown'

/**
 * One machine a workspace runs programs on, as its last check found it:
 * `checkedAt` is when that check ran. Mirrors Python's `Machine`.
 */
export interface Machine {
  readonly name: MachineName
  readonly state: MachineState
  readonly checkedAt: number
}

/**
 * What a doctor's check found on a machine. Mirrors Python's `FindingState`.
 *
 * - `ok`: what the check looks for is there.
 * - `missing`: it is not, and `detail` says what that costs.
 * - `failed`: the check could not run: the machine did not answer.
 * - `not_checked`: the doctor left the machine alone, since reaching it
 *   would start or resume it.
 */
export type FindingState = 'ok' | 'missing' | 'failed' | 'not_checked'

/**
 * One check a doctor ran on a machine: `check` names what it looks for
 * (`reachable`, `sshfs`, `mirage-fuse`, `/dev/fuse`, `fusermount`, `macFUSE`,
 * `cgroup`), `detail` what it found, and `fix` what to do about it, a command
 * to run where one does it, null where nothing need be done or nothing can.
 * Mirrors Python's `MachineFinding`.
 */
export interface MachineFinding {
  readonly name: MachineName
  readonly check: string
  readonly state: FindingState
  readonly detail: string
  readonly fix: string | null
}

/**
 * One process a scan found that a workspace's run started: `tag` is the
 * Mirage process the run is, `pid` and `ppid` its own and its parent's pid
 * on the machine, `started` when it started (clock ticks after boot on a
 * machine, epoch seconds on the host), which tells it apart from a later
 * process given the same pid, `args` its arguments, space separated, and
 * `state` the letter `ps` shows for it. Mirrors Python's `MachineProcess`.
 */
export interface MachineProcess {
  readonly tag: string
  readonly pid: number
  readonly ppid: number
  readonly started: number
  readonly args: string
  readonly state?: string
  readonly usage?: ProcessUsage | null
}
