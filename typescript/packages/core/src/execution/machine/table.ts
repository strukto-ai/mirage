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

import type { MachineHandle } from '../../machine/handle.ts'
import type { MachineMemory } from '../../machine/types.ts'
import { buildMachine } from '../../machine/registry.ts'
import { MAX_PROCESSES } from '../process/constants.ts'
import { CONTINUE_SIGNALS, STOP_SIGNALS } from '../../shell/constants.ts'
import type { ProcessHandle } from '../process/handle.ts'
import type { ProcessTable } from '../process/table.ts'
import type { Process } from '../process/types.ts'
import { MachineName, ProcessId, type MachinePid, type MachineResources } from '../types.ts'
import type { RecordFields } from '../../workspace/record/types.ts'
import type { Machine, MachineFinding, MachineProcess, MachineState } from './types.ts'

/** Scans the host programs' process groups, given each program's pid and tag. */
export type HostStatus = (
  groups: ReadonlyMap<number, readonly [string, number]>,
) => Promise<MachineProcess[]>

/** Sends a signal to a host process. */
export type HostSignal = (target: MachinePid, signum: number) => Promise<boolean>
export type HostStop = (
  target: MachinePid,
  seenAt: number | null,
  signum: number,
) => Promise<boolean>

/** Reads what the host holds, given its id and whether to sample its processors. */
export type HostResources = (machine: string, cpu: boolean) => Promise<MachineResources>

// The table that holds each machine handle, so a second workspace cannot
// take, and close, a handle another one runs on; a table's close lets go.
const HOLDERS = new WeakMap<MachineHandle, MachineTable>()

/**
 * The machines one workspace runs programs on, each one's handle under the
 * name `machines:` gives it. The workspace's own host is not among them:
 * what runs there needs no handle to reach it. It also keeps the processes
 * scans found (`scan`): the ones a run started there besides its program,
 * each a process of the workspace's table while scans still see it.
 * Mirrors Python's `MachineTable`.
 *
 * Throws:
 *   Error: an entry no provider builds.
 */
export class MachineTable {
  private readonly byName = new Map<string, MachineHandle>()
  // The processes scans found, by machine, pid and start, each with what
  // ends it once a scan no longer sees it and the tag of the run that
  // started it.
  private readonly found = new Map<
    string,
    { machine: string; handle: ProcessHandle; end: (code: number) => void; tag: string }
  >()
  // The runs whose program has ended that a scan has looked at since, by
  // tag; one not yet looked at is scanned once more for what it left
  // running.
  private scannedAfterEnd = new Set<string>()
  // One scan at a time, so an older answer never lands after a newer one
  // and ends what the newer one found.
  private scanning: Promise<unknown> = Promise.resolve()
  // The scans a run's end asked for (`ended`), and the machines whose scan
  // has not begun yet, which a later end joins.
  private readonly afterRuns = new Set<Promise<void>>()
  private readonly owed = new Set<string>()
  private closing = false
  // One signal at a time on each machine, in the order they were asked
  // for, so a parent hears it before its children.
  private readonly signaling = new Map<string, Promise<void>>()

  /**
   * @param machines each machine's handle or its config entry, by name.
   * @param scanHost scans the host programs' process groups; null leaves
   *   the host unscanned.
   * @param signalHost sends a signal to a host process; null sends none.
   * @param stopHost stops a host program a lapsed workspace left; null
   *   reaches none.
   * @param hostResources reads what the host holds; null reads nothing.
   * @param host the host Mirage runs on, which every `host` machine is;
   *   null for a table that knows none.
   */
  constructor(
    machines: Record<string, MachineHandle | Record<string, unknown>> = {},
    private readonly scanHost: HostStatus | null = null,
    private readonly signalHost: HostSignal | null = null,
    private readonly stopHost: HostStop | null = null,
    private readonly hostResources: HostResources | null = null,
    private readonly host: MachineName | null = null,
  ) {
    for (const [name, spec] of Object.entries(machines)) {
      const handle = buildMachine(name, spec)
      if (HOLDERS.has(handle)) throw new Error(`machine '${name}' is already in another workspace`)
      this.byName.set(name, handle)
    }
  }

