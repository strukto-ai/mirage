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

import {
  context,
  createContextKey,
  INVALID_SPAN_CONTEXT,
  isSpanContextValid,
  trace,
  type Attributes,
  type Context,
  type Span,
  type SpanContext,
  type Tracer,
} from '@opentelemetry/api'
import { HISTORY_MAX_RECORDS } from '../execution/constants.ts'
import type { Job } from '../execution/job/types.ts'
import type { Process } from '../execution/process/types.ts'
import type { MachineName } from '../execution/types.ts'
import { CHUNK_SIZE } from '../io/constants.ts'
import type { IOResult } from '../io/types.ts'
import { YieldBudget } from '../io/yield_budget.ts'
import type { JsonObject } from '../types.ts'
import { concat } from '../stdlib/bytes.ts'
import { SystemClock, type Clock } from '../utils/clock.ts'
import { utcDateFolder } from '../utils/dates.ts'
import { percentEncoded } from '../utils/encoding.ts'
import { sha256Hex } from '../stdlib/hashlib.ts'
import { LogEntry, type LogEntryInit } from './log_entry.ts'
import {
  NAME_LIMIT,
  TRACE_CONTENT_ENV,
  TRACE_CONTENT_MAX_BYTES,
  TRACE_CONTENT_MAX_BYTES_ENV,
  TRACER_NAME,
  EVENT_CLEAR,
  EVENT_COMMAND,
  EVENT_DELETE,
  EVENT_RESULT,
  EVENT_VFS,
  STDOUT_TRUNCATE,
} from './constants.ts'
import type { OpRecord } from './record.ts'
import { RAMObserverStore, type ObserverStore } from './store.ts'
import { failOperation, privateOperation } from './trace.ts'
import { getLogger } from '../utils/log.ts'
import { ABORT_JOIN_MS } from '../utils/constants.ts'
import { compareCodePoints } from '../stdlib/str.ts'
import { settledWithin } from '../stdlib/asyncio.ts'

const logger = getLogger('mirage.observe.observer')

const KNOWN_EVENTS = new Set<string>([
  EVENT_COMMAND,
  EVENT_CLEAR,
  EVENT_DELETE,
  EVENT_RESULT,
  EVENT_VFS,
])
const APPEND_BYTES = 1024 * 1024

function envVar(name: string): string | undefined {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
  return proc?.env?.[name]?.trim()
}

/** Whether spans carry content: on unless TRACE_CONTENT_ENV turns it off. */
function traceContent(): boolean {
  const value = envVar(TRACE_CONTENT_ENV)?.toLowerCase()
  return value !== 'false' && value !== '0'
}

function positiveEnv(name: string, fallback: number): number {
  const value = envVar(name) ?? ''
  const limit = /^\d+$/.test(value) ? Number(value) : 0
  return limit > 0 ? limit : fallback
}

function traceContentMaxBytes(): number {
  return positiveEnv(TRACE_CONTENT_MAX_BYTES_ENV, TRACE_CONTENT_MAX_BYTES)
}

/**
 * The bytes of each stream a line's terminal keeps for its record while a
 * reader takes the line: CHUNK_SIZE, or the span's cap when content is
 * traced and the cap is larger. Mirrors Python's `kept_output_bytes`.
 */
export function keptOutputBytes(): number {
  return traceContent() ? Math.max(CHUNK_SIZE, traceContentMaxBytes()) : CHUNK_SIZE
}

/**
 * The start of `raw` as text of at most `limit` bytes in UTF-8. A byte
 * that isn't UTF-8 reads as U+FFFD, three bytes, so the text is cut
 * again after decoding, before the character that would cross `limit`.
 * Mirrors Python's `_traced_output`.
 */
function tracedOutput(raw: Uint8Array, limit: number): string {
  const decoder = new TextDecoder('utf-8', { fatal: false })
  const text = decoder.decode(raw.subarray(0, limit))
  const encoded = new TextEncoder().encode(text)
  if (encoded.byteLength <= limit) return text
  let end = limit
  // Back to the first byte of the character `limit` falls inside.
  while (end > 0 && ((encoded[end] ?? 0) & 0xc0) === 0x80) end--
  return decoder.decode(encoded.subarray(0, end))
}

/**
 * The tracer a finished line goes to: a no-op until the process sets up
 * an OpenTelemetry SDK, whose exporter picks the backend.
 */
function tracer(): Tracer {
  return trace.getTracer(TRACER_NAME)
}

/**
 * Open a typed line's `shell` span as it starts (`start`, epoch
 * milliseconds), naming the line, its session, its workspace, the host
 * running Mirage (`host.name`) and the cwd it starts in; the spans of its jobs
 * and processes go under it. Mirrors Python's `_start_line`.
 */
