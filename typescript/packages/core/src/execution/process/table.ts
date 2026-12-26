import { DEFAULT_PROCESS_PERMISSIONS, type ProcessPermissions } from './config.ts'
import { FIRST_PID, KEPT_SIGNALS } from './constants.ts'
import { underCeiling, type PathSpec, type ProcessScope } from '../../types.ts'
import { newPauseGate, ProcessHandle, type ExecutionBind, type PauseGate } from './handle.ts'
import { PLAIN_TRAITS, type Process, type ProcessRunner, type ProcessTraits } from './types.ts'
import type { SessionProcesses } from './session.ts'
import { HISTORY_MAX_RECORDS, HISTORY_SECONDS, LOCAL_MACHINE } from '../constants.ts'
import { type LineId, type MachineName, type MachineResources, ProcessId } from '../types.ts'
import { SIGCHLD, SIGCONT, SIGHUP, SIGINT, SIGKILL, SIGSTOP } from '../../shell/constants.ts'
import { asyncContextIsolatesTasks } from '../../utils/async_context.ts'
import { systemNow } from '../../utils/clock.ts'
import { SignalStop } from '../../utils/abort.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.execution.process.table')

/**
 * Deliver a signal to one runner of a group: one that ignores it hands it to
 * the program it runs right now, any other stops with it. Mirrors Python's
 * deliver.
 */
function deliver(handle: ProcessHandle, signal: number): void {
  if (handle.ignores.has(signal)) handle.interrupt(signal)
  else handle.terminate(signal, false)
}

/**
 * Workspace-owned live runners; exited handles retain their own results.
 *
 * IDs are workspace-local and never reused. For now one daemon runs a
 * workspace at a time, the one holding its lease, and numbers its pids on
 * from the highest the workspace's store recorded (`continueAfter`).
 */
export class ProcessTable {
  private nextPid = FIRST_PID
  private readonly runners = new Map<number, { generation: number; handle: ProcessHandle }>()
  private readonly history = new Map<number, { generation: number; record: Process }>()
  private readonly ancestors = new Map<number, readonly number[]>()
  private readonly generations = new Map<string, number>()
  private stopped = false
  // What `kill -STOP` holds, by pid, and the signal each was sent meanwhile.
  private readonly pauses = new Map<number, PauseGate>()
  // What waits for a shell that runs its EXIT action for a signal to end, by
  // pid: a group's signal to the shell above it (`deliverPastExits`).
  private readonly pastExits = new Map<number, (() => void)[]>()
  // What delivers the INT a shell holds while it waits for a child, by the
  // shell's pid.
  private readonly interrupts = new Map<number, () => void>()
  private readonly heldSignals = new Map<
    number,
    readonly [signal: number, group: boolean, whole: boolean]
  >()
  /**
   * The host's ceiling on any session's limit, a lifted one included,
   * whatever profile, snapshot or store set it. Mirrors Python's `ceiling`.
   */
  ceiling: number | null = null
  /**
   * Brings the table in step with what each machine runs now: the
   * processes a scan finds there join it, and leave once a scan no longer
   * sees them. The workspace sets it, since it holds the machines. Mirrors
   * Python's `scanner`.
   */
  scanner: ((machine?: string) => Promise<void>) | null = null
  /**
   * Sends a signal to a process that is a program on a machine as `kill`
   * sent it, answering whether it ran, or null for a process Mirage stops
   * itself. The workspace sets it. Mirrors Python's `sender`.
   */
  sender: ((handle: ProcessHandle, signal: number) => Promise<boolean> | null) | null = null
  /** The machines the workspace runs programs on, by id as `ps` shows them. */
  machineNames: (() => string[]) | null = null
  /** What one of those machines holds now. */
  machineResources: ((machine: string, cpu: boolean) => Promise<MachineResources>) | null = null
  /**
   * What a machine's provider calls it, kept on each process that starts
   * there. The workspace sets it. Mirrors Python's `machine_instance`.
   */
  machineInstance: ((machine: MachineName) => string) | null = null