  /**
   * Hold every handle for this table's workspace, once it is built: a
   * workspace that failed to build holds none, and another cannot take
   * one until `close`.
   */
  holdHandles(): void {
    for (const handle of this.byName.values()) HOLDERS.set(handle, this)
  }

  /** Every machine's name, in the order `machines:` lists them. */
  names(): string[] {
    return [...this.byName.keys()]
  }

  /** Every machine's handle, in the order `machines:` lists them. */
  handles(): MachineHandle[] {
    return [...this.byName.values()]
  }

  /**
   * The handle of the machine `name` names.
   *
   * Throws:
   *   Error: the workspace has no such machine.
   */
  get(name: string): MachineHandle {
    const handle = this.byName.get(name)
    if (handle === undefined) {
      const known = this.names()
        .map((n) => `'${n}'`)
        .join(', ')
      throw new Error(`unknown machine: '${name}' (workspace machines: ${known || 'none'})`)
    }
    return handle
  }

  /**
   * The handle whose id is `machine`, written `docker:tools`.
   *
   * @param machine a machine name as a process record names it.
   */
  async resources(machine: string, cpu: boolean): Promise<MachineResources> {
    const handle = this.byId(machine)
    if (handle !== null) return handle.resources(cpu)
    if (this.hostResources === null) throw new Error(`unknown machine: '${machine}'`)
    return this.hostResources(machine, cpu)
  }

  /**
   * Whether one machine is asleep (`MachineHandle.sleepState`), told without
   * reaching it; the host never is. Mirrors Python's `MachineTable.asleep`.
   */
  async asleep(machine: string): Promise<boolean> {
    const handle = this.byId(machine)
    return handle !== null && (await handle.sleepState()) === 'asleep'
  }

  byId(machine: string): MachineHandle | null {
    return this.handles().find((h) => h.machine.toString() === machine) ?? null
  }

  /**
   * What `machine`'s provider calls it (`MachineHandle.instance`): the
   * host's own name for a host machine, its name for another one the table
   * holds no handle of. Mirrors Python's `MachineTable.instance`.
   */
  instance(machine: MachineName): string {
    const handle = this.byId(machine.toString())
    if (handle !== null) return handle.instance
    if (this.host !== null && machine.provider === this.host.provider) return this.host.name
    return machine.name
  }

  /**
   * Check every machine at once, or the one `machine` names (its id,
   * `docker:tools`), and answer what each check found, stamped by the
   * workspace's clock when its check ends. Mirrors Python's
   * `MachineTable.check`.
   */
  async check(now: () => number, machine?: string): Promise<Machine[]> {
    const handles = this.handles().filter(
      (h) => machine === undefined || h.machine.toString() === machine,
    )
    return Promise.all(handles.map((h) => check(h, now)))
  }

  /**
   * Run the doctor on every machine at once, or on the one `machine` names,
   * each machine's findings in turn (`MachineHandle.doctor`). Mirrors
   * Python's `MachineTable.doctor`.
   *
   * @param machine only the machine with this id, written `docker:tools`;
   *   undefined for every one.
   */
  async doctor(machine?: string): Promise<MachineFinding[]> {
    const handles = this.handles().filter(
      (h) => machine === undefined || h.machine.toString() === machine,
    )
    return (await Promise.all(handles.map((h) => h.doctor()))).flat()
  }