function startLine(
  workspaceId: string | undefined,
  machine: string | undefined,
  line: string,
  session: string,
  command: string,
  cwd: string | undefined,
  start: number,
  redact: boolean,
): Span {
  const attributes: Attributes = {
    'mirage.line.id': line,
    'mirage.session.id': session,
    'mirage.command': redact ? '<redacted>' : command,
    'mirage.timestamp': start,
  }
  if (workspaceId !== undefined) attributes['mirage.workspace.id'] = workspaceId
  if (machine !== undefined) attributes['host.name'] = machine
  if (cwd !== undefined && !redact) attributes['mirage.cwd'] = cwd
  const span = tracer().startSpan('shell', { startTime: start, attributes })
  // A no-op tracer echoes its parent's context without opening a span.
  const parent = trace.getSpanContext(context.active())
  const started = span.spanContext()
  return parent?.traceId === started.traceId && parent.spanId === started.spanId
    ? trace.wrapSpanContext(INVALID_SPAN_CONTEXT)
    : span
}

/** The history entry that launched work, even after the reader advances. */
export interface EntrySpan {
  readonly span: Span
  readonly line: string
  readonly shellPid: number | null
}

const entryKey = createContextKey('mirage.history.entry')

function entryFor(line: string | null): EntrySpan | undefined {
  const entry = context.active().getValue(entryKey) as EntrySpan | undefined
  return line !== null && entry?.line.startsWith(`${line}.`) ? entry : undefined
}

/** Make a shell span current for fn, leaving its lifetime to the observer. */
export function underLineSpan<T>(span: Span | EntrySpan | undefined, fn: () => T): T {
  if (span === undefined) return fn()
  const active =
    'spanContext' in span
      ? trace.setSpan(context.active(), span)
      : trace.setSpan(context.active(), span.span).setValue(entryKey, span)
  return context.with(active, fn)
}

/**
 * Close a typed line's `shell` span (`span`, its start and end in epoch
 * milliseconds): how it ended and the start of its stdout and stderr
 * (`result` is omitted when collecting it failed). It also carries its length in milliseconds,
 * as the history's entries have it, for a tracer that can't be given a
 * span's times. TRACE_CONTENT_ENV leaves out the output. The calls the line
 * made to mounts are its commands' own work, so they stay in the history and
 * send no spans. Mirrors Python's `_end_line`.
 */
function endLine(
  entry: LineSpan,
  span: [number, number],
  result?: [number, Uint8Array, Uint8Array],
): void {
  const line = entry.span
  line.setAttribute('mirage.duration_ms', span[1] - span[0])
  if (result === undefined) {
    failOperation(line)
  } else {
    const [exitCode, stdout, stderr] = result
    line.setAttribute('mirage.exit_code', exitCode)
    if (traceContent() && !entry.redact) {
      const limit = traceContentMaxBytes()
      line.setAttribute('mirage.stdout', tracedOutput(stdout, limit))
      line.setAttribute('mirage.stderr', tracedOutput(stderr, limit))
    }
  }
  line.end(span[1])
}

/**
 * Send a call the caller made to a mount itself (`Workspace.vfs`, a FUSE or
 * SFTP mount), outside any line, as a `vfs.<call>` span of its own: the path,
 * the mount that served it and the bytes it moved. It carries its end and
 * its length in milliseconds too, as the history's entries have them, for a
 * tracer that can't be given a span's times. TRACE_CONTENT_ENV keeps it out.
 * `session` is empty for none. Mirrors Python's `_call_span`.
 */
function callSpan(
  workspaceId: string | undefined,
  machine: string | undefined,
  rec: OpRecord,
  session: string,
  redact: boolean,
): void {
  if (!traceContent()) return
  const attributes: Attributes = {
    'mirage.vfs.source': rec.source,
    'mirage.vfs.bytes': rec.bytes,
    'mirage.vfs.timestamp': rec.timestamp,
    'mirage.vfs.duration_ms': rec.durationMs,
  }
  if (!redact) attributes['mirage.vfs.path'] = rec.path
  if (session !== '') attributes['mirage.session.id'] = session
  if (workspaceId !== undefined) attributes['mirage.workspace.id'] = workspaceId
  if (machine !== undefined) attributes['host.name'] = machine
  const call = tracer().startSpan(`vfs.${rec.op}`, {
    startTime: rec.timestamp - rec.durationMs,
    attributes,
  })
  call.end(rec.timestamp)
}

/**
 * The name a session's log goes under in each day: its id percent-quoted, so
 * no id spans folders or ends like another's. One that quotes past
 * `NAME_LIMIT` keeps its start and ends in a hash of the whole id, a character
 * longer than the limit, so the name fits a filesystem and meets no shorter
 * one. Mirrors Python's `_session_file`.
 */
