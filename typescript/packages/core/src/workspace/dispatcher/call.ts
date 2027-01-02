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

import { landedBelow } from '../../utils/hidden.ts'
import { eacces, enoent, einval, isEnotdir, isMissingPath } from '../../errors/fs.ts'
import { rstripSlash } from '../../stdlib/str.ts'
import { FileStat, FileType, PathSpec, type Visibility, VFSName } from '../../types.ts'
import type { Stage } from '../../cache/staged/stage.ts'
import {
  getCurrentSession,
  type Caller,
  type CallerDispatchFn,
} from '../../context/session_context.ts'
import type { OpKwargs } from '../../view/types.ts'
import type { Egress } from '../../io/gateway.ts'
import type { OpRecord } from '../../observe/record.ts'
import type { EntryGate } from '../../policy/types.ts'
import type { OpReport } from '../../io/types.ts'
import type { WriteSeat } from '../../cache/write_batch.ts'
import type { Spelling, WalkEventRow } from '../../rs/namespace.ts'
import { memoryAnswered } from './stream.ts'
import { finishRecord, startOp } from '../../observe/context.ts'
import type { MountEntry } from '../mount/mount.ts'
import type { Namespace } from '../mount/namespace/namespace.ts'
import { DESTINATION_OPS } from './constants.ts'
import { getLogger } from '../../utils/log.ts'
import { type SessionAccess } from '../../view/types.ts'
import { type DryRun, type VfsExplanation } from '../../policy/types.ts'
import { getExtension } from '../../utils/filetype.ts'

const logger = getLogger('mirage.workspace.dispatcher.call')

/**
 * Judge names in a folder a rename moves by both of their places, and return
 * those with something below them still to judge; an empty name is the folder
 * itself, the default.
 *
 * Refused is a name that would land where the session sees nothing, or that a
 * path rule covers at one of the two places only. Mirrors Python's
 * `check_moved`.
 */
export function checkMoved(
  call: Call,
  src: string,
  dst: string,
  names?: readonly string[],
): string[] {
  const below = landedBelow(call.vis, src, dst, names)
  if (below === null) throw eacces(call.path.virtual)
  return [...new Set([...below, ...(call.ruleGate?.checkMoved(src, dst, names) ?? [])])]
}

/**
 * Whether a backend listing holds the final name of `virtual`. Compared on
 * the final segment, because backends disagree on entry shape: bare names,
 * a trailing slash to mark a directory, or full paths. The same
 * normalization `mergeReaddir` dedupes on. Mirrors Python's `lists`.
 */
export function lists(listing: readonly string[], virtual: string): boolean {
  const trimmed = rstripSlash(virtual)
  const name = trimmed.slice(trimmed.lastIndexOf('/') + 1)
  return listing.some((entry) => {
    const segments = rstripSlash(entry).split('/')
    return segments[segments.length - 1] === name
  })
}

/**
 * `result`, unless it is a following stat's answer of a link the store
 * reports itself: only the namespace follows a link, so such a link answers
 * as one whose target is gone. Mirrors Python's `unfollowed`.
 */
export function unfollowed(call: Call, result: unknown): unknown {
  if (
    call.name === 'stat' &&
    !call.noFollow &&
    result instanceof FileStat &&
    result.type === FileType.SYMLINK
  )
    throw enoent(call.path)
  return result
}

/**
 * `result` as the unit that holds files on its mount sees it: a listing names
 * the files it holds there, spelled as the listing spells its own
 * (`spelledUnder`). Mirrors Python's `seen_held`.
 */
export function seenHeld(stage: Stage | null, call: Call, result: unknown): unknown {
  if (stage === null || stage.size === 0) return result
  if (call.name !== 'readdir' || !Array.isArray(result)) return result
  const listing = result as string[]
  const names = spelledUnder(
    call,
    stage.namesIn(call.path.virtual).filter((virtual) => !lists(listing, virtual)),
  )
  return names.length > 0 ? [...listing, ...names] : result
}

// The id of the session this dispatcher serves, empty for the unbound host
// view; the same binding the hides and modes above read.
export function actingSessionId(): string {
  return getCurrentSession()?.sessionId ?? ''
}

/** Reject invalid windows before a read can fall back to a full fetch. */
export function validateReadWindow(path: PathSpec, kwargs: OpKwargs): void {
  const { offset = 0, size = null } = kwargs
  if (
    typeof offset !== 'number' ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    (size !== null &&
      (typeof size !== 'number' ||
        !Number.isSafeInteger(size) ||
        size < 0 ||
        size > 2 ** 53 - offset))
  )
    throw einval(path)
}

/** The byte window a read asked for, whole file when it asked none. */
export function readWindow(kwargs: OpKwargs | undefined): [number, number | null] {
  return [
    typeof kwargs?.offset === 'number' ? kwargs.offset : 0,
    typeof kwargs?.size === 'number' ? kwargs.size : null,
  ]
}