  /**
   * Bring `processes` in step with what each machine runs now. A machine is
   * scanned while a run executes there or a process an earlier scan found
   * there still shows, and after a run there ends until a scan of it
   * answers, the host likewise. An asleep machine (`MachineHandle.sleepState`)
   * is left alone unless a run executes there or `wake` is given: its
   * processes stay as last scanned, and so does what it still owes a scan.
   * A run's first process is the Mirage process the run is, when
   * that process is the program (it has a runtime) and still runs, and its
   * machine pid is recorded. Every other process the run started joins the
   * table as a process of its own, with no runtime, under the process whose
   * machine pid is its parent's, else under the run's while it runs, else at
   * the top, and leaves it once a scan no longer sees it. A machine that does
   * not answer keeps what it showed. Mirrors Python's `MachineTable.scan`.
   *
   * @param processes the workspace's processes.
   * @param workspace the workspace's id, which each run's tag starts with.
   * @param machines only these machines, by id as `ps` shows them; null for every one.
   * @param wake scan the machines asked for even when asleep, as a line that names them does.
   * @returns the machines left alone as asleep, by id.
   */
  scan(
    processes: ProcessTable,
    workspace: string,
    machines: ReadonlySet<string> | null = null,
    wake = false,
  ): Promise<ReadonlySet<string>> {
    const run = this.scanning.then(() => this.scanMachines(processes, workspace, machines, wake))
    this.scanning = run.catch((error: unknown) => {
      console.debug('scan failed:', error)
    })
    return run
  }

  private async scanMachines(
    processes: ProcessTable,
    workspace: string,
    machines: ReadonlySet<string> | null,
    wake: boolean,
  ): Promise<ReadonlySet<string>> {
    const live = new Map(processes.live().map((handle) => [handle.record.id.toString(), handle]))
    const host = processes.machine.toString()
    const runs = new Map(
      processes
        .records()
        .filter((record) => record.program)
        .map((record) => [record.id.toString(), record]),
    )
    const ended = new Set([...runs.keys()].filter((tag) => !live.has(tag)))
    const unscanned = new Set([...ended].filter((tag) => !this.scannedAfterEnd.has(tag)))
    const stillScanned = new Set([...this.scannedAfterEnd].filter((tag) => ended.has(tag)))
    const foundTags = new Set([...this.found.values()].map((entry) => entry.tag))
    const machinesToScan = new Set([...this.found.values()].map((entry) => entry.machine))
    for (const tag of unscanned) {
      const machine = runs.get(tag)?.machine
      if (machine !== undefined && reached(processes, machine).toString() !== host)
        machinesToScan.add(machine.toString())
    }
    const roots = new Map<string, Map<number, readonly [string, number]>>()
    for (const [tag, record] of runs) {
      const pid = record.machinePid
      if (pid === null || !(live.has(tag) || unscanned.has(tag) || foundTags.has(tag))) continue
      const machine = reached(processes, record.machine).toString()
      const group = roots.get(machine) ?? new Map<number, readonly [string, number]>()
      group.set(pid.pid, [tag, pid.started])
      roots.set(machine, group)
    }
    const reachedNames = new Set(
      [...(machines ?? [])].map((m) => reached(processes, MachineName.parse(m)).toString()),
    )
    const due = this.handles().filter(
      (handle) => handle.executing || machinesToScan.has(handle.machine.toString()),
    )
    const held = new Set(
      due
        .map((handle) => handle.machine.toString())
        .filter((machine) => machines !== null && !machines.has(machine)),
    )
    const asleep = wake
      ? new Set<string>()
      : await asleepOf(
          due.filter((handle) => !handle.executing && !held.has(handle.machine.toString())),
        )
    for (const machine of asleep) held.add(machine)
    const scans: [MachineName, Promise<MachineProcess[]>][] = due
      .filter((handle) => !held.has(handle.machine.toString()))
      .map((handle) => [
        handle.machine,
        handle.status(workspace, roots.get(handle.machine.toString())),
      ])
    if (this.scanHost !== null) {
      const groups = roots.get(host) ?? new Map<number, readonly [string, number]>()
      if (groups.size > 0 || machinesToScan.has(host)) {
        if (machines === null || reachedNames.has(host))
          scans.push([processes.machine, this.scanHost(groups)])
        else held.add(host)
      }
    }
    const found = await Promise.allSettled(scans.map(([, scan]) => scan))
    // The machines that still owe a scan: those left alone, and those that
    // did not answer.
    const unanswered = new Set(held)
    const finishing: ProcessHandle[] = []
    found.forEach((rows, at) => {
      const machine = scans[at]?.[0]
      if (machine === undefined) return
      if (rows.status === 'rejected') {
        console.debug(`${machine.toString()}: scan failed:`, rows.reason)
        unanswered.add(machine.toString())
        return
      }
      finishing.push(...this.applyScan(processes, machine, rows.value, live, runs))
    })
    for (const tag of unscanned) {
      const machine = runs.get(tag)?.machine
      if (machine === undefined || !unanswered.has(reached(processes, machine).toString()))
        stillScanned.add(tag)
    }
    this.scannedAfterEnd = stillScanned
    await Promise.allSettled(finishing.map((handle) => handle.task))
    return asleep
  }