  /**
   * @param workspaceId the workspace whose pids these are.
   * @param machine where a process runs unless its caller names another,
   *   the workspace's own machine.
   * @param bind runs each runner as the process it is, so what it records
   *   names it; the workspace hands over the caller's `runAsProcess`.
   *   Without one a runner runs as it is.
   * @param changed called once a runner is started, so whoever publishes the
   *   live runners knows to.
   * @param now the epoch seconds a process starts at, which `ps` shows;
   *   omitted means the running workspace's system time.
   * @param ended told each process's record as it ends.
   * @param note told each process's record as it starts and each time it
   *   changes, as the workspace's store keeps it.
   */
  constructor(
    readonly workspaceId = '',
    readonly machine: MachineName = LOCAL_MACHINE,
    private readonly bind: ExecutionBind = (run) => run(),
    private readonly changed?: () => void,
    private readonly now: () => number = systemNow,
    private readonly ended?: (record: Process) => void,
    private readonly note?: (record: Process) => void,
  ) {}

  /** Whether a runner that was started has yet to begin. */
  queued(): boolean {
    for (const { handle } of this.runners.values()) if (!handle.begun) return true
    return false
  }

  /**
   * Host-only: the supplied runner must admit commands before effects.
   * `limit` is the most runners the session may hold, this one included,
   * held under `ceiling`;
   * stopping runners count until they finish cleanup and leave the live registry.
   * Past it this throws EAGAIN, what fork(2) answers at `ulimit -u`.
   * Under a stopping parent it throws `SignalStop`: a killed process never
   * forks, so the fork ends it as its kill does; under an exited or unknown
   * parent it throws an Error.
   * `started` is what the caller sets up from the process before its runner
   * runs (the session's `$$`, the shell its programs run in); a caller that
   * passes it has nothing left to do first, so the runner then starts at
   * once, unless a runner started before it has yet to begin: runners begin
   * in the order they were started, so none started later runs ahead of one
   * started before it. `parent` is the pid of the runner
   * this one is a child of, and `line` the line it runs for, its parent's
   * when absent. `ignores` are the signals the
   * runner ignores, which stop neither it nor what it started. `pid` is the
   * pid to run under, a session's `$$` that each of its lines takes in
   * turn; a fresh one when absent or when a live runner holds it.
   * `ownGroup` leads a process group of its own, as timeout's command does,
   * instead of joining its parent's. `machine` is where its program runs,
   * the table's when absent, and `program` whether a runtime starts its
   * program there, false for Mirage itself. `oneCommand` marks a runner that runs exactly one
   * command, whose program it is (`ProcessHandle.take`), and
   * `programIgnores` what that program ignores as well, where `ignores` is
   * more than a shell's. `awaited` marks one its parent's shell waits for as
   * for a command. `stdin` is the pid whose stdout is its stdin, `fd`
   * the pid writing each descriptor a `<( )` gave it, by number, and `argv`
   * the pids whose output became its arguments. `traits` are what the
   * wrappers it runs under changed: its niceness, the signals it ignores as
   * well, and whether it leads a group and session of its own.
   */
  start(init: {
    sessionId: string
    command: string
    cwd: PathSpec
    run: ProcessRunner
    cancel: () => void
    parent?: number | null
    limit?: number | null
    line?: LineId | null
    started?: (handle: ProcessHandle) => void
    ignores?: ReadonlySet<number>
    pid?: number | null
    ownGroup?: boolean
    machine?: MachineName | null
    program?: boolean
    oneCommand?: boolean
    background?: boolean
    awaited?: boolean
    programIgnores?: ReadonlySet<number>
    stdin?: number | null
    fd?: Readonly<Record<number, number>>
    argv?: readonly number[]
    traits?: ProcessTraits
  }): ProcessHandle {
    const traits = init.traits ?? PLAIN_TRAITS
    if (this.stopped) throw new Error('process table is stopped')
    const above = init.parent == null ? undefined : this.runners.get(init.parent)
    // A killed process never forks: the stop terminate requested.
    if (above?.handle.record.state === 'stopping') throw new SignalStop(above.handle.signal ?? 9)
    const limit = underCeiling(init.limit ?? null, this.ceiling)
    if (
      limit !== null &&
      [...this.runners.values()].filter(
        ({ handle }) =>
          handle.record.sessionId === init.sessionId &&
          (handle.record.program || handle.record.machinePid === null),
      ).length >= limit
    )
      throw Object.assign(new Error('Resource temporarily unavailable'), { code: 'EAGAIN' })
    if (init.parent != null && above?.handle.record.state !== 'running')
      throw new Error('parent process is no longer accepting children')
    const pid = init.pid == null || this.runners.has(init.pid) ? this.nextPid : init.pid
    this.nextPid = Math.max(this.nextPid, pid + 1)
    const ancestry =
      init.parent == null ? [] : [...(this.ancestors.get(init.parent) ?? []), init.parent]
    const handle: ProcessHandle = new ProcessHandle(
      {
        id: new ProcessId(this.workspaceId, pid),
        sessionId: init.sessionId,
        line: init.line ?? (above === undefined ? null : above.handle.record.line),
        parent: init.parent ?? null,
        group:
          (init.ownGroup === true || traits.leads ? undefined : above?.handle.record.group) ?? pid,
        command: init.command,
        cwd: init.cwd,
        machine: init.machine ?? this.machine,
        startedAt: this.now(),
        program: init.program ?? false,
        machinePid: null,
        state: 'running',
        endedAt: null,
        exit: null,
        signal: null,
        error: null,
        ancestors: ancestry,
        machineInstance: this.machineInstance?.(init.machine ?? this.machine) ?? null,
        stdin: init.stdin ?? null,
        fd: init.fd ?? {},
        argv: init.argv ?? [],
        niceness: traits.niceness,
        leader: traits.leads ? pid : (above?.handle.record.leader ?? null),
      },
      init.run,
      () => {
        init.cancel()
      },
      (id) => {
        const entry = this.runners.get(id)
        if (entry?.handle !== handle) return
        this.runners.delete(id)
        this.history.delete(id)
        this.history.set(id, { generation: entry.generation, record: handle.record })
        this.prune()
        this.resume(handle)
        const parent = handle.record.parent
        const interrupt = parent === null ? undefined : this.interrupts.get(parent)
        if (parent !== null && interrupt !== undefined && !this.awaits(parent)) {
          this.interrupts.delete(parent)
          if (handle.record.signal === SIGINT) interrupt()
        }
        const waiting = this.pastExits.get(id) ?? []
        this.pastExits.delete(id)
        for (const then of waiting) then()
        try {
          this.ended?.(handle.record)
        } catch (err) {
          logger.debug?.(`process ended hook failed: ${String(err)}`)
        }
      },
      (signal) => {
        this.terminateChildren(pid, signal)
      },
      this.bind,
      new Set([...(init.ignores ?? []), ...traits.ignores]),
      this.now,
    )
    handle.oneCommand = init.oneCommand === true
    handle.pauses = this.pauses
    handle.awaited = init.awaited === true
    handle.background = init.background === true || above?.handle.background === true
    handle.programIgnores = new Set([...(init.programIgnores ?? []), ...traits.ignores])
    const eager = init.started !== undefined && !this.queued()
    this.runners.set(pid, { generation: this.generations.get(init.sessionId) ?? 0, handle })
    this.ancestors.set(pid, ancestry)
    if (this.note !== undefined) {
      handle.noted = this.note
      this.note(handle.record)
    }
    init.started?.(handle)
    handle.start(eager)
    this.changed?.()
    return handle
  }

