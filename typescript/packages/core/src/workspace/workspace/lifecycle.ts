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

import type { FileCacheMixin } from '../../cache/file/mixin.ts'
import { releaseInputs } from '../../io/async_line_iterator.ts'
import type { JobTable } from '../../execution/job/index.ts'
import type { MachineMemory, MachineStart } from '../../machine/types.ts'
import { ABORT_JOIN_MS } from '../../utils/abort.ts'
import type { BaseVFS } from '../../vfs/base.ts'
import type { MountRegistry } from '../mount/registry.ts'
import type { SessionManager } from '../session/manager.ts'
import type { WorkspaceStateStore } from '../store/base.ts'
import type { EventManager } from './events.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.workspace.workspace.lifecycle')

export interface CloseDeps {
  events: EventManager
  cache: FileCacheMixin & BaseVFS
  ownsStateStore: boolean
  stateStore: WorkspaceStateStore
  closers: (() => Promise<void>)[]
  settleObserver: () => Promise<void>
  jobTable: JobTable
  sessions: SessionManager
  registry: MountRegistry
  sharedMounts: Set<BaseVFS>
  /** Delete the workspace's state from its store before the store closes. */
  dropState: boolean
  workspaceId: string
  /** The stores the workspace's state lives in, however they were wired. */
  planes: { clear(): Promise<void> }[]
  /** Where the workspace keeps the machines Mirage started; a delete keeps there the ones it could not remove. */
  machineMemory: MachineMemory | null
}

/**
 * Keep, past a delete, each machine Mirage started that is still there:
 * one whose removal failed, or whose entry the config no longer names; and
 * each start still under way, whose tag is how a later delete finds the
 * machine it may have made. A later build of the workspace that names it
 * again removes it as that one is deleted.
 */
async function keepMachines(
  memory: MachineMemory | null,
  left: Record<string, string>,
  starts: Record<string, MachineStart>,
): Promise<void> {
  for (const [name, instance] of Object.entries(left)) {
    logger.warn?.(
      `machine ${name}: ${instance} was not removed with its workspace, and is kept so a later delete removes it`,
    )
    await memory?.remember(name, instance)
  }
  for (const [name, start] of Object.entries(starts)) {
    logger.warn?.(
      `machine ${name}: the start tagged ${start.tag} was not settled with its workspace, and is kept so a later delete finds what it made`,
    )
    await memory?.beginStart(name, start)
  }
}

/**
 * Delete the workspace's state: its own planes, then its store scope. A
 * plane store passed in directly is not the state store's, so the store's
 * drop alone would leave it holding the workspace.
 */
async function dropState(deps: CloseDeps): Promise<void> {
  for (const plane of deps.planes) await plane.clear()
  await deps.stateStore.drop(deps.workspaceId)
}

/**
 * Release everything the workspace owns, exactly once (the caller
 * guards re-entry). Mirrors the Python `close_async` in
 * `workspace/lifecycle.py`.
 *
 * Order matters: the event runtime goes first (it reads mounts), then
 * background jobs, then the runtime closers (their journals still write
 * to mounts), then the state store if this workspace built it, and
 * finally every VFS not shared with a sibling workspace.
 */
export async function closeWorkspace(deps: CloseDeps): Promise<void> {
  const failures: unknown[] = []
  const settle = async (work: (() => Promise<unknown>)[]): Promise<void> => {
    const outcomes = await Promise.allSettled(work.map(async (fn) => fn()))
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') failures.push(outcome.reason)
    }
  }
  await settle([() => deps.events.detach()])
  await settle([() => deps.jobTable.killAll()])
  await settle([
    () => releaseInputs(deps.sessions.list().flatMap((session) => session.openInputs())),
    ...deps.sessions.list().map((session) => () => session.endSubstitutions(false)),
  ])
  try {
    deps.jobTable.processes.stop()
  } catch (err) {
    failures.push(err)
  }
  for (const closer of deps.closers.splice(0)) await settle([closer])
  await settle([
    async () => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          deps.jobTable.processes.drain(),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, ABORT_JOIN_MS)
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    },
  ])
  await settle([() => deps.jobTable.close()])
  await settle([...deps.registry.retiringMounts.values()].map((task) => () => task))
  await settle(
    deps.registry
      .allMounts()
      .filter((mount) => !deps.sharedMounts.has(mount.vfs))
      .map((mount) => () => mount.vfs.close()),
  )
  const stores = new Set(deps.registry.allMounts().map((mount) => mount.indexStore))
  await settle([...stores].map((store) => () => store.close()))
  await settle([deps.settleObserver])
  // Nothing writes the state any more, so it can go before its store
  // closes. A failed drop must not skip the rest of teardown; it is raised
  // with the other failures once everything is released.
  if (deps.dropState) {
    // The machines' close removed the ones Mirage started and forgot each;
    // what the workspace still keeps outlives the drop.
    // Taken whole, never assigned key by key: a machine named `__proto__`
    // would set the target's prototype and be dropped.
    let left: Record<string, string> = {}
    let starts: Record<string, MachineStart> = {}
    await settle([
      async () => {
        left = (await deps.machineMemory?.remembered()) ?? {}
        starts = (await deps.machineMemory?.machineStarts()) ?? {}
      },
    ])
    await settle([() => dropState(deps)])
    await settle([() => keepMachines(deps.machineMemory, left, starts)])
  }
  if (deps.ownsStateStore) await settle([() => deps.stateStore.close()])
  await settle([() => deps.cache.clear()])
  await settle([() => deps.cache.close()])
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, 'workspace teardown failed')
}
