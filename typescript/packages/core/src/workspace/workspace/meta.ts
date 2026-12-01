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

import type {
  MachineMemory,
  MachineOwner,
  MachineOwners,
  MachineStart,
} from '../../machine/types.ts'
import type { LandedFile, LandingMemory, StagedLanding } from '../../cache/staged/types.ts'
import { OwnRead } from '../../cache/types.ts'
import { isRecord } from '../../utils/records.ts'
import { CAS_MAX_RETRIES, generationOf } from '../record/types.ts'
import type { SessionManager } from '../session/manager.ts'
import type { WorkspaceFields, WorkspaceStateStore } from '../store/base.ts'

/**
 * Changes one machine's entries in the record's `machines` and
 * `machine_starts`, in place, answering whether the record needs writing.
 */
type MachineChange = (machines: Map<string, unknown>, starts: Map<string, unknown>) => boolean

/** The process a record entry names; null for a value that is not one. Mirrors Python's `_owner_from`. */
function ownerFrom(value: unknown): MachineOwner | null {
  if (!isRecord(value)) return null
  const { host, pid, started } = value
  if (typeof host !== 'string' || typeof pid !== 'number' || typeof started !== 'number') {
    return null
  }
  return { host, pid, started }
}

/** `owner` as the record keeps it. Mirrors Python's `_owner_entry`. */
function ownerEntry(owner: MachineOwner): Record<string, unknown> {
  return { host: owner.host, pid: owner.pid, started: owner.started }
}

/** The start a record entry keeps; null for an entry that is not one. Mirrors Python's `_start_from`. */
function startFrom(value: unknown): MachineStart | null {
  if (!isRecord(value)) return null
  const { tag, at } = value
  if (typeof tag !== 'string' || typeof at !== 'number') return null
  const owner = ownerFrom(value.owner)
  return owner === null ? null : { tag, owner, at }
}

/** `start` as the record keeps it. Mirrors Python's `_start_entry`. */
function startEntry(start: MachineStart): Record<string, unknown> {
  return { tag: start.tag, owner: ownerEntry(start.owner), at: start.at }
}

/** One file of a landing as the record keeps it. Mirrors Python's `_landed_entry`. */
function landedEntry(file: LandedFile): Record<string, unknown> {
  return {
    path: file.path,
    prefix: file.prefix,
    before: typeof file.before === 'string' ? file.before : null,
    absent: file.before === OwnRead.ABSENT,
    appended: file.appended,
    location: file.location,
    kept: file.kept,
  }
}

/** The landing file a record entry keeps; null for one that is not. Mirrors Python's `_landed_from`. */
function landedFrom(value: unknown): LandedFile | null {
  if (!isRecord(value)) return null
  const { path, prefix, before, location, kept } = value
  if (typeof path !== 'string' || typeof prefix !== 'string') return null
  if (typeof location !== 'string') return null
  if (before !== null && typeof before !== 'string') return null
  if (kept !== null && typeof kept !== 'string') return null
  return {
    path,
    prefix,
    before: value.absent === true ? OwnRead.ABSENT : before,
    appended: value.appended === true,
    location,
    kept,
  }
}

/** The landing a record entry keeps; null for one that is not. Mirrors Python's `_landing_from`. */
function landingFrom(unit: string, value: unknown): StagedLanding | null {
  if (!isRecord(value) || !Array.isArray(value.files)) return null
  const files: LandedFile[] = []
  for (const each of value.files as unknown[]) {
    const file = landedFrom(each)
    if (file === null) return null
    files.push(file)
  }
  return { unit, files }
}

/**
 * The workspace's discovery record: who it is and which session is its
 * default. Mirrors the Python `WorkspaceMeta` in `workspace/meta.py`.
 *
 * A minted default session id is provisional: attaching to a workspace
 * whose record already names one adopts the stored pointer instead.
 */
export class WorkspaceMeta implements MachineMemory, LandingMemory {
  private readonly wsId: string
  private readonly store: WorkspaceStateStore
  private readonly sessions: SessionManager
  private readonly sessionIdExplicit: boolean
  private readonly owners: MachineOwners
  private written = false

  /**
   * @param owners how the host names this process and tells whether the
   *   owner of a start still runs.
   */
  constructor(
    wsId: string,
    store: WorkspaceStateStore,
    sessions: SessionManager,
    sessionIdExplicit: boolean,
    owners: MachineOwners,
  ) {
    this.wsId = wsId
    this.store = store
    this.sessions = sessions
    this.sessionIdExplicit = sessionIdExplicit
    this.owners = owners
  }

  get workspaceId(): string {
    return this.wsId
  }