async function sessionFile(session: string): Promise<string> {
  let quoted = percentEncoded(session)
  if (quoted.length > NAME_LIMIT) {
    const digest = await sha256Hex(new TextEncoder().encode(session))
    quoted = `${quoted.slice(0, NAME_LIMIT - digest.length)}~${digest}`
  }
  return `${quoted}.jsonl`
}

function parseFiles(files: Map<string, Uint8Array>): JsonObject[] {
  const out: JsonObject[] = []
  const decoder = new TextDecoder('utf-8', { fatal: false })
  for (const key of [...files.keys()].sort(compareCodePoints)) {
    if (!key.endsWith('.jsonl')) continue
    const text = decoder.decode(files.get(key))
    for (const line of text.split('\n')) {
      if (!line) continue
      try {
        out.push(JSON.parse(line) as JsonObject)
      } catch (err) {
        // A crash mid-append tears a line and the entry appended onto it.
        if (!(err instanceof SyntaxError)) throw err
        logger.debug?.(`skipping unparseable history line in ${key}: ${String(err)}`)
      }
    }
  }
  return out
}

/** The latest timestamp among `events`, null when none carries one. */
function newestStamp(events: readonly JsonObject[]): number | null {
  return events.reduce<number | null>(
    (newest, e) =>
      typeof e.timestamp === 'number' ? later(newest, Math.floor(e.timestamp)) : newest,
    null,
  )
}

/** The later of two stamps, either of which may be absent. */
function later(a: number | null, b: number | null): number | null {
  return a === null ? b : b === null ? a : Math.max(a, b)
}

/** An entry stays owned until its result or its invocation ends it. */
interface LineSpan {
  timestamp: number
  began: number
  span: Span
  redact: boolean
  ending: boolean
}

/**
 * Persists LogEntry records to an ObserverStore as JSONL files.
 *
 * The hidden recorder: it owns no mount and its store is reachable only
 * through this class, so the log is invisible to agents. Views
 * (/.bash_history, the history builtin) render from the query methods
 * below; swapping infra (RAM, disk, opfs) means passing a different
 * store, nothing above this seam changes.
 *
 * Every entry is stamped, and filed under its day, on `clock`: the
 * workspace's, which also stamps the op records the entries carry, so a
 * workspace on a manual clock keeps one time domain in its history. No
 * entry is stamped before the newest one its session holds: a clock that
 * restarts behind stored history (a fresh `ManualClock` over a restored or
 * persisted log) would otherwise file a clear or delete ahead of the
 * commands it acts on. A session with no history sets no floor.
 *
 * Each typed line also goes to OpenTelemetry as a `shell` span, each call made
 * to a mount outside a line as a `vfs.<call>` span, and so does each job and
 * process once it ends: a process under the one that started it, a job's
 * process under its job, and the line's own under the line's span while the
 * newest `HISTORY_MAX_RECORDS` lines' spans are known. A process links to
 * each it reads from, `mirage.input` naming where: its `stdin`, a `/dev/fd`
 * path or its `argv`. Nothing leaves the process until an SDK is set up.
 * Tracing stops at the workspace: a program one of its machines runs
 * elsewhere starts no trace of its own there. `machine` is
 * the host running Mirage, `host.name` on its command, job and process spans;
 * `processes` gives the process records the workspace keeps, which a span
 * goes under, and `instance` what each machine's provider calls it,
 * `mirage.machine.id` for a record that does not say.
 */
export class Observer {
  private readonly _store: ObserverStore
  private readonly clock: Clock
  private readonly pendingAppends = new Set<Promise<void>>()
  private readonly newest = new Map<string, number | null>()
  // Each open line's start (epoch ms, then monotonic) and span.
  private readonly started = new Map<string, LineSpan>()
  // The span of each recent line, which its jobs and processes go under,
  // oldest first.
  private readonly lineSpans = new Map<string, SpanContext>()
  // The span of each job and process open now, by kind, line and pid, and
  // of the newest ended ones, which one started under them still goes
  // under, oldest first.
  private readonly openSpans = new Map<string, Span>()
  private readonly closedSpans = new Map<string, SpanContext>()
  // The pid each of those processes shows, by the same key: its program's
  // on its machine, else Mirage's own.
  private readonly shownPids = new Map<string, number>()

  constructor(
    store?: ObserverStore,
    clock: Clock = new SystemClock(),
    private readonly workspaceId?: string,
    private readonly machine?: string,
    private readonly processes?: () => Process[],
    private readonly instance?: (machine: MachineName) => string,
  ) {
    this._store = store ?? new RAMObserverStore()
    this.clock = clock
  }

  /** The clock's wall time in epoch milliseconds, an entry's stamp. */
  private nowMs(): number {
    return Math.floor(this.clock.now() * 1000)
  }

  get store(): ObserverStore {
    return this._store
  }

