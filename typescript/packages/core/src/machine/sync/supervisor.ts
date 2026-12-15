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

import { PROCESS } from '../constants.ts'
import { CONTROL_VERSION, JOINED_CHILD } from './constants.ts'
import type { GuestInstall, SupervisedRun, SyncLaunch } from './types.ts'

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
