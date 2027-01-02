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

import './secrets.ts'

import {
  configToWorkspaceArgs,
  loadProfilePolicy,
  type ConfigHost,
  type StoreBlock,
} from '@struktoai/mirage-core/config'
import { watch } from '@struktoai/mirage-core/io/web/gateway'
import { refuseUnseenAddresses, watchNetwork } from '@struktoai/mirage-core/io/web/network'
import { withinRequest } from '@struktoai/mirage-core/io/web/request'
import { MachineHandle } from '@struktoai/mirage-core/machine/handle'
import { Runtime } from '@struktoai/mirage-core/runtime/base'
import { JsRuntime } from '@struktoai/mirage-core/runtime/js/base'
import { IN_PROCESS, REMOTE } from '@struktoai/mirage-core/runtime/constants'
import { RUNTIME_HINTS, type MachineSpec } from '@struktoai/mirage-core/runtime/table'
import type { VFS } from '@struktoai/mirage-core/vfs/base'
import { VFSConfigError } from '@struktoai/mirage-core/vfs/errors'
import { CONFIG_SCHEMAS } from '@struktoai/mirage-core/vfs/registry'
import type { ShellExecution } from '@struktoai/mirage-core/workspace/shell_execution'
import { savedVfsBuild } from '@struktoai/mirage-core/workspace/snapshot/state'
import {
  generationOf,
  type RecordClient,
  type RecordEntry,
  type RecordFields,
} from '@struktoai/mirage-core/workspace/record/types'
import type { MountSnapshot } from '@struktoai/mirage-core/workspace/snapshot/types'
import type { WorkspaceStateStore } from '@struktoai/mirage-core/workspace/store/base'
import type {
  ExecuteOptions,
  ExecuteResult,
  WorkspaceOptions,
} from '@struktoai/mirage-core/workspace/workspace/types'
import { RAMWorkspaceStateStore } from '@struktoai/mirage-core/workspace/store/ram'
import { Workspace as CoreWorkspace } from '@struktoai/mirage-core/workspace/workspace/workspace'
import '@struktoai/mirage-core/machine/cloudflare_container/handle'
import '@struktoai/mirage-core/mount/fsproto'
import '@struktoai/mirage-core/mount/sftp'
import type { ServerHost } from '@struktoai/mirage-server/routes'
import { waitUntil } from 'cloudflare:workers'
import { DurableSessions, SqlWorkspaceStateStore } from './sql.ts'
import { buildVfs, knownVfsNames } from './vfs/registry.ts'

// What a config naming an engine the node and browser hosts register is told on a Worker.
RUNTIME_HINTS.quickjs =
  "runtime 'quickjs' does not run on Cloudflare Workers: a script that never calls the host " +
  'would hold the isolate'
RUNTIME_HINTS.pyodide =
  "runtime 'pyodide' does not run on Cloudflare Workers: it reaches the workspace only from a " +
  'worker thread, which Workers lack'

/** Refuse QuickJS and Pyodide however a host names them, registered or not. */
function refuseEngines(spec: MachineSpec): void {
  const name =
    spec instanceof JsRuntime
      ? 'quickjs'
      : !(spec instanceof Runtime) &&
          !(spec instanceof MachineHandle) &&
          spec.provider === IN_PROCESS
        ? spec.runtime
        : undefined
  if (name === 'quickjs' || name === 'pyodide') throw new Error(RUNTIME_HINTS[name])
}

/**
 * Refuse a remote Monty server: the Monty build Workers load has no remote
 * client, which only its Node build carries.
 */
function refuseRemoteMonty(spec: MachineSpec): void {
  const remote =
    spec instanceof Runtime
      ? spec.machine?.provider === REMOTE
      : !(spec instanceof MachineHandle) && spec.provider === REMOTE
  if (remote) {
    throw new Error(
      `provider '${REMOTE}' does not run on Cloudflare Workers: Monty's remote client ` +
        'needs the Node or Python SDK',
    )
  }
}

/** Refuse a machine this isolate cannot run. */
function refuseOnWorkers(spec: MachineSpec): void {
  refuseEngines(spec)
  refuseRemoteMonty(spec)
}

export class Workspace extends CoreWorkspace {
  /** A saved mount rebuilds through this package's VFS registry. */
  protected static override async buildSavedVfs(entry: MountSnapshot): Promise<VFS | null> {
    const build = savedVfsBuild(entry, (name) => knownVfsNames().includes(name))
    return build === null ? null : buildVfs(build.name, build.config)
  }

  /** An isolate never sees the address a request reaches. */
  protected override checkNetwork(setting: Parameters<typeof refuseUnseenAddresses>[0]): void {
    refuseUnseenAddresses(setting)
  }

  constructor(
    mounts: ConstructorParameters<typeof CoreWorkspace>[0],
    options: WorkspaceOptions = {},
  ) {
    const machines = options.machines ?? {}
    ;(Array.isArray(machines) ? machines : Object.values(machines)).forEach(refuseOnWorkers)
    super(mounts, options)
    this.codeCells.withinRequest = withinRequest
    const sessions = this.sessionManager.store
    if (sessions instanceof DurableSessions)
      this.registry.storedBacking = (id) => sessions.backing(id)
    if (this.registry.memory !== null && options.store instanceof SqlWorkspaceStateStore)
      this.registry.memory.scratch = options.store.scratch()
    this.registry.setNetworkWatch(watchNetwork)
    if (this.registry.network !== null) watchNetwork()
    watch()
  }

