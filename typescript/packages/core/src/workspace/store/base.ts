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

import type { ObserverStore } from '../../observe/store.ts'
import type { NamespaceStore } from '../mount/namespace/store.ts'
import type { ExecutionStore } from '../../execution/base.ts'
import { CAS_MAX_RETRIES, generationOf } from '../record/types.ts'

// One workspace's metadata record: the JSON-able discovery payload
// (workspace_id, default_session_id, created_at, generation). This is
// what another process reads to find a workspace's sessions and its
// default session before binding to it.
export type WorkspaceFields = Record<string, unknown>

export interface WorkspaceStateStoreOverrides {
  namespace?: WorkspaceStateStore
  logs?: WorkspaceStateStore
  sessions?: WorkspaceStateStore
  execution?: WorkspaceStateStore
}

/**
 * Provider for a workspace's whole control-plane state.
 *
 * One store, five planes, each scoped by workspace id: namespace nodes
 * (symlinks, attribute overlays), observer events (command history),
 * the session table (mount grants, cwd, env), the workspace metadata
 * record (discovery: which sessions exist, which is the default), and
 * the execution plane (each session's job list, each job's console, the
 * workspace's lease and the processes run there). Handing two processes
 * the same store config plus a workspace id gives them the same workspace
 * state, which is the seam that lets a kernel tier bind a session-bound
 * mountpoint created by another daemon, and lets any of them list, wait
 * on and kill a session's jobs; the one holding the lease runs them.
 *
 * The node table and the session table are two NamespaceStores, the
 * observer keeps its ObserverStore and the execution plane its
 * ExecutionStore; this provider only unifies their construction,
 * connection, and key scoping. Per-group overrides (`namespace`, `logs`,
 * `sessions`, `execution`) redirect a plane group to a different provider
 * (e.g. large command logs elsewhere while everything else stays on Redis). Sessions and
 * metadata form one inseparable group: the default-session pointer in
 * the metadata must never live on a different server than the session
 * table it points into.
 */
export abstract class WorkspaceStateStore {
  /** Whether what the store holds outlives the process, so a restart after a crash still finds it. */
  readonly outlivesProcess: boolean = true
  private readonly namespaceOverride: WorkspaceStateStore | null
  private readonly logsOverride: WorkspaceStateStore | null
  private readonly sessionsOverride: WorkspaceStateStore | null
  private readonly executionOverride: WorkspaceStateStore | null

  constructor(overrides: WorkspaceStateStoreOverrides = {}) {
    this.namespaceOverride = overrides.namespace ?? null
    this.logsOverride = overrides.logs ?? null
    this.sessionsOverride = overrides.sessions ?? null
    this.executionOverride = overrides.execution ?? null
  }

  /** The namespace plane (nodes) for one workspace. */
  namespace(workspaceId: string): NamespaceStore {
    return (this.namespaceOverride ?? this).makeNamespace(workspaceId)
  }

  /** The observer plane (history events) for one workspace. */
  observer(workspaceId: string): ObserverStore {
    return (this.logsOverride ?? this).makeObserver(workspaceId)
  }

  /** The session table for one workspace. */
  sessions(workspaceId: string): NamespaceStore {
    return (this.sessionsOverride ?? this).makeSessions(workspaceId)
  }

  /**
   * The execution plane (job lists, consoles, the lease, process records)
   * for one workspace.
   */
  execution(workspaceId: string): ExecutionStore {
    return (this.executionOverride ?? this).makeExecution(workspaceId)
  }

  /**
   * Whether the metadata record outlives the process: the store the
   * sessions group lives on decides.
   */
  get metaOutlivesProcess(): boolean {
    return (this.sessionsOverride ?? this).outlivesProcess
  }

  /** Read one workspace's metadata record; null when never written. */
  loadMeta(workspaceId: string): Promise<WorkspaceFields | null> {
    return (this.sessionsOverride ?? this).readMeta(workspaceId)
  }

  /**
   * Write the metadata record iff its stored generation matches.
   *
   * Same optimistic-concurrency contract as NamespaceStore.casSet: a
   * missing record (and a legacy record without the field) counts as
   * generation 0, so create-if-absent is `expectedGeneration = 0`.
   * Resolves true when the write landed, false on conflict.
   */
  casSetMeta(
    workspaceId: string,
    fields: WorkspaceFields,
    expectedGeneration: number,
  ): Promise<boolean> {
    return (this.sessionsOverride ?? this).casWriteMeta(workspaceId, fields, expectedGeneration)
  }

  /**
   * CAS-write `fields` over the stored record, retrying on conflict.
   *
   * Ours-wins content (snapshot restore semantics): each attempt
   * merges `fields` over the stored record, preserves the stored
   * `created_at`, bumps the generation, and retries when another
   * writer got there first. Resolves with the record as written.
   */
  async replaceMeta(workspaceId: string, fields: WorkspaceFields): Promise<WorkspaceFields> {
    for (let attempt = 0; attempt < CAS_MAX_RETRIES; attempt++) {
      const existing = await this.loadMeta(workspaceId)
      const stored = existing ?? {}
      const expected = generationOf(existing)
      const merged = {
        ...stored,
        ...fields,
        created_at: stored.created_at ?? Date.now() / 1000,
        generation: expected + 1,
      }
      if (await this.casSetMeta(workspaceId, merged, expected)) return merged
    }
    throw new Error(`workspace ${workspaceId} meta kept conflicting with another writer`)
  }

  /**
   * Delete everything this store holds for one workspace.
   *
   * Deleting a workspace calls this and closing one does not, which is
   * what lets a daemon's workspaces survive a restart. Each plane is
   * cleared through its own store, then every provider involved forgets
   * the workspace (its metadata record and the handles it keeps for the
   * id), so a workspace created later under the same id starts empty.
   */
  async drop(workspaceId: string): Promise<void> {
    await this.namespace(workspaceId).clear()
    await this.observer(workspaceId).clear()
    await this.sessions(workspaceId).clear()
    await this.execution(workspaceId).clear()
    const providers = new Set<WorkspaceStateStore>([this])
    for (const override of this.overrides()) providers.add(override)
    for (const provider of providers) await provider.forgetSelf(workspaceId)
  }

  /** Release connections held by this provider and its overrides. */
  async close(): Promise<void> {
    for (const override of this.overrides()) await override.close()
    await this.closeSelf()
  }

  private overrides(): WorkspaceStateStore[] {
    return [
      this.namespaceOverride,
      this.logsOverride,
      this.sessionsOverride,
      this.executionOverride,
    ].filter((override) => override !== null)
  }

  protected abstract makeNamespace(workspaceId: string): NamespaceStore
  protected abstract makeObserver(workspaceId: string): ObserverStore
  protected abstract makeSessions(workspaceId: string): NamespaceStore
  protected abstract makeExecution(workspaceId: string): ExecutionStore
  protected abstract readMeta(workspaceId: string): Promise<WorkspaceFields | null>
  protected abstract casWriteMeta(
    workspaceId: string,
    fields: WorkspaceFields,
    expectedGeneration: number,
  ): Promise<boolean>
  protected abstract forgetSelf(workspaceId: string): Promise<void>
  protected abstract closeSelf(): Promise<void>
}