  /** The highest pid handed out so far, the one before `FIRST_PID` before the first. */
  get lastPid(): number {
    return this.nextPid - 1
  }

  /**
   * Hand out the pids that follow past `pid`: the highest pid the
   * workspace's store recorded, read once when this table's daemon takes
   * the workspace's lease, so a pid another daemon, or this one before a
   * restart, gave out never repeats.
   */
  continueAfter(pid: number): void {
    this.nextPid = Math.max(this.nextPid, pid + 1)
  }

  /**
   * Request cancellation of every live runner whose parent is `pid` or
   * an ancestor further up, so grandchildren are reached after an
   * intermediate runner has exited. A hangup stays in `pid`'s session: a
   * runner `setsid` gave a session of its own (`leader`), and what it
   * started, never takes it, as a terminal's hangup never reaches another
   * session.
   *
   * @param signal what the stop stands for, as the parent's.
   */
  terminateChildren(pid: number, signal = 9): void {
    const own =
      this.runners.get(pid)?.handle.record.leader ?? this.history.get(pid)?.record.leader ?? null
    for (const child of this.under(pid)) {
      if (signal === SIGHUP && (child.record.leader ?? null) !== own) continue
      child.terminate(signal)
    }
  }

  /**
   * Bring the table in step with what each machine runs now (`scanner`), as
   * `ps` does before it lists. Mirrors Python's `scan`.
   */
  async scan(machine?: string): Promise<void> {
    if (this.scanner !== null) await this.scanner(machine)
  }