  /** Drain cleanup writes before replacing or releasing their storage. */
  async settle(): Promise<void> {
    while (this.pendingAppends.size > 0) await Promise.allSettled(this.pendingAppends)
  }

  /**
   * Load the session's newest stamp from its log files on first use.
   * Keep any newer stamp assigned while those files are read.
   */
  private async loadFloor(session: string, file: string): Promise<void> {
    if (this.newest.has(session)) return
    const found = newestStamp(parseFiles(await this._store.readMatching(`/${file}`)))
    this.newest.set(session, later(found, this.newest.get(session) ?? null))
  }

  private stamp(entry: LogEntry): LogEntry {
    const floor = this.newest.get(entry.session) ?? null
    return floor !== null && entry.timestamp < floor
      ? Object.assign(Object.create(LogEntry.prototype) as LogEntry, entry, { timestamp: floor })
      : entry
  }

  private async log(entry: LogEntry): Promise<void> {
    const file = await sessionFile(entry.session)
    await this.loadFloor(entry.session, file)
    const stamped = this.stamp(entry)
    this.newest.set(stamped.session, stamped.timestamp)
    const data = new TextEncoder().encode(stamped.toJsonLine() + '\n')
    await this._store.append(`/${utcDateFolder(stamped.timestamp)}/${file}`, data)
  }

  /**
   * Persist an OpRecord as a JSONL line. A call no line made, one the caller
   * made to a mount itself, is a `vfs.<call>` span too; a line's calls are its
   * commands' own work and send none.
   */
  async logOp(rec: OpRecord, session: string, cwd?: string, parent?: string): Promise<void> {
    try {
      await this.log(LogEntry.fromOpRecord(rec, session, cwd, parent))
    } finally {
      if (parent === undefined)
        callSpan(this.workspaceId, this.machine, rec, session, privateOperation(this))
    }
  }

  /**
   * Record a typed line as it starts, under its id `line`, which its vfs
   * calls and its result name as their parent.
   */
  async logCommand(command: string, session: string, cwd?: string, line?: string): Promise<void> {
    const init: LogEntryInit = { type: EVENT_COMMAND, session, timestamp: this.nowMs(), command }
    if (cwd !== undefined) init.cwd = cwd
    if (line === undefined) return this.log(new LogEntry(init))
    if (this.started.has(line)) return
    init.id = line
    const began = this.clock.monotonic()
    const redact = privateOperation(this)
    const span = startLine(
      this.workspaceId,
      this.machine,
      line,
      session,
      command,
      cwd,
      init.timestamp,
      redact,
    )
    this.started.set(line, { timestamp: init.timestamp, began, span, redact, ending: false })
    this.lineSpans.set(line, span.spanContext())
    for (const oldest of this.lineSpans.keys()) {
      if (this.lineSpans.size <= HISTORY_MAX_RECORDS) break
      this.lineSpans.delete(oldest)
    }
    try {
      await this.log(new LogEntry(init))
    } catch (error) {
      this.abortLine(line)
      throw error
    }
  }

  /** @internal End any entry left open when a shell invocation failed. */
  abortLine(line: string): void {
    for (const [key, entry] of this.started) {
      if (key !== line && !key.startsWith(`${line}.`)) continue
      this.started.delete(key)
      const elapsed = Math.round((this.clock.monotonic() - entry.began) * 1000)
      endLine(entry, [entry.timestamp, entry.timestamp + elapsed])
    }
  }

  /** The live shell span, if this history entry is open and traced. */
  lineSpan(line: string): Span | undefined {
    const entry = this.started.get(line)
    const span = entry?.ending === true ? undefined : entry?.span
    return span !== undefined && isSpanContextValid(span.spanContext()) ? span : undefined
  }

  /**
   * Send an ended process to OpenTelemetry as a `process` span: what it ran,
   * where and as whom, how it ended, and a link to each process it read
   * from, whose span is known by then. Mirrors Python's `trace_process`.
   */
  traceProcess(record: Process): void {
    const line = record.line?.value ?? null
    const key = this.spanKey('process', line, record.id.pid)
    if (!this.traced(line) || this.closedSpans.has(key)) return
    const span = this.processSpan(record)
    if (record.exit !== null) span.setAttribute('process.exit.code', record.exit)
    if (record.signal !== null) span.setAttribute('mirage.signal', record.signal)
    if (record.error !== null && !privateOperation(this))
      span.setAttribute('mirage.error', record.error)
    const inputs: [string, number][] = record.stdin == null ? [] : [['stdin', record.stdin]]
    for (const [fd, pid] of Object.entries(record.fd ?? {})) inputs.push([`/dev/fd/${fd}`, pid])
    for (const pid of record.argv ?? []) inputs.push(['argv', pid])
    for (const [value, pid] of inputs) {
      const known = this.known(record, pid)
      if (known !== undefined)
        span.addLink({ context: known, attributes: { 'mirage.input': value } })
    }
    const shown = record.machinePid?.pid ?? record.id.pid
    span.setAttribute('process.pid', shown)
    for (const [key, value] of Object.entries(
      this.machineAttributes(record.machine, record.machineInstance ?? null),
    )) {
      if (value !== undefined) span.setAttribute(key, value)
    }
    this.shownPids.set(key, shown)
    this.endSpan(key, record.endedAt)
  }