/** A read's kwargs with its range, and the version the range is pinned to, dropped: the whole file. */
export function wholeRead(kwargs: OpKwargs): OpKwargs {
  return Object.fromEntries(
    Object.entries(kwargs).filter(
      ([key]) => key !== 'offset' && key !== 'size' && key !== 'version',
    ),
  ) as OpKwargs
}

/**
 * A dispatcher bound to who makes its ops: the session a view of it bound, and
 * the caller its entry point named, null reading the async context's. It takes
 * the place of the `caller` Python hands on.
 */
export interface DispatcherView {
  readonly access: SessionAccess | undefined
  readonly caller: Caller | null
  readonly dispatch: CallerDispatchFn
  sessionId(): string
  /** The dry run the op is part of: the caller's, else the async context's. */
  explaining(): VfsExplanation[] | DryRun | null
  /** The observation owner known before a call can suspend. */
  readCaller(): Caller | undefined
}

/**
 * One op on its way through the dispatcher, as the stages hand it on. Mirrors
 * Python's `Call`.
 */
export interface Call {
  readonly caller: Caller | undefined
  /**
   * The egress the op runs under, taken as it starts, before any other call
   * can bind its own: a stream it hands back opens its connections there.
   */
  egress: Egress | null
  readRecords: OpRecord[]
  /** The provider was allowed to return partial metadata. */
  projected?: boolean
  readonly name: string
  /** The op's path: walked, then followed. */
  path: PathSpec
  /** The path as the caller named it. */
  readonly typed: PathSpec
  /** A rename's walked destination. */
  dst: PathSpec | null
  /** The op's positional arguments; the operand walk replaces path ones. */
  args: readonly unknown[] | undefined
  /** The op's arguments; `follow` consumes `nofollow`. */
  kwargs: Record<string, unknown> | undefined
  /** The dispatcher the op came through, bound to who makes it. */
  readonly view: DispatcherView
  /** The session's view, read once at the dispatcher. */
  readonly vis: Visibility | null
  readonly ruleGate: EntryGate | null
  readonly report: OpReport | undefined
  readonly issuer: symbol | undefined
  /** Whether the op acts on the final name itself. */
  readonly noFollow: boolean
  /**
   * Whether policy judges the op a write: set from the op's name by the
   * walk, and from the VFS's own declaration at admission.
   */
  write: boolean
  /** Whether a read is answered as it is pulled. */
  stream: boolean
  /** The reader intends to drain this stream. */
  consumeAll?: boolean
  checkRemaining?: (remaining: number) => void
  /** Whether a read skips the file cache, neither served from it nor kept in it. */
  direct: boolean
  /**
   * Whether a read only asks whether the file cache holds a copy: true once the
   * caller's rule lets the read through, else null; never the bytes, never the
   * backend.
   */
  warm: boolean
  /**
   * Whether a stat asks the backend past the mount's index, through a
   * throwaway store as a `read: fresh` probe does, with the index's rows only
   * as hints, and reconciles the index and file cache with the answer; it
   * runs under its path's writer hold, so no write to the path lands between
   * the two.
   */
  fresh: boolean
  /** A size check may use this command's live fingerprinted stat under the same writer hold. */
  reuseProbe?: boolean
  /**
   * A size check may take the size from a listing this command fetched itself,
   * as a `fresh` mount does.
   */
  reuseListing?: boolean
  // A walk guard whose caller's stat found a directory at the path.
  directory?: boolean
  /**
   * The path before a link at its final name was followed, the one a
   * listing's names are spelled under; null when nothing was followed.
   */
  walked: PathSpec | null
  /** A write's seat in the batch of writes its caller makes together, null
   * for a write on its own. */
  seat: WriteSeat | null
  /**
   * Whether the names the write holds are held already, by the landing of a
   * staged unit that runs it.
   */
  namesHeld?: boolean
  /** Each path argument as typed, walked and followed, by the walk's `WHICH_*` or position. */
  slots?: Map<number, PathSpec[]>
  /** A function's other path arguments as typed, by position or keyword. */
  operands?: readonly [number | string, PathSpec][]
  /** The op as the walk was asked it. */
  walkArgs?: readonly [number, Spelling, Spelling | null, readonly Spelling[]]
  /** The session's visibility as the walk compiles it. */
  visConfig?: string | null
  /**
   * What the follow of the final name and the other arguments' walks found,
   * to apply once the op gets there; null to ask again.
   */
  followEvents?: WalkEventRow[] | null
}

/**
 * Answer a whole read another cold read of its file fetched as a warm hit is
 * answered: from memory, counting the window it asked for (`served`),
 * recorded with the token that read kept, so the reader's session holds the
 * version it read. Mirrors Python's `joined`.
 */
export function joined(call: Call, served: Uint8Array, token: string | null): void {
  memoryAnswered(call.report, served.byteLength)
  call.readRecords = [
    finishRecord('read', call.path.virtual, VFSName.RAM, served.byteLength, startOp(), {
      fingerprint: token,
    }),
  ]
}

