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
  currentCaller,
  currentProcessId,
  liveCallers,
  bindCaller,
} from '../context/session_context.ts'
import { LINE_RECORDS } from './constants.ts'
import {
  changesPin,
  DROPPED,
  LostPaths,
  type OpLog,
  OpRecord,
  RecordIndex,
  STAMP_FINGERPRINT_OPS,
  type Recorder,
} from './record.ts'
import type { ProcessId } from '../execution/types.ts'
import type { PathSpec } from '../types.ts'
import { SystemClock, type Clock } from '../utils/clock.ts'

const SYSTEM_CLOCK = new SystemClock()

// Where the running line records its calls, with the mount serving them,
// and the revision pins, on the caller: added here, where their shapes
// live, so the caller's module imports no observe module.
declare module '../context/session_context.ts' {
  interface Caller {
    readonly recording: Recorder | null
    readonly revisions: { map: Map<string, string> | null } | null
  }
}

/**
 * Collect the records the running command itself emits.
 *
 * `fn` gets a fresh list that {@link record} and {@link recordStream}
 * append to, beside the line's records, while it runs. A nested call opens
 * its own list, and where async context isolates tasks (node) a concurrent
 * task keeps its own, so a pipeline stage never sees a sibling stage's
 * records; the browser's shared frame stack cannot promise that (see
 * `asyncContextIsolatesTasks`). Nothing is collected outside a recording
 * scope. Each record also reaches the list of the nearest call made with
 * `own`: a command's, which the dispatcher calls under it add to too, and
 * which takes nothing for the call around it, so a command reading
 * another's output is not charged with that command's reads. Mirrors
 * python's `command_records`.
 */
export async function commandRecords<T>(
  fn: (records: OpRecord[]) => Promise<T>,
  own = false,
): Promise<T> {
  const mine: OpRecord[] = []
  const held = currentCaller().commandSink
  const command = own ? mine : (held?.[0] ?? null)
  return bindCaller({ ...currentCaller(), commandSink: [command, mine] }, () => fn(mine))
}

/**
 * The version the running line itself names for `key`, with whether the line
 * knows `key` at all. A lost path names the version its write lost on;
 * otherwise the newest version record does, a stamp its token and a
 * retraction none. Mirrors Python's `line_version`.
 */
export function lineVersion(
  index: RecordIndex,
  lost: LostPaths | null,
  key: string,
): [boolean, string | null] {
  if (lost?.holds(key) === true) return [true, lost.version(key)]
  const rec = index.newestVersion(key)
  if (rec === null) return [false, null]
  const fingerprint = STAMP_FINGERPRINT_OPS.has(rec.op) ? (rec.fingerprint ?? '') : ''
  return [true, fingerprint !== '' ? fingerprint : null]
}

const lostByLine = new WeakMap<readonly OpRecord[], LostPaths>()
const indexByLine = new WeakMap<readonly OpRecord[], RecordIndex>()

/** The version index of the line whose records these are; one per line. */
export function recordIndex(records: readonly OpRecord[]): RecordIndex {
  let index = indexByLine.get(records)
  if (index === undefined) {
    index = new RecordIndex(records)
    indexByLine.set(records, index)
  }
  return index
}

/** The lost paths of the line whose records these are, null outside a line. */
export function lostPaths(records: readonly OpRecord[] | undefined): LostPaths | null {
  if (records === undefined) return null
  let lost = lostByLine.get(records)
  if (lost === undefined) {
    lost = new LostPaths(records)
    lostByLine.set(records, lost)
  }
  return lost
}

/** Mark `key` lost on the running line, if one is recording. */
export function markLost(path: PathSpec, version: string | null = null): void {
  currentCaller().write?.context?.lose?.(path, version)
  lostPaths(currentCaller().recording?.records)?.mark(path.virtual, version)
}

/** The running line's marks so far, for a later `liftLost`. Mirrors Python's `lost_count`. */
export function lostCount(): number {
  return lostPaths(currentCaller().recording?.records)?.count ?? 0
}

/** Lift the running line's marks a removal or move of `key` ended. Mirrors Python's `lift_lost`. */
export function liftLost(path: PathSpec, upto: number, subtree = false): void {
  lostPaths(currentCaller().recording?.records)?.lift(path.virtual, upto, subtree)
}

export function activeRecords(): readonly OpRecord[] | undefined {
  return currentCaller().recording?.records
}

/**
 * Run `fn` recording its calls, and answer what it returned with what it
 * recorded. `opLog` is the workspace op log a line hands its records to,
 * which a file call of that workspace made on the line joins; `clock` is
 * the workspace clock its ops are timed and stamped on.
 */