  /**
   * Send a job to OpenTelemetry as a `job` span, opened as it starts, so its
   * process goes under it, and closed as it ends: what it ran, where and as
   * whom, and how it ended; `process` is its process's record, which names
   * where its program runs once it does. Mirrors Python's `trace_job`.
   */
  traceJob(record: Job, process: Process | null): void {
    const line = record.line?.value ?? null
    const key = this.spanKey('job', line, record.pid ?? 0)
    if (!this.traced(line) || this.closedSpans.has(key)) return
    const span = this.jobSpan(record, process)
    if (record.endedAt === null) return
    if (process !== null) {
      span.setAttribute('process.pid', process.machinePid?.pid ?? process.id.pid)
      for (const [key, value] of Object.entries(
        this.machineAttributes(process.machine, process.machineInstance ?? null),
      )) {
        if (value !== undefined) span.setAttribute(key, value)
      }
    }
    if (record.exit !== null) span.setAttribute('mirage.exit_code', record.exit)
    if (record.signal !== null) span.setAttribute('mirage.signal', record.signal)
    this.endSpan(key, record.endedAt)
  }

  /**
   * Whether anyone traces the line: not when its span is one nobody records,
   * so an untraced workspace reads no records. Mirrors Python's `_traced`.
   */
  private traced(line: string | null): boolean {
    const known = line === null ? undefined : this.lineSpans.get(line)
    return known === undefined || isSpanContextValid(known)
  }

  /**
   * The attributes naming where a span's work ran: the machine's provider,
   * its name and what its provider calls it (`instance`, as the record kept
   * it when the work started, else asked now). Mirrors Python's
   * `_machine_attributes`.
   */
  private machineAttributes(machine: MachineName, instance: string | null = null): Attributes {
    return {
      'mirage.machine.type': machine.provider,
      'mirage.machine.name': machine.name,
      'mirage.machine.id': instance ?? this.instance?.(machine) ?? machine.name,
    }
  }

  /** The key a job's or process's span is kept under: its kind, line and pid. */
  private spanKey(kind: string, line: string | null, pid: number): string {
    return `${kind} ${line ?? ''} ${String(pid)}`
  }

  /**
   * The context a span goes under to be under the span `key` names,
   * undefined while there is none. Mirrors Python's `_context`.
   */
  private contextOf(key: string): Context | undefined {
    const span = this.openSpans.get(key)
    if (span !== undefined) return trace.setSpan(context.active(), span)
    const known = this.closedSpans.get(key)
    return known === undefined ? undefined : trace.setSpanContext(context.active(), known)
  }

  /**
   * The context `record`'s span goes under: its parent's span, opened now
   * when its parent still runs, else its line's. Mirrors Python's `_under`.
   */
  private under(record: Process): Context | undefined {
    const line = record.line?.value ?? null
    if (record.parent !== null) {
      // One $$ serves all entries. Its direct children belong to
      // the entry that launched them, even when they finish later.
      const entry = entryFor(line)
      if (record.parent === entry?.shellPid) return trace.setSpan(context.active(), entry.span)
      const found = this.contextOf(this.spanKey('process', line, record.parent))
      if (found !== undefined) return found
      const parent = (this.processes?.() ?? []).find(
        (p) =>
          p.id.pid === record.parent && (p.line?.value ?? null) === line && p.state !== 'exited',
      )
      if (parent !== undefined) return trace.setSpan(context.active(), this.processSpan(parent))
    }
    const known = line === null ? undefined : this.lineSpans.get(line)
    return known === undefined ? undefined : trace.setSpanContext(context.active(), known)
  }

  /**
   * The span of the process `pid` of `record`'s line, opened now when it
   * still runs, undefined when it is not known. Mirrors Python's `_known`.
   */
  private known(record: Process, pid: number): SpanContext | undefined {
    const line = record.line?.value ?? null
    const key = this.spanKey('process', line, pid)
    const open = this.openSpans.get(key)
    if (open !== undefined) return open.spanContext()
    const closed = this.closedSpans.get(key)
    if (closed !== undefined) return closed
    const other = (this.processes?.() ?? []).find(
      (p) => p.id.pid === pid && (p.line?.value ?? null) === line && p.state !== 'exited',
    )
    return other === undefined ? undefined : this.processSpan(other).spanContext()
  }