  /**
   * Send a signal to a program on a machine as `kill` sent it (`sender`):
   * what it does with it is its own, and it ends when it exits. Answers
   * whether it ran, once sent; null for a runner Mirage stops itself
   * (`deliver`). Mirrors Python's `send`.
   */
  send(handle: ProcessHandle, signal: number): Promise<boolean> | null {
    if (handle.ignores.has(signal)) return null
    if (handle.takeSignal(signal)) {
      if (signal === SIGCONT) this.resume(handle)
      return Promise.resolve(true)
    }
    return this.sender === null ? null : this.sender(handle, signal)
  }

  /**
   * Hold a process Mirage runs itself, and what it started, at their next
   * wait, as `kill -STOP` holds a program. Mirrors Python's `pause`.
   */
  pause(handle: ProcessHandle): void {
    const pid = handle.record.id.pid
    if (!this.pauses.has(pid)) this.pauses.set(pid, newPauseGate())
    for (const member of [handle, ...this.under(pid)]) {
      member.showState('T')
      member.tellHeld()
    }
  }

  /**
   * Let a held process go on, as `kill -CONT` does. Answers the signal it
   * was sent while held, which it takes now, null for none. Mirrors Python's
   * `resume`.
   */
  resume(handle: ProcessHandle): number | null {
    return this.resumeHeld(handle)?.[0] ?? null
  }

  /**
   * Let a held process go on (`resume`), answering the signal it was sent
   * while held and how it was sent: as one of a group, and to the whole
   * group. Mirrors Python's `_resume`.
   */
  private resumeHeld(
    handle: ProcessHandle,
  ): readonly [signal: number, group: boolean, whole: boolean] | null {
    const pid = handle.record.id.pid
    const paused = this.pauses.get(pid)
    const held = this.heldSignals.get(pid) ?? null
    this.pauses.delete(pid)
    this.heldSignals.delete(pid)
    if (paused !== undefined) {
      paused.resolve()
      for (const member of [handle, ...this.under(pid)]) {
        member.showState(null)
        member.tellHeld()
      }
    }
    return held
  }

  /**
   * Keep a signal for a held process, which takes it when it goes on, as it
   * was sent (`group`, `whole`): only KILL ends a stopped program. Answers
   * whether the process is held. Mirrors Python's `hold_signal`.
   */
  holdSignal(handle: ProcessHandle, signal: number, group = false, whole = false): boolean {
    const pid = handle.record.id.pid
    if (!this.pauses.has(pid)) return false
    this.heldSignals.set(pid, [signal, group, whole])
    return true
  }