  /**
   * Scan the machine a run's program ended on once more, soon, in the
   * background: it is awake now, and may fall asleep before the next `ps`
   * asks, which would then show nothing of what the run left running there.
   * Only a machine that can fall asleep (`MachineHandle.maySleep`) and that
   * the run reached is asked; the next scan finds the rest. Runs that end
   * before the scan begins share it. Mirrors Python's `MachineTable.ended`.
   *
   * @param processes the workspace's processes.
   * @param workspace the workspace's id.
   * @param record the process that ended.
   */
  ended(processes: ProcessTable, workspace: string, record: Process): void {
    if (this.closing || !record.program) return
    const handle = this.byId(record.machine.toString())
    if (handle?.maySleep !== true || !handle.isConnected) return
    const machine = handle.machine.toString()
    if (this.owed.has(machine)) return
    this.owed.add(machine)
    const task = Promise.resolve()
      .then(async () => {
        this.owed.delete(machine)
        await this.scan(processes, workspace, new Set([machine]))
      })
      .catch((error: unknown) => {
        console.debug(`${machine}: scan after a run failed:`, error)
      })
      .finally(() => this.afterRuns.delete(task))
    this.afterRuns.add(task)
  }

  /**
   * Send a signal to a process that is a program on a machine, or one a scan
   * found, as `kill` sent it: what it does with it is its own, and it ends
   * when it exits. A program no scan has placed yet is the first process its
   * run's tag marks. One its machine no longer shows (it has not started
   * yet, or just exited) is stopped by Mirage instead, unless the signal is
   * one a process takes and goes on (WINCH, CONT, a stop). Answers whether it
   * ran, once sent; null for a process Mirage stops itself. Mirrors Python's
   * `MachineTable.send`.
   *
   * @param processes the workspace's processes.
   * @param handle the process.
   * @param signum the signal.
   */
  send(processes: ProcessTable, handle: ProcessHandle, signum: number): Promise<boolean> | null {
    const record = handle.record
    if (record.state !== 'running') return null
    const target = record.machinePid
    const machine = reached(processes, record.machine)
    if (machine.toString() === processes.machine.toString()) {
      if (this.signalHost === null || target === null || target.exited != null) return null
    } else if (this.byId(machine.toString()) === null || (target === null && !record.program))
      return null
    return this.deliverSignal(handle, machine, target ?? record.id.toString(), signum)
  }

  /**
   * Send `signum` as `send` does, once. A process a scan found stays when
   * its machine does not answer, for the next scan to settle; only one the
   * machine no longer shows leaves.
   */
  private async deliverSignal(
    handle: ProcessHandle,
    machine: MachineName,
    target: string | MachinePid,
    signum: number,
  ): Promise<boolean> {
    let sent: boolean
    try {
      sent = await this.signalOn(machine, target, signum)
    } catch (error) {
      console.debug(`${machine.toString()}: signal ${String(signum)} not sent:`, error)
      if (!handle.record.program) return false
      sent = false
    }
    if (sent) {
      handle.programSignaled(signum)
      return true
    }
    if (!handle.record.program) {
      this.endFound(handle)
      return false
    }
    if (CONTINUE_SIGNALS.has(signum) || STOP_SIGNALS.has(signum)) return true
    return handle.terminate(signum, handle.record.parent !== null)
  }