  /**
   * `record`'s span, opened the first time it is needed (as it ends, or as
   * the first process under it does) from its own start: under its job's
   * span when it is a job's process, else under its parent's or its line's.
   * Mirrors Python's `_process_span`.
   */
  private processSpan(record: Process): Span {
    const line = record.line?.value ?? null
    const key = this.spanKey('process', line, record.id.pid)
    const open = this.openSpans.get(key)
    if (open !== undefined) return open
    const under = this.contextOf(this.spanKey('job', line, record.id.pid)) ?? this.under(record)
    const shown = record.machinePid?.pid ?? record.id.pid
    this.shownPids.set(this.spanKey('process', line, record.id.pid), shown)
    const attributes: Attributes = {
      'process.pid': shown,
      'mirage.process.pid': record.id.pid,
      'process.group_leader.pid':
        this.shownPids.get(this.spanKey('process', line, record.group)) ?? record.group,
      ...this.machineAttributes(record.machine, record.machineInstance ?? null),
      'mirage.workspace.id': record.id.workspaceId,
      'mirage.session.id': record.sessionId,
    }
    if (!privateOperation(this)) {
      attributes['process.command_line'] = record.command
      attributes['mirage.cwd'] = record.cwd.virtual
    }
    if (record.parent !== null) {
      attributes['process.parent_pid'] =
        this.shownPids.get(this.spanKey('process', line, record.parent)) ?? record.parent
    }
    return this.startSpan('process', key, line, attributes, under, record.startedAt)
  }

  /**
   * `record`'s span, opened the first time it is needed from its own start,
   * under the span its process would go under. Mirrors Python's `_job_span`.
   */
  private jobSpan(record: Job, process: Process | null): Span {
    const line = record.line?.value ?? null
    const key = this.spanKey('job', line, record.pid ?? 0)
    const open = this.openSpans.get(key)
    if (open !== undefined) return open
    let under: Context | undefined
    if (process !== null) under = this.under(process)
    else if (line !== null) {
      const known = this.lineSpans.get(line)
      if (known !== undefined) under = trace.setSpanContext(context.active(), known)
    }
    const attributes: Attributes = {
      'mirage.job.id': record.id.console,
      'mirage.job.number': record.number,
      'mirage.workspace.id': record.id.workspaceId,
      'mirage.session.id': record.sessionId,
    }
    if (!privateOperation(this)) {
      attributes['mirage.command'] = record.command
      attributes['mirage.cwd'] = record.cwd
    }
    if (process !== null) {
      Object.assign(
        attributes,
        this.machineAttributes(process.machine, process.machineInstance ?? null),
      )
    }
    if (record.pid !== null) {
      attributes['process.pid'] = process?.machinePid?.pid ?? record.pid
      attributes['mirage.process.pid'] = record.pid
    }
    return this.startSpan('job', key, line, attributes, under, record.startedAt)
  }

  /**
   * Open the `name` span of a job or process from `startedAt` (epoch
   * seconds), naming the host and its line, under `under` (a trace of its
   * own when undefined), and keep it open under `key`. Mirrors Python's
   * `_start`.
   */
  private startSpan(
    name: string,
    key: string,
    line: string | null,
    attributes: Attributes,
    under: Context | undefined,
    startedAt: number,
  ): Span {
    if (this.machine !== undefined) attributes['host.name'] = this.machine
    if (line !== null) {
      const entry = entryFor(line)
      attributes['mirage.line.id'] =
        entry !== undefined && attributes['mirage.process.pid'] !== entry.shellPid
          ? entry.line
          : line
    }
    const span = tracer().startSpan(
      name,
      { startTime: startedAt * 1000, attributes },
      under ?? context.active(),
    )
    this.openSpans.set(key, span)
    return span
  }

  /**
   * Close the open span `key` names as of `endedAt` (epoch seconds; null
   * ends it now), keeping its context for what started under it and ends
   * later. Mirrors Python's `_end`.
   */
  private endSpan(key: string, endedAt: number | null): void {
    const span = this.openSpans.get(key)
    if (span === undefined) return
    this.openSpans.delete(key)
    span.end(endedAt === null ? undefined : endedAt * 1000)
    this.closedSpans.delete(key)
    this.closedSpans.set(key, span.spanContext())
    for (const oldest of this.closedSpans.keys()) {
      if (this.closedSpans.size <= HISTORY_MAX_RECORDS) break
      this.closedSpans.delete(oldest)
      this.shownPids.delete(oldest)
    }
  }