  /**
   * Signal one process, the one way `kill` and `timeout` do: a program on a
   * machine gets it as sent, and what Mirage runs itself does what the signal
   * does (`signalOwn`). Answers whether the process was there to signal, null
   * where a STOP cannot hold it: a runtime that cannot tell which task is
   * calling. Mirrors Python's `signal`.
   *
   * @param handle the process.
   * @param signal the signal; 0 only probes.
   * @param group it gets the signal as one of a group would.
   */
  async signal(handle: ProcessHandle, signal: number, group = false): Promise<boolean | null> {
    const sending = signal === 0 ? null : this.send(handle, signal)
    if (sending !== null) return sending
    const found = this.signalOwn(handle, signal, group)
    if ((signal === SIGSTOP || signal === SIGCONT) && !group)
      await this.signalStages(handle, signal)
    return found
  }

  /**
   * Send STOP or CONT to the programs on machines that are the stages of a
   * background pipeline, which no gate of Mirage's holds: bash stops every
   * stage of such a job, and of a subshell job only the subshell. Mirrors
   * Python's `_signal_stages`.
   */
  private async signalStages(handle: ProcessHandle, signal: number): Promise<void> {
    const sends = handle.stages
      .map((stage) => this.send(stage, signal))
      .filter((sending) => sending !== null)
    for (const sent of await Promise.allSettled(sends))
      if (sent.status === 'rejected')
        logger.debug?.(`signal ${String(signal)} not sent: ${String(sent.reason)}`)
  }

  /**
   * What a signal does to a process Mirage runs itself. It pauses at STOP and
   * goes on at CONT, taking then the signal it was sent while paused as it was
   * sent, since only KILL ends a stopped program; a kept signal leaves it as it is, and
   * any other stops it unless the shell running a statement in it traps or
   * ignores it (`catcher`), or takes it to run its EXIT action first
   * (`exitCatcher`), which a KILL to it or a shell above it cuts short. An INT
   * waits for the child the shell waits for (`holdInterrupt`). One of a group leaves what it started to
   * their own delivery and, if it ignores the signal, hands it to the program it runs
   * right now (`deliver`); one signalled alone stops what it started too, and
   * if it ignores the signal nothing happens. A signal sent to the whole group
   * (`killpg`, `whole`) reaches the program its shell runs right now even when
   * the shell traps it, as that program, a child in the same group, takes the
   * signal at its default. Mirrors Python's `_signal_own`.
   */
  private signalOwn(
    handle: ProcessHandle,
    signal: number,
    group: boolean,
    whole = false,
  ): boolean | null {
    if (KEPT_SIGNALS.has(signal)) {
      // A kept signal the shell traps runs its action all the same
      // (`trap ... WINCH`), CONT going on as well; STOP is never caught, and
      // CHLD only for a child that ended.
      if (signal !== 0 && signal !== SIGSTOP && signal !== SIGCHLD)
        handle.catcher?.(signal, handle.record.id.pid)
      if (signal === SIGSTOP) {
        if (!asyncContextIsolatesTasks) return null
        this.pause(handle)
      } else if (signal === SIGCONT) {
        const held = this.resumeHeld(handle)
        if (held !== null) return this.signalOwn(handle, ...held)
      }
      return true
    }
    if (signal !== SIGKILL && this.holdSignal(handle, signal, group, whole)) return true
    const catcher = handle.catcher
    if (signal !== SIGKILL && catcher !== null) {
      // A shell's ignore of a signal its process ignores anyway leaves it to
      // that, a group's included.
      const caught = catcher(signal, handle.record.id.pid)
      if (caught === true && whole) handle.interrupt(signal)
      if (caught === true || (caught === false && !handle.ignores.has(signal))) return true
    }
    if (signal === SIGINT && this.holdInterrupt(handle, group, whole)) return true
    if (
      signal !== SIGKILL &&
      !handle.ignores.has(signal) &&
      handle.exitCatcher?.(signal, handle.record.id.pid) === true
    ) {
      // The shell leaves at once: the program it runs right now stops, the
      // shells it started go on.
      handle.exiting = true
      handle.interrupt(signal)
      return true
    }
    // KILL waits for no cleanup: a shell under this one running its EXIT
    // action stops with it.
    if (signal === SIGKILL)
      for (const child of this.under(handle.record.id.pid))
        if (child.exiting) child.terminate(SIGKILL)
    let found = true
    if (group) this.deliverPastExits(handle, signal)
    else
      found = handle.ignores.has(signal) || handle.terminate(signal, handle.record.parent !== null)
    this.resume(handle)
    return found
  }

