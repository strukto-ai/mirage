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

import './clis/index.ts'
import { CacheType } from '@struktoai/mirage-core/cache/file/config'
import type { ConfigHost } from '@struktoai/mirage-core/config'
import { HOST as NODE_TOOL_HOST } from './config.ts'
import { KERNEL_BACKENDS, MountBackend, VFSName } from '@struktoai/mirage-core/types'
import type { ShellExecution } from '@struktoai/mirage-core/workspace/shell_execution'
import { registerFileCacheStore } from '@struktoai/mirage-core/workspace/workspace/cache'
import { Workspace as CoreWorkspace } from '@struktoai/mirage-core/workspace/workspace/workspace'
import type {
  ExecuteOptions,
  ExecuteResult,
  MountSpec,
  WorkspaceOptions,
} from '@struktoai/mirage-core/workspace/workspace/types'
import { RedisFileCacheStore } from './cache/file/redis.ts'
import { KernelMounts } from './workspace/workspace/kernel_mounts.ts'
import { Mount } from '@struktoai/mirage-core/workspace/mount/spec'
import { savedVfsBuild } from '@struktoai/mirage-core/workspace/snapshot/state'
import type { MountSnapshot } from '@struktoai/mirage-core/workspace/snapshot/types'
import { buildVfs, knownVfsNames } from './vfs/registry.ts'
import {
  hostOwner,
  hostResources,
  ownerRuns,
  scanHost,
  stopHostRun,
  signalHost,
} from './machine/program.ts'
import type { MachineProcess } from '@struktoai/mirage-core/execution/machine/types'
import type { MachineOwner } from '@struktoai/mirage-core/machine/types'
import {
  MachineName,
  type MachinePid,
  type MachineResources,
} from '@struktoai/mirage-core/execution/types'
import { hostname } from 'node:os'
import { HOST } from '@struktoai/mirage-core/runtime/constants'
import { watch } from './io/gateway.ts'
import { refuseUnseenAddresses } from '@struktoai/mirage-core/io/web/network'
import { BUN, releaseNetwork, watchNetwork } from './io/network.ts'
import type { VFS } from '@struktoai/mirage-core/vfs/base'
import './commands/builtin/utils/http.ts'
import './io/spool.ts'
import './core/openapi/yaml.ts'
import './secrets/constants.ts'
import { registerPipeServer } from '@struktoai/mirage-core/machine/mounts'
import '@struktoai/mirage-core/mount/fsproto'
import '@struktoai/mirage-core/runtime/engines'
import { PipeServer } from '@struktoai/mirage-core/mount/sftp'
import { OWNER } from './mount/constants.ts'

registerFileCacheStore(
  CacheType.REDIS,
  ({ limit, ...options }) =>
    new RedisFileCacheStore(limit === undefined ? options : { ...options, cacheLimit: limit }),
)

// A machine's files show as the mounting user's, as a kernel mount here shows them.
registerPipeServer('ssh', (files, session, run) => new PipeServer(files, session, run, OWNER))

export type NodeWorkspaceOptions = WorkspaceOptions

export class Workspace extends CoreWorkspace {
  protected override toolHost(): ConfigHost {
    return NODE_TOOL_HOST
  }

  /**
   * A saved mount rebuilds through this package's VFS registry, but for a
   * disk, whose files come back from the snapshot and never from the root it
   * names.
   */
  protected static override async buildSavedVfs(entry: MountSnapshot): Promise<VFS | null> {
    const build = savedVfsBuild(
      entry,
      (name) => name !== VFSName.DISK && knownVfsNames().includes(name),
    )
    return build === null ? null : buildVfs(build.name, build.config)
  }

  /** A host program a lapsed workspace left reaches this host's processes. */
  protected override stopHostRun(
    machinePid: MachinePid,
    seenAt: number | null,
    signum: number,
  ): Promise<boolean> {
    return stopHostRun(machinePid, seenAt, signum)
  }

  /** What this host holds now. */
  protected override hostResources(machine: string, cpu: boolean): Promise<MachineResources> {
    return hostResources(machine, cpu)
  }

  /** The host programs' process groups, as this host's `ps` lists them. */
  protected override scanHost(
    groups: ReadonlyMap<number, readonly [string, number]>,
  ): Promise<MachineProcess[]> {
    return scanHost(groups)
  }

  /** A signal to a host process reaches this host's processes. */
  protected override signalHost(target: MachinePid, signum: number): Promise<boolean> {
    return signalHost(target, signum)
  }

  /** This process, by this host's boot, its pid and its start. */
  protected override hostOwner(): Promise<MachineOwner> {
    return hostOwner()
  }

  /** Whether a start's owner still runs, as this host's `ps` tells. */
  protected override ownerRuns(owner: MachineOwner): Promise<boolean | null> {
    return ownerRuns(owner)
  }

  /** This host, by its name. */
  protected override hostMachine(): MachineName {
    return new MachineName(HOST, hostname())
  }