  /**
   * Stop the program a lapsed workspace's process ran past the workspace: a
   * host program by its pid when it ran on this host, a machine's run through
   * the machine it ran on, by its process's tag. Answers true once this
   * workspace reached the program and it was stopped; false leaves it to a
   * workspace that reaches its own. Mirrors Python's `MachineTable.stop`.
   *
   * @param processes this workspace's table.
   * @param record the process, as its workspace published it.
   * @param signum the first signal.
   */
  async stop(processes: ProcessTable, record: RecordFields, signum: number): Promise<boolean> {
    const { machine, pid } = record
    const found = record.machine_pid as MachinePid | null | undefined
    const seen = record.seen_at
    if (typeof pid !== 'number') return false
    const host = processes.machine
    if (
      typeof machine === 'string' &&
      machine.startsWith(`${host.provider}:`) &&
      record.machine_instance === host.name &&
      found != null
    ) {
      if (this.stopHost === null) return false
      return this.stopHost(found, typeof seen === 'number' ? seen : null, signum)
    }
    const handle = typeof machine === 'string' ? this.byId(machine) : null
    if (handle === null) return false
    return handle.stop(new ProcessId(processes.workspaceId, pid).toString(), signum, found ?? null)
  }

  /** Send `signum` to one process on `machine`. */
  private signalOn(
    machine: MachineName,
    target: string | MachinePid,
    signum: number,
  ): Promise<boolean> {
    const key = machine.toString()
    const sent = (this.signaling.get(key) ?? Promise.resolve()).then(() => {
      const handle = this.byId(key)
      if (handle !== null) return handle.signal(target, signum)
      if (this.signalHost === null || typeof target === 'string') return false
      return this.signalHost(target, signum)
    })
    this.signaling.set(
      key,
      sent.then(
        () => undefined,
        (error: unknown) => {
          console.debug(`${key}: signal ${String(signum)} failed:`, error)
        },
      ),
    )
    return sent
  }

  /**
   * Bring the table in step with one machine's scan. A run of another
   * machine entry is left out: two entries that reach one machine both see
   * its processes, which are the other run's.
   */
  private applyScan(
    processes: ProcessTable,
    machine: MachineName,
    rows: readonly MachineProcess[],
    live: ReadonlyMap<string, ProcessHandle>,
    runs: ReadonlyMap<string, Process>,
  ): ProcessHandle[] {
    const seen = new Set<string>()
    const tagged = new Map<string, MachineProcess[]>()
    for (const row of rows) tagged.set(row.tag, [...(tagged.get(row.tag) ?? []), row])
    for (const [tag, run] of tagged) {
      const handle = live.get(tag) ?? null
      const owner = handle?.record ?? runs.get(tag) ?? null
      if (owner !== null && reached(processes, owner.machine).toString() !== machine.toString())
        continue
      const pids = new Set(run.map((row) => row.pid))
      const placed = new Map<number, number>()
      if (
        handle !== null &&
        handle.record.program &&
        reached(processes, handle.record.machine).toString() === machine.toString()
      ) {
        const known = handle.record.machinePid
        const root = programRow(run, pids, known)
        if (root !== null) {
          handle.showState(root.state ?? 'R')
          handle.showUsage(root.usage ?? null)
          placed.set(root.pid, handle.record.id.pid)
          if (known?.pid !== root.pid)
            handle.setMachinePid({ pid: root.pid, started: root.started, exited: null })
        }
      }
      let waiting = run.filter((row) => !placed.has(row.pid))
      while (waiting.length > 0) {
        const left = new Set(waiting.map((row) => row.pid))
        const ready = waiting.filter((row) => !left.has(row.ppid))
        const batch = ready.length > 0 ? ready : waiting
        for (const row of batch) {
          const parent = placed.get(row.ppid) ?? handle?.record.id.pid ?? null
          const found = this.placeFound(processes, machine, row, parent, owner)
          if (found !== null) {
            found.showState(row.state ?? 'R')
            found.showUsage(row.usage ?? null)
            placed.set(row.pid, found.record.id.pid)
            seen.add(foundKey(machine, row))
          }
        }
        waiting = waiting.filter((row) => !batch.includes(row))
      }
    }
    const finishing: ProcessHandle[] = []
    for (const [key, entry] of [...this.found]) {
      if (entry.machine !== machine.toString() || seen.has(key)) continue
      this.found.delete(key)
      entry.end(0)
      finishing.push(entry.handle)
    }
    return finishing
  }