  /**
   * Deliver a group's signal to one runner (`deliver`) once each shell under
   * it that took a signal to run its EXIT action first (`exiting`) has ended,
   * since the runner's stop would stop them with it, one in a group of its own
   * too: it lands as the last of them ends, before whoever waits for that one
   * goes on. KILL waits for none. Python's reap leaves such a runner to its end
   * the same way.
   */
  private deliverPastExits(handle: ProcessHandle, signal: number): void {
    const below =
      signal === SIGKILL
        ? undefined
        : this.under(handle.record.id.pid).find((child) => child.exiting)
    if (below === undefined) {
      deliver(handle, signal)
      return
    }
    const pid = below.record.id.pid
    this.pastExits.set(pid, [
      ...(this.pastExits.get(pid) ?? []),
      () => {
        this.deliverPastExits(handle, signal)
      },
    ])
  }

  /**
   * Signal every live runner of a process group, as killpg(2) does. The
   * machines are scanned first, so what a program started there is in the
   * group. Returns whether the group had a live runner. Mirrors Python's
   * signal_group.
   */
  async signalGroup(groupId: number, signal: number): Promise<boolean> {
    await this.scan()
    const members = this.members(groupId)
    await this.signalMembers(members, signal)
    return members.length > 0
  }

  /**
   * Signal each runner of a group: the programs on machines as sent, a parent
   * before its children so a shell does not see its child die first, and
   * Mirage's own at once (`signalOwn`), deepest first, so a native program
   * knows the signal before the shell that waits for it stops. A runner that
   * ignores it, or traps it, a shell, hands it to the program it runs right
   * now, unless a process of that program, a child a scan found or a native
   * program it started, got it as sent and answers it itself. Mirrors
   * Python's `signal_members`.
   *
   * @param members the runners, deepest first.
   * @param signal the signal; 0 only probes.
   */
  async signalMembers(members: readonly ProcessHandle[], signal: number): Promise<void> {
    if (signal === 0) return
    const sending = new Map(
      [...members].reverse().map((member) => [member.record.id.pid, this.send(member, signal)]),
    )
    const reached = new Set([...sending].filter(([, sent]) => sent !== null).map(([pid]) => pid))
    for (const member of members) {
      if (reached.has(member.record.id.pid)) continue
      const took = members.some(
        (other) => other.record.parent === member.record.id.pid && reached.has(other.record.id.pid),
      )
      if (!member.ignores.has(signal) || !took) this.signalOwn(member, signal, true, !took)
    }
    await Promise.all([...sending.values()].filter((sent) => sent !== null))
  }

  private sees(
    handle: ProcessHandle,
    sessionId: string,
    scope: ProcessScope,
    generation: number,
  ): boolean {
    const entry = this.runners.get(handle.record.id.pid)
    return (
      (this.generations.get(sessionId) ?? 0) === generation &&
      (handle.record.sessionId !== sessionId ||
        entry === undefined ||
        entry.generation === generation) &&
      (scope === 'workspace' || handle.record.sessionId === sessionId)
    )
  }

  /**
   * The live processes a session's profile lets it see. Seeing one grants no
   * output access. Mirrors Python's `visible`.
   *
   * @param sessionId the session asking.
   * @param permissions what its profile grants.
   */
  visible(
    sessionId: string,
    permissions: ProcessPermissions = DEFAULT_PROCESS_PERMISSIONS,
  ): readonly Process[] {
    const generation = this.generations.get(sessionId) ?? 0
    return Object.freeze(
      [...this.runners.values()]
        .filter(({ handle }) => this.sees(handle, sessionId, permissions.list, generation))
        .map(({ handle }) => handle.record),
    )
  }