  /**
   * Write the discovery record once per process. An existing record
   * wins (another process or an earlier run already registered it); a
   * fresh workspace registers itself so siblings pointed at the same
   * store can find its sessions and default session.
   */
  async ensure(): Promise<void> {
    if (this.written) return
    let existing = await this.store.loadMeta(this.wsId)
    if (existing === null) {
      const created = await this.store.casSetMeta(
        this.wsId,
        {
          workspace_id: this.wsId,
          default_session_id: this.sessions.defaultId,
          created_at: Date.now() / 1000,
          generation: 1,
        },
        0,
      )
      if (!created) {
        // Lost the create race: a sibling registered first and its
        // record wins, like any other existing record.
        existing = await this.store.loadMeta(this.wsId)
      }
    }
    if (existing !== null) {
      const stored = existing.default_session_id
      if (!this.sessionIdExplicit && typeof stored === 'string') {
        this.sessions.adoptDefault(stored)
      }
    }
    this.written = true
  }

  /** The machine Mirage started for `name`, from the record's `machines`; null when none. */
  async recall(name: string): Promise<string | null> {
    const machines = (await this.store.loadMeta(this.wsId))?.machines
    const instance = isRecord(machines) ? machines[name] : undefined
    return typeof instance === 'string' ? instance : null
  }

  /**
   * Keep `instance` under the record's `machines` as the machine started for
   * `name`, ending its start under way.
   */
  remember(name: string, instance: string): Promise<void> {
    return this.write((machines, starts) => {
      machines.set(name, instance)
      starts.delete(name)
      return true
    })
  }

  /** Drop the machine kept for `name` from the record's `machines`, and its start under way. */
  forget(name: string): Promise<void> {
    return this.write((machines, starts) => {
      machines.delete(name)
      starts.delete(name)
      return true
    })
  }

  /** Every machine the record's `machines` keeps, by name. */
  async remembered(): Promise<Record<string, string>> {
    const machines = (await this.store.loadMeta(this.wsId))?.machines
    if (!isRecord(machines)) return {}
    return Object.fromEntries(
      Object.entries(machines).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    )
  }

  /** The start of `name` under way, from the record's `machine_starts`; null when none is. */
  async startOf(name: string): Promise<MachineStart | null> {
    const starts = (await this.store.loadMeta(this.wsId))?.machine_starts
    return isRecord(starts) ? startFrom(starts[name]) : null
  }

  /** Every start under way the record's `machine_starts` keeps, by name. */
  async machineStarts(): Promise<Record<string, MachineStart>> {
    const starts = (await this.store.loadMeta(this.wsId))?.machine_starts
    if (!isRecord(starts)) return {}
    // Own keys alone: assigning a machine named `__proto__` into `{}` would
    // set its prototype and drop the start.
    return Object.fromEntries(
      Object.entries(starts).flatMap(([name, value]) => {
        const start = startFrom(value)
        return start === null ? [] : [[name, start] as const]
      }),
    )
  }

  /**
   * Keep `start` under the record's `machine_starts` unless a start of
   * `name` already is, answering the one kept; null, and nothing kept, when
   * `machines` already keeps a machine for `name`, as another build may have
   * kept since this one looked.
   */
  async beginStart(name: string, start: MachineStart): Promise<MachineStart | null> {
    let held: MachineStart | null = start
    await this.write((machines, starts) => {
      if (typeof machines.get(name) === 'string') {
        held = null
        return false
      }
      const current = startFrom(starts.get(name))
      held = current ?? start
      if (current !== null) return false
      starts.set(name, startEntry(start))
      return true
    })
    return held
  }

  /**
   * Keep `instance`, the machine the start tagged `tag` made, under
   * `machines`, ending that start; whether it is kept now. A start with
   * another tag stays, and nothing is written for it.
   */
  async adopt(name: string, tag: string, instance: string): Promise<boolean> {
    let kept = false
    await this.write((machines, starts) => {
      if (startFrom(starts.get(name))?.tag !== tag) {
        kept = machines.get(name) === instance
        return false
      }
      kept = true
      machines.set(name, instance)
      starts.delete(name)
      return true
    })
    return kept
  }

  /**
   * Keep the start of `name` tagged `tag` for a later build to find its
   * machine by, but owned by no process: the attempt that kept it ended
   * without knowing whether it made a machine, so a later build waits it out
   * for `MACHINE_START_HOLD_SECONDS` from when it was kept, then starts its
   * own. A start with another tag stays as it is.
   */
  releaseStart(name: string, tag: string): Promise<void> {
    return this.write((_machines, starts) => {
      const current = startFrom(starts.get(name))
      if (current?.tag !== tag) return false
      starts.set(name, startEntry({ tag, owner: { host: '', pid: 0, started: 0 }, at: current.at }))
      return true
    })
  }

  /** Drop the start of `name` tagged `tag`, which made no machine; a start with another tag stays. */
  endStart(name: string, tag: string): Promise<void> {
    return this.write((_machines, starts) => {
      if (startFrom(starts.get(name))?.tag !== tag) return false
      starts.delete(name)
      return true
    })
  }

  /** This process, as a start it keeps names its owner. */
  owner(): Promise<MachineOwner> {
    return this.owners.owner()
  }

  /** Whether `owner` still runs; null when this host cannot tell. */
  ownerRuns(owner: MachineOwner): Promise<boolean | null> {
    return this.owners.ownerRuns(owner)
  }