export async function recordingScope<T>(
  fn: () => Promise<T>,
  opLog: OpLog | null = null,
  clock: Clock = SYSTEM_CLOCK,
): Promise<[T, OpRecord[]]> {
  const state: Recorder = { records: [], mountId: null, opLog, clock }
  const value = await bindCaller({ ...currentCaller(), recording: state }, fn)
  return [value, state.records]
}

/**
 * Run `fn` with `mountId` as the mount its records belong to.
 *
 * Derives a state for this async branch and shares only the records array,
 * so two mounts consumed concurrently (`cat /s3/a & cat /db/b`) cannot see
 * or clobber each other's mount. Mirrors python's `set_mount_context`,
 * whose `Recorder` is frozen and re-set per task for the same reason.
 * An undefined `mountId` inherits the enclosing frame's.
 *
 * Inert (runs `fn` unchanged) when no recording context is active.
 */
export function setMountContext<T>(fn: () => Promise<T>, mountId?: string | null): Promise<T> {
  const state = currentCaller().recording
  if (state === null) return fn()
  return bindCaller(
    {
      ...currentCaller(),
      recording: {
        ...state,
        mountId: mountId === undefined ? state.mountId : mountId,
      },
    },
    fn,
  )
}

/**
 * Wrap a stream so `mountId` is the active mount during each pull from the
 * underlying source. A command may return a stream that defers its backend
 * read to the first chunk request, by which point the mount's own scope has
 * already exited, so without this the record lands under whatever frame
 * drains it. An iterator rather than a generator: a generator queues `return`
 * behind a pull waiting for the next chunk, so the close of an idle follow
 * would never reach the source whose own close ends that wait. Mirrors
 * python's `with_mount_context`.
 */
export function withMountContext(
  it: AsyncIterable<Uint8Array>,
  mountId?: string | null,
): AsyncIterableIterator<Uint8Array> {
  const iter = it[Symbol.asyncIterator]()
  let ended = false
  const done: IteratorResult<Uint8Array> = { value: undefined, done: true }
  return {
    async next(): Promise<IteratorResult<Uint8Array>> {
      if (ended) return done
      try {
        const step = await setMountContext(() => iter.next(), mountId)
        if (step.done === true) ended = true
        return step
      } catch (err) {
        ended = true
        await iter.return?.(undefined)
        throw err
      }
    },
    async return(): Promise<IteratorResult<Uint8Array>> {
      if (!ended) {
        ended = true
        await iter.return?.(undefined)
      }
      return done
    },
    [Symbol.asyncIterator]() {
      return this
    },
  }
}

// Whether a recording context is active. Backends that need an extra API
// call to capture fingerprint/revision metadata (Drive, Graph) gate it on
// this so unrecorded reads stay single-request.
export function recordingActive(): boolean {
  return currentCaller().recording !== null
}

export interface RecordOptions {
  fingerprint?: string | null
  revision?: string | null
}

/**
 * A running stopwatch for one op, owned by the record path.
 *
 * Opened where the backend work begins and read once when the op
 * finishes, so an op module hands this around instead of reading a
 * clock of its own. The wall-clock stamp the record carries is taken at
 * finish time, not here, on the same clock. Mirrors python's `OpTimer`.
 */
export class OpTimer {
  private readonly startMs: number

  constructor(readonly clock: Clock) {
    this.startMs = clock.monotonic() * 1000
  }

  /** Milliseconds elapsed since the timer was opened. */
  get elapsedMs(): number {
    return Math.floor(this.clock.monotonic() * 1000 - this.startMs)
  }
}

/**
 * Open the record path's stopwatch for one op. Hand the timer to
 * {@link record} or {@link finishRecord} when the op completes. The timer
 * runs on the clock of the line recording the op; outside a recording
 * nothing keeps the record, and the system clock times it.
 */
export function startOp(): OpTimer {
  return new OpTimer(currentCaller().recording?.clock ?? SYSTEM_CLOCK)
}

// Each process's id as its records name it, written once: a record per op
// otherwise held its own copy, and a clone makes tens of thousands of them.
const PROCESS_TEXT = new WeakMap<ProcessId, string>()

/** The current process's id as its records name it, null outside one. */
function processText(): string | null {
  const id = currentProcessId()
  if (id === null) return null
  let text = PROCESS_TEXT.get(id)
  if (text === undefined) {
    text = id.toString()
    PROCESS_TEXT.set(id, text)
  }
  return text
}

/**
 * Close `timer` and build the finished record.
 *
 * The one place an op's duration and wall-clock stamp are read, both on the
 * timer's clock, shared
 * by the recorder sink ({@link record}) and by the `Files` facade's own
 * op log, so the two cannot disagree about what a duration measures.
 * `path` is stored as given.
 */