  /**
   * The process a scan found `row` to be: the one an earlier scan placed,
   * else a new one under `parent` (at the top for null), in its run's
   * session. `owner` is the process its run is, ended or not; null for a
   * run the table no longer keeps. A run whose session was closed or
   * re-profiled since places nothing.
   */
  private placeFound(
    processes: ProcessTable,
    machine: MachineName,
    row: MachineProcess,
    parent: number | null,
    owner: Process | null,
  ): ProcessHandle | null {
    const key = foundKey(machine, row)
    const known = this.found.get(key)
    if (known?.handle.record.state === 'running') return known.handle
    if (owner === null || !processes.current(owner)) return null
    const session = owner.sessionId
    const placed = processes
      .live()
      .filter(
        (p) => p.record.sessionId === session && !p.record.program && p.record.machinePid !== null,
      ).length
    if (placed >= MAX_PROCESSES) {
      console.debug(
        `${machine.toString()}: process ${String(row.pid)} not placed: session ${session} holds ${String(placed)} found`,
      )
      return null
    }
    const target: MachinePid = { pid: row.pid, started: row.started, exited: null }
    let end: (code: number) => void = () => undefined
    const ended = new Promise<number>((resolve) => {
      end = resolve
    })
    let handle: ProcessHandle | null = null
    try {
      handle = processes.start({
        sessionId: owner.sessionId,
        command: row.args,
        cwd: owner.cwd,
        run: () => ended,
        cancel: () => {
          const signum = handle?.signal ?? 15
          void this.stopFound(machine, target, signum).finally(() => {
            end(128 + signum)
          })
        },
        parent,
        line: owner.line,
        machine: owner.machine,
      })
    } catch (error) {
      console.debug(`${machine.toString()}: process ${String(row.pid)} not placed:`, error)
      return null
    }
    handle.setMachinePid(target)
    this.found.set(key, { machine: machine.toString(), handle, end, tag: row.tag })
    return handle
  }

  /** Stop a process a scan found, as Mirage stops what it runs. */
  private async stopFound(machine: MachineName, target: MachinePid, signum: number): Promise<void> {
    try {
      await this.signalOn(machine, target, signum)
    } catch (error) {
      console.debug(`${machine.toString()}: process ${String(target.pid)} not stopped:`, error)
    }
  }

  /** End a process a scan found, which its machine no longer runs. */
  private endFound(handle: ProcessHandle): void {
    for (const [key, entry] of [...this.found]) {
      if (entry.handle !== handle) continue
      this.found.delete(key)
      entry.end(0)
    }
  }

  /**
   * Give every handle where the workspace keeps the machines Mirage
   * started for it (`MachineHandle.bindMemory`).
   *
   * @param memory the workspace's memory of the machines it started.
   */
  bindMemory(memory: MachineMemory): void {
    for (const handle of this.byName.values()) handle.bindMemory(memory)
  }

  /**
   * Close every handle: unmount what each was served, and let go of it for
   * another workspace. With `pause`, each handle it names that this table
   * held is then paused, every held handle staying held until then so no
   * other workspace takes it first; a handle whose close failed is still
   * paused. A machine Mirage started is paused either way, and with
   * `destroy` (the workspace is being deleted) it is removed instead.
   *
   * @param pause the machines to pause after closing, by name; null closes only.
   * @param destroy remove the machines Mirage started rather than pause them.
   */
  async close(pause: ReadonlySet<string> | null = null, destroy = false): Promise<void> {
    this.closing = true
    await Promise.allSettled([...this.afterRuns])
    const held = [...this.byName].filter(([, handle]) => HOLDERS.get(handle) === this)
    // A machine a connect is still starting is waited for, so it counts as
    // one Mirage started and is paused too.
    await Promise.allSettled(held.filter(([, h]) => h.startsOnConnect).map(([, h]) => h.settled()))
    const started = held.filter(([, handle]) => handle.startedByMirage).map(([name]) => name)
    let results: PromiseSettledResult<void>[]
    if (destroy) results = await this.closeThenDestroy(held)
    else if (pause !== null || started.length > 0)
      results = await this.closeThenPause(held, new Set([...(pause ?? []), ...started]))
    else {
      for (const [, handle] of held) HOLDERS.delete(handle)
      results = await Promise.allSettled(this.handles().map(async (h) => h.close()))
    }
    const failures = results.flatMap((r) => (r.status === 'rejected' ? [r.reason as unknown] : []))
    if (failures.length === 1) throw failures[0] as Error
    if (failures.length > 1) throw new AggregateError(failures, 'machine close failed')
  }