  /**
   * The process a session names to signal, null for one absent or one the
   * session does not see; it throws EPERM for one it sees but may not stop.
   * Mirrors Python's `target`.
   *
   * @param pid the process, by Mirage's own number for it.
   * @param sessionId the session asking.
   * @param permissions what its profile grants.
   * @param generation the session's incarnation the asker belongs to; the one
   *   now when absent.
   */
  target(
    pid: number,
    sessionId: string,
    permissions: ProcessPermissions = DEFAULT_PROCESS_PERMISSIONS,
    generation: number = this.generations.get(sessionId) ?? 0,
  ): ProcessHandle | null {
    const entry = this.runners.get(pid)
    if (entry === undefined || !this.sees(entry.handle, sessionId, permissions.list, generation))
      return null
    if (permissions.kill !== 'workspace' && entry.handle.record.sessionId !== sessionId)
      throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' })
    return entry.handle
  }

  /**
   * The members of a process group a session sees, deepest first, null for no
   * member it sees; it throws EPERM for a member it may not stop. Mirrors
   * Python's `group`.
   *
   * @param groupId the group.
   * @param sessionId the session asking.
   * @param permissions what its profile grants.
   */
  group(
    groupId: number,
    sessionId: string,
    permissions: ProcessPermissions = DEFAULT_PROCESS_PERMISSIONS,
  ): ProcessHandle[] | null {
    const generation = this.generations.get(sessionId) ?? 0
    const members = this.members(groupId).filter((handle) =>
      this.sees(handle, sessionId, permissions.list, generation),
    )
    if (members.length === 0) return null
    if (
      permissions.kill !== 'workspace' &&
      members.some((handle) => handle.record.sessionId !== sessionId)
    )
      throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' })
    return members
  }

  private members(groupId: number): ProcessHandle[] {
    const depth = (handle: ProcessHandle) => this.ancestors.get(handle.record.id.pid)?.length ?? 0
    return this.live()
      .filter((handle) => handle.record.group === groupId)
      .sort((a, b) => depth(b) - depth(a))
  }

  private awaits(pid: number): boolean {
    return this.live().some((child) => child.awaited && child.record.parent === pid)
  }

  /**
   * Hold an INT sent to a shell that waits for a child, as bash does: the shell
   * ends of it only if that child, or the last of a pipeline to end, died of
   * one, and goes on if not. Mirrors Python's `_hold_interrupt`.
   */
  private holdInterrupt(handle: ProcessHandle, group: boolean, whole: boolean): boolean {
    const pid = handle.record.id.pid
    if (handle.ignores.has(SIGINT) || !this.awaits(pid)) return false
    this.interrupts.set(pid, () => this.signalOwn(handle, SIGINT, group, whole))
    return true
  }

  private under(pid: number): ProcessHandle[] {
    return this.live().filter(
      (child) => this.ancestors.get(child.record.id.pid)?.includes(pid) === true,
    )
  }

  /**
   * What a command's handler gets of a session's processes, good for the
   * session as it is now: one closed or re-profiled since sees nothing and
   * starts nothing.
   *
   * @param sessionId the session.
   * @param permissions what its profile grants, read at each use.
   */
  forSession(
    sessionId: string,
    permissions: () => ProcessPermissions = () => DEFAULT_PROCESS_PERMISSIONS,
  ): SessionProcesses {
    const generation = this.generations.get(sessionId) ?? 0
    return Object.freeze({
      checkSpawn: () => {
        if ((this.generations.get(sessionId) ?? 0) !== generation)
          throw Object.assign(new Error('process spawn is not permitted'), { code: 'EACCES' })
      },
      probe: (pid: number) => {
        const granted = permissions()
        return this.namedBy(pid, sessionId, granted).some(
          (number) => this.target(number, sessionId, granted, generation) !== null,
        )
      },
      signal: async (pid: number, signal: number) => {
        const granted = permissions()
        const [number = pid] = this.namedBy(pid, sessionId, granted)
        const handle = this.target(number, sessionId, granted, generation)
        return handle === null ? false : ((await this.signal(handle, signal)) ?? false)
      },
    })
  }