  override addMachine(name: string, spec: MachineSpec): Runtime {
    refuseOnWorkers(spec)
    return super.addMachine(name, spec)
  }

  /** Keep the initiating request's I/O alive when Code Mode yields to a later request. */
  override codeShell(...args: Parameters<CoreWorkspace['codeShell']>): Promise<ShellExecution> {
    const started = super.codeShell(...args)
    // The cell itself consumes output and reports the outcome to its waiter.
    waitUntil(Promise.allSettled([started.then((execution) => execution.wait())]))
    return started
  }

  /**
   * A line runs inside the request that asks for it, or as one of its own
   * when a worker calls the workspace itself, so a socket a backend opened
   * for an earlier request is not reused.
   */
  override shell(
    command: string,
    options: ExecuteOptions & { stream: true },
  ): Promise<ShellExecution>
  override shell(
    command: string,
    options?: ExecuteOptions & { stream?: false },
  ): Promise<ExecuteResult>
  override shell(command: string, options: ExecuteOptions): Promise<ExecuteResult | ShellExecution>
  override shell(
    command: string,
    options: ExecuteOptions = {},
  ): Promise<ExecuteResult | ShellExecution> {
    return withinRequest(() => super.shell(command, options))
  }

  /** A file op runs inside its request, as a line does. */
  override dispatch(
    ...args: Parameters<CoreWorkspace['dispatch']>
  ): ReturnType<CoreWorkspace['dispatch']> {
    return withinRequest(() => super.dispatch(...args))
  }
}

/** A workspace's state lives in memory: the host has no disk and no store client. */
function buildStateStore(block: StoreBlock | null | undefined): WorkspaceStateStore | undefined {
  if (block === null || block === undefined) return undefined
  const groups = [block.namespace, block.logs, block.sessions, block.execution]
  if ((block.type ?? 'ram') !== 'ram' || groups.some((g) => g != null && g.type !== 'ram')) {
    throw new VFSConfigError(
      'a Cloudflare host keeps workspace state in memory; store.type must be ram',
    )
  }
  return new RAMWorkspaceStateStore()
}

function refuse(what: string): never {
  throw new Error(`a Cloudflare host cannot ${what}`)
}

const CONFIG: ConfigHost = {
  buildVfs,
  buildStateStore,
  readScript: (path) => refuse(`read the script file ${path}; inline its source`),
  loadRef: (ref) => Promise.reject(new Error(`a Cloudflare host cannot import ${ref}`)),
  watchNetwork,
  releaseNetwork: () => Promise.resolve(),
}

/**
 * The server's host on Cloudflare Workers: this package's VFS registry,
 * core's config loader, no disk, no kernel mounts, no module loading by
 * reference. Its workspaces keep their state in one store held in memory,
 * so a closed workspace reopens with it while the isolate lives.
 */
export function cloudflareHost(): ServerHost {
  const state = new RAMWorkspaceStateStore()
  const daemon = crypto.randomUUID().replaceAll('-', '')
  return {
    Workspace,
    workspaceArgs: (cfg, connections) => configToWorkspaceArgs(cfg, CONFIG, connections),
    buildVfs,
    vfsSchemas: CONFIG_SCHEMAS,
    loadProfile: (profile) => loadProfilePolicy(profile, CONFIG),
    stateStore: () => state,
    daemonId: () => Promise.resolve(daemon),
    reservedIds: new Set(['', '.', '..']),
    watchNetwork,
    mountKernel: () => Promise.reject(new Error('a Cloudflare host has no kernel mounts')),
  }
}

/**
 * Keyed records held in memory: who owns each workspace id, kept across
 * a close as the Node server keeps them on disk, for the isolate's life.
 */
export class RAMRecordClient implements RecordClient {
  private readonly records = new Map<string, RecordFields>()

  get(name: string): Promise<[RecordFields | null, string]> {
    const fields = this.records.get(name)
    return Promise.resolve([fields === undefined ? null : structuredClone(fields), ''])
  }

  getAll(): Promise<Map<string, RecordEntry>> {
    const entries = new Map<string, RecordEntry>()
    for (const [name, fields] of this.records) entries.set(name, [structuredClone(fields), ''])
    return Promise.resolve(entries)
  }

  put(name: string, fields: RecordFields): Promise<void> {
    this.records.set(name, structuredClone(fields))
    return Promise.resolve()
  }

  putMany(fieldsByName: ReadonlyMap<string, RecordFields>): Promise<void> {
    const entries: [string, RecordFields][] = []
    for (const [name, fields] of fieldsByName) entries.push([name, structuredClone(fields)])
    for (const [name, fields] of entries) this.records.set(name, fields)
    return Promise.resolve()
  }

  casPut(name: string, fields: RecordFields, expectedGeneration: number): Promise<boolean> {
    if (generationOf(this.records.get(name)) !== expectedGeneration) return Promise.resolve(false)
    this.records.set(name, structuredClone(fields))
    return Promise.resolve(true)
  }

  listNames(): Promise<string[]> {
    return Promise.resolve([...this.records.keys()])
  }

  delete(names: readonly string[]): Promise<void> {
    for (const name of names) this.records.delete(name)
    return Promise.resolve()
  }

  clear(): Promise<void> {
    this.records.clear()
    return Promise.resolve()
  }

  close(): Promise<void> {
    return Promise.resolve()
  }
}