  /**
   * Record how a typed line ended: its vfs calls, then its result, each
   * naming the line as its parent. A line ends once: a second call for a
   * line already ended records nothing.
   */
  async logResult(
    io: IOResult,
    opRecords: OpRecord[],
    session: string,
    cwd?: string,
    line?: string,
  ): Promise<void> {
    const started = line === undefined ? undefined : this.started.get(line)
    if (line !== undefined) {
      if (started === undefined || started.ending) return
      started.ending = true
    }
    try {
      await this.writeResult(io, opRecords, session, cwd, line, started)
    } catch (error) {
      if (line !== undefined && this.started.get(line) === started) this.abortLine(line)
      throw error
    }
  }

  private async writeResult(
    io: IOResult,
    opRecords: OpRecord[],
    session: string,
    cwd: string | undefined,
    line: string | undefined,
    started: LineSpan | undefined,
  ): Promise<void> {
    const file = await sessionFile(session)
    await this.loadFloor(session, file)
    const encoder = new TextEncoder()
    let day = ''
    const lines: Uint8Array[] = []
    let size = 0
    const standalone: OpRecord[] = []

    const flush = async (): Promise<void> => {
      const [first] = lines
      const chunk = lines.length === 1 && first !== undefined ? first : concat(lines)
      await this._store.append(`/${day}/${file}`, chunk)
      for (const rec of standalone)
        callSpan(this.workspaceId, this.machine, rec, session, privateOperation(this))
      lines.length = 0
      standalone.length = 0
      size = 0
    }

    const stage = (entry: LogEntry, rec?: OpRecord): Promise<void> | undefined => {
      const stamped = this.stamp(entry)
      const nextDay = utcDateFolder(stamped.timestamp)
      const data = encoder.encode(stamped.toJsonLine() + '\n')
      if (size > 0 && (day !== nextDay || size + data.byteLength > APPEND_BYTES)) {
        return flush().then(() => stage(entry, rec))
      }
      this.newest.set(session, stamped.timestamp)
      day = nextDay
      lines.push(data)
      size += data.byteLength
      if (rec !== undefined) standalone.push(rec)
      return undefined
    }

    let transferred = 0
    const budget = new YieldBudget()
    for (const rec of opRecords) {
      transferred += rec.bytes
      const pending = budget.run()
      if (pending !== undefined) await pending
      const write = stage(
        LogEntry.fromOpRecord(rec, session, cwd, line),
        line === undefined ? rec : undefined,
      )
      if (write !== undefined) await write
    }
    let out: Uint8Array
    let err: Uint8Array
    try {
      out = await io.materializeStdout()
      err = await io.materializeStderr()
    } catch (error) {
      if (lines.length > 0) {
        const append = flush()
          .catch((failure: unknown) => {
            logger.debug?.(`failed to flush staged operations: ${String(failure)}`)
          })
          .finally(() => {
            this.pendingAppends.delete(append)
          })
        this.pendingAppends.add(append)
        if (!(await settledWithin(append, ABORT_JOIN_MS / 1000))) {
          logger.debug?.('timed out flushing staged operations')
        }
      }
      throw error
    }
    const decoder = new TextDecoder('utf-8', { fatal: false })
    const stdout = decoder.decode(out).slice(0, STDOUT_TRUNCATE)
    const stderr = decoder.decode(err).slice(0, STDOUT_TRUNCATE)
    const now = this.nowMs()
    const took =
      started === undefined
        ? undefined
        : Math.round((this.clock.monotonic() - started.began) * 1000)
    const init: LogEntryInit = {
      type: EVENT_RESULT,
      session,
      timestamp: now,
      exitCode: io.exitCode,
      stdout,
      stderr,
    }
    if (cwd !== undefined) init.cwd = cwd
    if (line !== undefined) init.parent = line
    if (took !== undefined) init.durationMs = took
    const write = stage(new LogEntry(init))
    if (write !== undefined) await write
    await flush()
    if (
      line !== undefined &&
      started !== undefined &&
      took !== undefined &&
      this.started.get(line) === started
    ) {
      this.started.delete(line)
      if (opRecords.length > 0) {
        started.span.setAttribute('mirage.vfs.calls', opRecords.length)
        started.span.setAttribute('mirage.vfs.bytes', transferred)
      }
      endLine(started, [started.timestamp, started.timestamp + took], [io.exitCode, out, err])
    }
  }

  /** Append a command entry without an execution (history -s). */
  async logCommandText(command: string, session: string, cwd?: string): Promise<void> {
    const init: LogEntryInit = {
      type: EVENT_COMMAND,
      session,
      timestamp: this.nowMs(),
      command,
    }
    if (cwd !== undefined) init.cwd = cwd
    await this.log(new LogEntry(init))
  }

  /** Append a clear tombstone for a session (history -c). */
  async logClear(session: string): Promise<void> {
    await this.log(new LogEntry({ type: EVENT_CLEAR, session, timestamp: this.nowMs() }))
  }