  /**
   * Close every handle, then remove each held one's machine that Mirage
   * started (`MachineHandle.destroy`), once the signals still queued for
   * its machines have run; the handles stay held until then.
   */
  private async closeThenDestroy(
    held: [string, MachineHandle][],
  ): Promise<PromiseSettledResult<void>[]> {
    await Promise.allSettled(this.signaling.values())
    try {
      const results = await Promise.allSettled(this.handles().map(async (h) => h.close()))
      results.push(...(await Promise.allSettled(held.map(async ([, h]) => h.destroy()))))
      return results
    } finally {
      for (const [, handle] of held) HOLDERS.delete(handle)
    }
  }

  /**
   * Close every handle and pause the held ones `pause` names, once the
   * signals still queued for its machines have run, so none reaches a
   * machine after it pauses; the handles stay held until then.
   */
  private async closeThenPause(
    held: [string, MachineHandle][],
    pause: ReadonlySet<string>,
  ): Promise<PromiseSettledResult<void>[]> {
    await Promise.allSettled(this.signaling.values())
    try {
      const results = await Promise.allSettled(this.handles().map(async (h) => h.close()))
      const paused = held.filter(([name]) => pause.has(name))
      results.push(...(await Promise.allSettled(paused.map(async ([, h]) => h.pause()))))
      return results
    } finally {
      for (const [, handle] of held) HOLDERS.delete(handle)
    }
  }
}

/** The key a process a scan found is kept by: its machine, pid and start. */
/**
 * The machine a scan or a signal reaches `machine` as: the host for every
 * host machine, each the name a `host` entry gives it. Mirrors Python's
 * `_reached`.
 */
function reached(processes: ProcessTable, machine: MachineName): MachineName {
  const host = processes.machine
  return machine.provider === host.provider ? host : machine
}

/**
 * The machines of `handles` that are asleep, by id, each asked at once and
 * none reached. Mirrors Python's `_asleep_of`.
 */
async function asleepOf(handles: MachineHandle[]): Promise<Set<string>> {
  const states = await Promise.all(handles.map((handle) => handle.sleepState()))
  return new Set(
    handles.filter((_, at) => states[at] === 'asleep').map((handle) => handle.machine.toString()),
  )
}

function foundKey(machine: MachineName, row: MachineProcess): string {
  return `${machine.toString()} ${String(row.pid)} ${String(row.started)}`
}

/**
 * The program of a run: the one carrying its tag whose parent carries none,
 * the one already known while it still shows, else the first to start. A
 * program that has gone is none of what it left running.
 */
function programRow(
  run: readonly MachineProcess[],
  pids: ReadonlySet<number>,
  known: MachinePid | null,
): MachineProcess | null {
  const roots = run.filter((row) => !pids.has(row.ppid))
  if (known !== null) return roots.find((row) => row.pid === known.pid) ?? null
  return roots.reduce<MachineProcess | null>(
    (first, row) => (first === null || row.started < first.started ? row : first),
    null,
  )
}

/**
 * One machine's record, as a check of it finds it now: an asleep one
 * (`MachineHandle.sleepState`) is left alone, as checking it would wake it.
 */
async function check(handle: MachineHandle, now: () => number): Promise<Machine> {
  if ((await handle.sleepState()) === 'asleep')
    return { name: handle.machine, state: 'asleep', checkedAt: now() }
  let state: MachineState
  try {
    state = (await handle.check()) ? 'managed' : 'reachable'
  } catch (caught) {
    console.debug(`${handle.machine.toString()}: check failed:`, caught)
    state = 'unreachable'
  }
  return { name: handle.machine, state, checkedAt: now() }
}