  /**
   * Whether the record outlives the process, so a landing recorded in it is
   * found again after a crash.
   */
  get keepsLandings(): boolean {
    return this.store.metaOutlivesProcess
  }

  /**
   * Record `landing` under the record's `staged_landings`, with this process
   * as its owner, until `endLanding` forgets it.
   */
  async beginLanding(landing: StagedLanding): Promise<void> {
    const entry = {
      owner: ownerEntry(await this.owner()),
      at: Date.now() / 1000,
      files: landing.files.map(landedEntry),
    }
    await this.update((fields) => {
      const kept = isRecord(fields.staged_landings) ? fields.staged_landings : {}
      fields.staged_landings = { ...kept, [landing.unit]: entry }
      return true
    })
  }

  /** Forget the landing `unit`; nothing is written when the record does not keep it. */
  endLanding(unit: string): Promise<void> {
    return this.update((fields) => {
      const kept = fields.staged_landings
      if (!isRecord(kept) || !Object.hasOwn(kept, unit)) return false
      fields.staged_landings = Object.fromEntries(
        Object.entries(kept).filter(([key]) => key !== unit),
      )
      return true
    })
  }

  /**
   * Take the landing `unit` over from the lapsed process that recorded it, so
   * one start alone finishes it: the record names this process as its owner,
   * compare-and-set. False when its owner still runs, another start took it
   * first, or it is gone. Mirrors Python's `claim_landing`.
   */
  async claimLanding(unit: string): Promise<boolean> {
    const record = await this.store.loadMeta(this.wsId)
    const kept = record?.staged_landings
    const value = isRecord(kept) ? kept[unit] : undefined
    if (!isRecord(value)) return false
    const lapsed = JSON.stringify(value.owner)
    const owner = ownerFrom(value.owner)
    if (owner === null || (await this.ownerRuns(owner)) !== false) return false
    const mine = ownerEntry(await this.owner())
    let claimed = false
    await this.update((fields) => {
      const landings = fields.staged_landings
      const entry = isRecord(landings) ? landings[unit] : undefined
      claimed = isRecord(landings) && isRecord(entry) && JSON.stringify(entry.owner) === lapsed
      if (!claimed || !isRecord(landings) || !isRecord(entry)) return false
      fields.staged_landings = { ...landings, [unit]: { ...entry, owner: mine } }
      return true
    })
    return claimed
  }

  /**
   * The landings the record keeps whose owner no longer runs: those a crash
   * cut off. One whose owner this host cannot see (another host's process)
   * is left to that host.
   */
  async lapsedLandings(): Promise<StagedLanding[]> {
    const record = await this.store.loadMeta(this.wsId)
    const kept = record?.staged_landings
    if (!isRecord(kept)) return []
    const lapsed: StagedLanding[] = []
    for (const [unit, value] of Object.entries(kept)) {
      const landing = landingFrom(unit, value)
      const owner = isRecord(value) ? ownerFrom(value.owner) : null
      if (landing === null || owner === null) continue
      if ((await this.ownerRuns(owner)) === false) lapsed.push(landing)
    }
    return lapsed
  }

  /**
   * Apply `change` to the record's `machines` and `machine_starts` as they
   * are now, compare-and-set, so machines started at once each land.
   */
  private write(change: MachineChange): Promise<void> {
    return this.update((fields) => {
      const machines = new Map(Object.entries(isRecord(fields.machines) ? fields.machines : {}))
      const starts = new Map(
        Object.entries(isRecord(fields.machine_starts) ? fields.machine_starts : {}),
      )
      if (!change(machines, starts)) return false
      fields.machines = Object.fromEntries(machines)
      fields.machine_starts = Object.fromEntries(starts)
      return true
    })
  }

  /**
   * Apply `change` to a copy of the record's fields as they are now,
   * compare-and-set; it answers whether they need writing and is asked again
   * on a conflict. Writes the record, as `ensure` would, when there is none
   * yet; a change that needs no write writes none. Mirrors Python's
   * `_update`.
   */
  private async update(change: (fields: WorkspaceFields) => boolean): Promise<void> {
    for (let attempt = 0; attempt < CAS_MAX_RETRIES; attempt++) {
      const existing = await this.store.loadMeta(this.wsId)
      const fields: WorkspaceFields =
        existing !== null
          ? { ...existing }
          : {
              workspace_id: this.wsId,
              default_session_id: this.sessions.defaultId,
              created_at: Date.now() / 1000,
            }
      if (!change(fields)) return
      const expected = generationOf(existing)
      fields.generation = expected + 1
      if (await this.store.casSetMeta(this.wsId, fields, expected)) return
    }
    throw new Error(`workspace ${this.wsId} meta kept conflicting with another writer`)
  }

  /**
   * Snapshot restore: adopt the snapshot's default session identity and
   * point the discovery record at it.
   */
  async adoptDefault(sessionId: string): Promise<void> {
    this.sessions.adoptDefault(sessionId)
    await this.store.replaceMeta(this.wsId, {
      workspace_id: this.wsId,
      default_session_id: sessionId,
    })
    this.written = true
  }
}