  /**
   * Append a delete event for one listing entry (history -d), the one at
   * `index` in `listing`. The event names the entry by its timestamp and
   * text and by how many entries alike in both follow it, counted from the
   * newest end, so a store that drops its oldest lines never turns it on
   * another entry.
   */
  async logDelete(session: string, listing: readonly JsonObject[], index: number): Promise<void> {
    const entry = listing[index] ?? {}
    const alike = (e: JsonObject): boolean =>
      e.timestamp === entry.timestamp && e.command === entry.command
    await this.log(
      new LogEntry({
        type: EVENT_DELETE,
        session,
        timestamp: this.nowMs(),
        command: typeof entry.command === 'string' ? entry.command : '',
        target: typeof entry.timestamp === 'number' ? entry.timestamp : 0,
        after: listing.slice(index + 1).filter(alike).length,
      }),
    )
  }

  /**
   * All recorded events, in timestamp order: every session's, or only
   * `session`'s, read from its own log alone. Stable over the per-file
   * line order, so events that share a millisecond (one line's ops plus
   * its command entry) keep append order.
   */
  async events(session?: string): Promise<JsonObject[]> {
    const out = parseFiles(
      await (session === undefined
        ? this._store.readAll()
        : this._store.readMatching(`/${await sessionFile(session)}`)),
    )
    out.sort(
      (a, b) =>
        (typeof a.timestamp === 'number' ? a.timestamp : 0) -
        (typeof b.timestamp === 'number' ? b.timestamp : 0),
    )
    return out
  }

  /**
   * The command events of every session's ended lines, in the order they
   * ended: a line enters its history once its result is in, and an entry
   * added without running (`history -s`) at once, so the listing only ever
   * grows at its end.
   */
  async commandEvents(): Promise<JsonObject[]> {
    const ended: JsonObject[] = []
    const running = new Map<unknown, JsonObject>()
    for (const e of await this.events()) {
      if (e.type === EVENT_COMMAND && e.id === undefined) {
        ended.push(e)
      } else if (e.type === EVENT_COMMAND) {
        running.set(e.id, e)
      } else if (e.type === EVENT_RESULT) {
        const started = running.get(e.parent)
        if (started !== undefined) ended.push(started)
        running.delete(e.parent)
      }
    }
    return ended
  }

  /**
   * One session's visible history listing, append order. Projects the
   * session's events: a line joins the listing when its result is in (an
   * entry added without running, `history -s`, at once), a clear
   * tombstone empties it, and a delete event drops the entry it names
   * (history -d renumbers subsequent entries, GNU behavior).
   */
  async sessionCommandEvents(session: string): Promise<JsonObject[]> {
    const entries = parseFiles(await this._store.readMatching(`/${await sessionFile(session)}`))
    let visible: JsonObject[] = []
    const running = new Map<unknown, JsonObject>()
    for (const e of entries) {
      if (e.type === EVENT_COMMAND && e.id === undefined) {
        visible.push(e)
      } else if (e.type === EVENT_COMMAND) {
        running.set(e.id, e)
      } else if (e.type === EVENT_RESULT) {
        const started = running.get(e.parent)
        if (started !== undefined) visible.push(started)
        running.delete(e.parent)
      } else if (e.type === EVENT_CLEAR) {
        visible = []
      } else if (e.type === EVENT_DELETE) {
        let skip = typeof e.after === 'number' ? e.after : 0
        for (let idx = visible.length - 1; idx >= 0; idx--) {
          const entry = visible[idx]
          if (entry === undefined || entry.timestamp !== e.target || entry.command !== e.command) {
            continue
          }
          if (skip === 0) {
            visible.splice(idx, 1)
            break
          }
          skip--
        }
      }
    }
    return visible
  }

  /**
   * Clear the recorder and restore the snapshot's events in order.
   * Only events with a recognized type are restored.
   */
  async loadEvents(events: JsonObject[]): Promise<void> {
    await this.settle()
    await this._store.clear()
    const written = Math.max(
      this.nowMs(),
      newestStamp(events.filter((e) => KNOWN_EVENTS.has(e.type as string))) ?? this.nowMs(),
    )
    const day = utcDateFolder(written)
    const bySession = new Map<string, string[]>()
    for (const e of events) {
      if (!KNOWN_EVENTS.has(e.type as string)) continue
      const session = typeof e.session === 'string' ? e.session : 'default'
      const lines = bySession.get(session) ?? []
      lines.push(JSON.stringify(e))
      bySession.set(session, lines)
    }
    this.newest.clear()
    for (const session of bySession.keys()) this.newest.set(session, written)
    for (const [session, lines] of bySession) {
      await this._store.write(
        `/${day}/${await sessionFile(session)}`,
        new TextEncoder().encode(lines.join('\n') + '\n'),
      )
    }
  }
}