export function finishRecord(
  op: string,
  path: string,
  source: string,
  nbytes: number,
  timer: OpTimer,
  options: RecordOptions = {},
): OpRecord {
  const elapsed = timer.elapsedMs
  return new OpRecord({
    op,
    path,
    source,
    bytes: nbytes,
    timestamp: Math.floor(timer.clock.now() * 1000),
    durationMs: elapsed,
    fingerprint: options.fingerprint ?? null,
    revision: options.revision ?? null,
    mountId: currentCaller().recording?.mountId ?? null,
    process: processText(),
  })
}

/**
 * Add `rec` to `records`, and let go of the record this makes too old to
 * keep: past the newest LINE_RECORDS only what a snapshot reads stays. The
 * bytes of one let go count in `opLog`, and one that names a version later
 * is put back in its place, and in `opLog` too once the line ended. A
 * background job records on after its line ended, when `opLog` has counted
 * the line. A line that lost a conditional write lets nothing go, since a
 * later read of the path lifts the loss. Mirrors Python's `keep_record`.
 */
export function keepRecord(records: OpRecord[], rec: OpRecord, opLog: OpLog | null = null): void {
  if (rec === DROPPED) return
  records.push(rec)
  const at = records.length - 1 - LINE_RECORDS
  const old = records[at]
  if (old === undefined || old === DROPPED || changesPin(old)) return
  if ((lostByLine.get(records)?.marks.size ?? 0) > 0) return
  records[at] = DROPPED
  const log = opLog?.ended(records) === true ? null : opLog
  log?.account(old, old.bytes)
  old.leave({
    moved: (bytes) => log?.account(old, bytes),
    stamped: () => {
      records[at] = old
      indexByLine.get(records)?.restored(at)
      log?.account(old, -old.bytes)
      if (log?.ended(records) === true) log.add([old])
    },
  })
}

/** Add `rec` to the running line and the running command's own records. */
function collect(line: Recorder, rec: OpRecord): void {
  // A recorder without a log hands every record it made to its caller.
  if (line.opLog === null) line.records.push(rec)
  else keepRecord(line.records, rec, line.opLog)
  if (rec.op !== 'read') currentCaller().write?.context?.observe?.(rec)
  const held = currentCaller().commandSink
  if (held !== null) {
    keepRecord(held[1], rec)
    if (held[0] !== null && held[0] !== held[1]) keepRecord(held[0], rec)
  }
}

/**
 * Record `records` here, as `record` would have had their calls run here: one
 * request made on behalf of several calls (a batch write) records into a
 * recorder of its own, and each call adopts its share where it runs. No-op
 * if no recording is active. Mirrors Python's `adopt`.
 */
export function adopt(records: readonly OpRecord[]): void {
  const state = currentCaller().recording
  if (state === null) return
  for (const rec of records) collect(state, rec)
}

/**
 * Append a finished record to the active recording, if any.
 *
 * `path`: the full virtual path.
 */
export function record(
  op: string,
  path: string,
  source: string,
  nbytes: number,
  timer: OpTimer,
  options: RecordOptions = {},
): void {
  const state = currentCaller().recording
  if (state === null) return
  collect(state, finishRecord(op, path, source, nbytes, timer, options))
}

/**
 * Append a streaming record whose bytes are filled in as it drains.
 * Set `complete` after normal exhaustion, never after failure or early close.
 *
 * `path`: the full virtual path.
 */
export function recordStream(
  op: string,
  path: string,
  source: string,
  options: RecordOptions = {},
): OpRecord | null {
  const state = currentCaller().recording
  if (state === null) return null
  const rec = new OpRecord({
    op,
    path,
    source,
    bytes: 0,
    timestamp: Math.floor(state.clock.now() * 1000),
    durationMs: 0,
    fingerprint: options.fingerprint ?? null,
    revision: options.revision ?? null,
    mountId: currentCaller().recording?.mountId ?? null,
    process: processText(),
  })
  rec.complete = false
  collect(state, rec)
  return rec
}

/**
 * Look up the active revision pin for `path`, or null if no pin is
 * installed (or no revisions context is active).
 *
 * Every live frame's map is searched, because pins are mount state
 * threaded through the context only for reach: each bind hands over
 * the mount's own map, keyed by full virtual path, so a hit is never
 * another task's different pin — the same mount binds the same map,
 * and another mount's map cannot hold this path. On the fallback
 * storage this is what keeps a pinned read pinned while an unpinned
 * op's frame shadows the newest slot.
 */
export function revisionFor(path: string): string | null {
  for (const state of liveCallers().flatMap((caller) =>
    caller.revisions === null ? [] : [caller.revisions],
  )) {
    const pin = state.map?.get(path)
    if (pin !== undefined) return pin
  }
  return null
}