/**
 * A listing's names spelled under the directory the caller asked for.
 * Listing a link to a directory, or a directory below one, lists the
 * directory it reaches, and readdir names its children under the path it was
 * handed, every link on it kept, as a walk through the links spells them. A
 * path typed with `..` may name another directory once its links are followed
 * first, so its children keep the walked name. Mirrors Python's
 * `spelled_under`.
 */
export function spelledUnder(call: Call, entries: string[]): string[] {
  const reached = rstripSlash(call.path.virtual)
  let asked = rstripSlash(call.typed.virtual)
  if (asked !== reached && (call.typed.dotted ?? '').split('/').includes('..')) {
    asked = rstripSlash((call.walked ?? call.path).virtual)
  }
  if (asked === reached) return entries
  return entries.map((entry) =>
    entry.startsWith(`${reached}/`) ? asked + entry.slice(reached.length) : entry,
  )
}

/**
 * Whether a lookup is of a path the running command's line names. Under
 * `read: fresh` such a path is checked against the backend the first time the
 * command looks it up (`Reconciler.reconcileRead`), whatever it asks first
 * (`ls` lists its operand before it stats it): a metadata command reads no
 * bytes, so the cache gate never checks its operand, and a copy the backend
 * replaced would stay cached. The answer is kept for the command, so its later
 * lookups and the cache gate reuse it. The entries a walk reaches are left to
 * their listings. A lookup meets no rule (`METADATA_OPS`), so the command's
 * gate rides on its caller rather than on the call. Mirrors Python's `line_names`.
 */
export function lineNames(call: Call, caller: Caller | null): boolean {
  return (
    (call.name === 'stat' || call.name === 'readdir' || call.name === 'exists') &&
    !call.fresh &&
    caller?.ruleGate?.judged.has(rstripSlash(call.path.virtual) || '/') === true
  )
}

/**
 * What the freshness probe of the running command got from the backend for a
 * stat's path, null when it asked nothing. Under `read: fresh` the probe
 * already asked the backend about the command's operand; asking again resolves
 * through listings the command has not re-checked. A fresh stat asks again
 * unless a size check can pin the read to this command's probe. A cache drop
 * or a write retires that probe before it can answer.
 * Mirrors Python's `probed`.
 */
export function probeAnswer(call: Call, mount: MountEntry): FileStat | null {
  const manager = mount.cacheManager
  if (call.name !== 'stat' || manager === null) return null
  if (
    call.fresh &&
    !(call.reuseProbe && mount.vfs.pinsRanges() && mount.readsRanges(call.path.virtual))
  )
    return null
  const row = manager.probedStat(call.path)
  if (call.fresh && (!row?.fingerprint || (row.size === 0 && !mount.vfs.readProvesFile())))
    return null
  return row
}

/** What a grouped answer was asked under, which its rows are checked against. */
export interface SearchAnswer {
  readonly call: Call
  readonly mount: MountEntry
  readonly explicit: boolean
  readonly scope: string
  readonly prefix: string
  readonly version: number | null
  links: ReturnType<Namespace['symlinkTargets']>
  count: number
  readonly searcher: Caller['session']
  readonly covering: () => boolean
  readonly policyGeneration: number
  /** Stop counting the rows, once the command has dropped them. */
  readonly letGo: () => void
}

/**
 * A custom function's other path arguments, by position or keyword; a
 * rename's or a copy's destination is walked on its own. Mirrors Python's
 * `operands`.
 */
export function operands(
  name: string,
  args: readonly unknown[] | undefined,
  kwargs: Record<string, unknown> | undefined,
): [number | string, PathSpec][] {
  if (DESTINATION_OPS.has(name)) return []
  const found: [number | string, PathSpec][] = []
  ;(args ?? []).forEach((value, at) => {
    if (value instanceof PathSpec) found.push([at, value])
  })
  for (const [key, value] of Object.entries(kwargs ?? {})) {
    if (value instanceof PathSpec) found.push([key, value])
  }
  return found
}

/**
 * Whether a walk guard's path is a directory: a file or a missing name has
 * nothing below it to walk. Mirrors Python's `is_directory`.
 */
export async function isDirectory(mount: MountEntry, path: PathSpec): Promise<boolean> {
  try {
    const found = (await mount.call('stat', path.virtual)) as FileStat | null
    return found?.type === FileType.DIRECTORY
  } catch (err) {
    if (!isMissingPath(err) && !isEnotdir(err)) throw err
    logger.debug?.(`walk guard at ${path.virtual}: ${String(err)}`)
    return false
  }
}

/** Whether a filetype renderer answers this read on `vfs`; asked each
 * time, since a renderer can land while the read runs. */
export function rendersRead(call: Call, mount: MountEntry): boolean {
  const requested = call.kwargs?.filetype
  if (requested === undefined) return mount.renders(getExtension(call.path.virtual))
  return mount.renders(typeof requested === 'string' ? requested : null)
}