  /** Bun's own fetch never shows the address a request reaches. */
  protected override checkNetwork(setting: Parameters<typeof refuseUnseenAddresses>[0]): void {
    if (BUN) refuseUnseenAddresses(setting)
  }

  private fuseSetupPromise: Promise<void> | null = null
  private readonly kernelMounts = new KernelMounts(this)

  constructor(mounts: Record<string, MountSpec | string>, options: NodeWorkspaceOptions = {}) {
    // Core takes a `Mount` directly, so this unwrap reads only the one fact
    // core has no use for: which mounts also want a real mountpoint.
    const mountTargets: [string, MountBackend, string | undefined][] = []
    for (const [prefix, value] of Object.entries(mounts)) {
      if (!(value instanceof Mount)) continue
      const backend = value.options.backend ?? MountBackend.WORKSPACE
      if (KERNEL_BACKENDS.includes(backend)) {
        mountTargets.push([prefix, backend, value.options.mountpoint])
      }
    }
    super(mounts, options)
    this.registry.setNetworkWatch(watchNetwork)
    if (this.registry.network !== null) watchNetwork()
    watch()
    if (mountTargets.length > 0) {
      // Kick off mounts eagerly; await inside fuseReady() / execute() / close()
      // so callers don't need to await the constructor (Python mirrors this).
      //
      // A failed auto-mount (e.g. libfuse absent on the host) degrades to an
      // unmounted but fully usable workspace, mirroring Python: there the mount
      // runs on a daemon thread so its failure never reaches the main process.
      // On Node's single event loop we swallow it here, otherwise the unhandled
      // rejection would terminate the process under Node's default policy.
      const setups = mountTargets.map(([prefix, backend, mountpoint]) =>
        this.addFuseMount(prefix, mountpoint, undefined, backend).then(
          () => undefined,
          (err: unknown) => {
            process.stderr.write(
              `mirage: FUSE auto-mount failed for ${prefix}, continuing without it: ${
                err instanceof Error ? err.message : String(err)
              }\n`,
            )
          },
        ),
      )
      this.fuseSetupPromise = Promise.all(setups).then(() => undefined)
    }
  }

  /**
   * Mount a workspace subtree under FUSE and own its lifecycle. Each mount gets
   * its own FuseManager, so a workspace can expose any number of FUSE subtrees
   * at once. A pinned mountpoint is collision-checked BEFORE mounting, so a
   * clash never leaves a partial kernel mount.
   *
   * A session-bound mount (`sessionId` given) runs every op under that
   * session's mount grants (the kernel-tier primitive: bind-mount the tree
   * into a container and the narrowing travels with it); it is keyed
   * separately so the same prefix can also be exposed unbound.
   */
  addFuseMount(
    prefix: string,
    mountpoint?: string,
    sessionId?: string,
    backend?: MountBackend,
  ): Promise<string> {
    return this.kernelMounts.add(prefix, mountpoint, sessionId, backend)
  }

  removeFuseMount(prefix: string, sessionId?: string): Promise<void> {
    return this.kernelMounts.remove(prefix, sessionId)
  }

  get fuseMountpoints(): Record<string, string> {
    return this.kernelMounts.mountpoints
  }

  get kernelBackends(): Record<string, MountBackend> {
    return this.kernelMounts.backends
  }

  get fuseMountpoint(): string | null {
    return this.kernelMounts.mountpoint
  }

  /** Await the eager per-mount fuse mounts started in the constructor. */
  async fuseReady(): Promise<void> {
    if (this.fuseSetupPromise !== null) {
      await this.fuseSetupPromise
      this.fuseSetupPromise = null
    }
  }

  override shell(
    command: string,
    options: ExecuteOptions & { stream: true },
  ): Promise<ShellExecution>
  override shell(
    command: string,
    options?: ExecuteOptions & { stream?: false },
  ): Promise<ExecuteResult>
  override shell(command: string, options: ExecuteOptions): Promise<ExecuteResult | ShellExecution>
  override async shell(
    command: string,
    options: ExecuteOptions = {},
  ): Promise<ExecuteResult | ShellExecution> {
    await this.fuseReady()
    return super.shell(command, options)
  }

  override async close(): Promise<void> {
    await this.fuseReady()
    await this.kernelMounts.close()
    await super.close()
    if (this.registry.network !== null) await releaseNetwork(this.registry.network)
    for (const rule of this.registry.narrowedNetworks()) await releaseNetwork(rule)
    await releaseNetwork(this.registry.policies)
  }

  // The kernel mounts come down first here too: the core teardown never
  // reaches them, and a mount left up serves a workspace already closed.
  override async delete(): Promise<void> {
    await this.fuseReady()
    await this.kernelMounts.close()
    await super.delete()
    if (this.registry.network !== null) await releaseNetwork(this.registry.network)
    for (const rule of this.registry.narrowedNetworks()) await releaseNetwork(rule)
    await releaseNetwork(this.registry.policies)
  }
}