  /**
   * Mirage's own numbers for the processes a pid names: under `FIRST_PID`,
   * the programs the session sees that have it on their machines. Mirrors
   * Python's `_named_by`.
   */
  private namedBy(pid: number, sessionId: string, permissions: ProcessPermissions): number[] {
    if (pid <= 0 || pid >= FIRST_PID) return [pid]
    return this.visible(sessionId, permissions)
      .filter((record) => record.machinePid?.pid === pid && record.machinePid.exited == null)
      .map((record) => record.id.pid)
  }

  /**
   * Revoke the session's views and cancel its runners. A closed session's
   * ID can be reused and a replaced profile grants a new view, so neither
   * may keep an entry point, or a runner admitted under the old grants. A
   * runner already stopping keeps the signal that stops it, so what a
   * hangup stops ends as a hangup ends it, not killed as its session closes.
   */
  revokeSession(sessionId: string): void {
    this.generations.set(sessionId, (this.generations.get(sessionId) ?? 0) + 1)
    for (const process of this.live()) {
      if (process.record.sessionId !== sessionId) continue
      process.revoked = true
      if (process.record.state !== 'stopping') process.terminate()
    }
  }

  /**
   * Whether the record the table keeps under `record`'s pid, live or
   * ended, started in its session as it is now: one closed or re-profiled
   * since is not, so a session that reuses the id sees none of its
   * predecessor's. Mirrors Python's `current`.
   */
  current(record: Process): boolean {
    const live = this.runners.get(record.id.pid)
    const entry =
      live === undefined
        ? this.history.get(record.id.pid)
        : { generation: live.generation, record: live.handle.record }
    return (
      entry?.record.sessionId === record.sessionId &&
      entry.generation === (this.generations.get(record.sessionId) ?? 0)
    )
  }

  /** Host-only inventory, including disowned and stopping runners. */
  live(): readonly ProcessHandle[] {
    return [...this.runners.values()].map((entry) => entry.handle)
  }

  /**
   * The records the table keeps, by pid: every live process's, and the
   * newest ended ones, `HISTORY_MAX_RECORDS` of them for `HISTORY_SECONDS`
   * at most. A pid a session's lines run under in turn keeps its latest.
   */
  records(): Process[] {
    this.prune()
    const kept = new Map([...this.history].map(([pid, { record }]) => [pid, record]))
    for (const [pid, { handle }] of this.runners) kept.set(pid, handle.record)
    return [...kept.entries()].sort(([a], [b]) => a - b).map(([, record]) => record)
  }

  /**
   * The pid and those of every process under it the table keeps, live or
   * ended. Each is found by its whole ancestry, kept for as long as its
   * record is, so a process stays under an ancestor whose own record has
   * gone.
   */
  tree(pid: number): Set<number> {
    this.prune()
    const tree = new Set([pid])
    for (const other of [...this.history.keys(), ...this.runners.keys()]) {
      if (this.ancestors.get(other)?.includes(pid) === true) tree.add(other)
    }
    return tree
  }

  /**
   * Drop the oldest ended records past the history's bounds, and the
   * ancestry of each a live process does not reuse; they are kept in the
   * order they ended.
   */
  private prune(): void {
    const cutoff = this.now() - HISTORY_SECONDS
    for (const [pid, { record }] of this.history) {
      if (this.history.size <= HISTORY_MAX_RECORDS && (record.endedAt ?? 0) > cutoff) break
      this.history.delete(pid)
      if (!this.runners.has(pid)) this.ancestors.delete(pid)
    }
  }

  /** Join managed runners before releasing their workspace resources. */
  async drain(): Promise<void> {
    await Promise.all(this.live().map((process) => process.join()))
  }

  /** Close admission and request cancellation; stopping is not completion. */
  stop(): void {
    this.stopped = true
    const errors: unknown[] = []
    for (const process of this.live()) {
      process.revoked = true
      try {
        process.terminate()
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, 'process cancellation failed')
  }
}
