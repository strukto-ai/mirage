import type { Accessor } from '../accessor/base.ts'
import type { IndexCacheStore } from '../cache/index/store.ts'
import type { CLI } from '../commands/cli/types.ts'
import type { Command } from '../commands/config.ts'
import type { FileStat, MetadataFields, PathSpec, SearchQuery } from '../types.ts'

export { Effect, Target, type VfsCall } from '../types.ts'

/** The two registration forms a backend hands to a mount. */
export type MountCommand = Command | CLI

/** The grammar every registration carries. */
export type MountCommandSpec = MountCommand['spec']

/** A backend may return the updated stat with the write. */
// eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- Promise<void> implementations cannot override Promise<undefined>.
export type WriteResult = FileStat | null | void

/** A direct async iterable, or a factory result that can decline the batch. */
export type BatchStream<T> = AsyncIterable<T> | Promise<AsyncIterable<T> | null> | null

/**
 * The stats a VFS function may be handed, each filled from the mount's
 * stored listings: what is at its path (`entry`), at its path's parent
 * (`parent`), and the same two at a rename's or a copy's destination
 * (`dstEntry`, `dstParent`). A function says which it takes in its VFS's
 * `handed`; Python's declares them as keyword parameters and is handed them
 * as keywords.
 */
export interface Handed {
  readonly entry?: FileStat | null
  readonly parent?: FileStat | null
  readonly dstEntry?: FileStat | null
  readonly dstParent?: FileStat | null
  // The store the call runs under, for a function that answers a fresh
  // check itself; Python's names `index`.
  readonly index?: IndexCacheStore
  // The most entries a walk can still keep, handed to `readdir` and
  // `readTree`; Python's names `limit`.
  readonly limit?: number
  // The token of the stat a window's reader sized the file by, handed to a
  // ranged `read`; one that checks it fails with EIO once the file is
  // another version. Python's names `version`.
  readonly version?: string
  // This reader expects to consume every byte. It may still be cancelled.
  // Python's read declares the optional keyword consume_all.
  readonly consumeAll?: boolean
  /** Check a verified remaining byte count before fetching more of a direct copy.
   * May throw to stop the transfer. Mirrors Python's check_remaining. */
  readonly checkRemaining?: (remaining: number) => void
  /** Requested stat or listing fields. Omission requests ordinary full metadata. */
  readonly metadataFields?: MetadataFields
}

/**
 * Optional information about one directory read. Providers may ignore these
 * fields. Any future field must default to existing behavior and be safe to ignore.
 */
export interface ReadDirOptions extends Handed {
  /**
   * Useful levels below this directory, with immediate children at 1.
   * The host supplies 1 for ordinary reads. Higher values invite complete
   * descendant listings in `DirListing.seeds`.
   */
  readonly remainingDepth?: number
}

/**
 * How to run the search and stream its results.
 *
 * Execution limits, cancellation and requested metadata belong here.
 * They do not change which files can match.
 */
export interface FileSearchControls {
  /** Byte budget for complete file bodies across the stream. Keep yielding paths when it runs out. */
  readonly inlineBytes: number
  /** Cancellation signal for the search and its result stream. */
  readonly signal?: AbortSignal | undefined
  /** Metadata requested through the VFS's handed declaration. */
  readonly handed?: Handed | undefined
}

/**
 * One `[path, record]` pair per hit: the hit's virtual path and the text
 * record the `search` CLI prints. null declines; [] means no results.
 */
export type SearchOp<A extends Accessor = Accessor> = (
  accessor: A,
  path: PathSpec,
  query: SearchQuery,
) => Promise<[string, string][] | null>

/** Batch callback that preserves ranking and limits across scopes. */
export type SearchManyOp<A extends Accessor = Accessor> = (
  accessor: A,
  paths: PathSpec[],
  query: SearchQuery,
) => Promise<[string, string][] | null>

/** Optional resource search, what the `search` CLI asks. */
export interface SearchOps<A extends Accessor = Accessor> {
  search: SearchOp<A>
  searchMany: SearchManyOp<A>
}
/** The snapshot of a backend rebuilt from its redacted configuration. */
export interface ConfigState<C> {
  type: string
  config: C
}

/**
 * The two keys the snapshot machinery reads out of a VFS's state.
 *
 * `type` is the registry name, and it is what rebuilds the VFS:
 * Python's `_vfs_class_for` looks it up in the registry first and
 * only falls back to the mount's `vfs_class` import path when it
 * misses. `config` is what `vfsStateRequiresOverride` scans for the
 * `<REDACTED>` marker, which is what makes load demand a fresh config
 * instead of silently substituting an empty mount.
 *
 * This lived as a private interface in `workspace/snapshot/types.ts`,
 * where `VFSState` still widens it with each backend's own keys; it
 * moved here so the `BaseVFS` contract and the snapshot format name
 * one shape rather than two identical ones. Python needs no such type —
 * `get_state` is annotated `dict[str, Any]` — but a TS interface is not
 * assignable to `Record<string, unknown>` (no implicit index signature),
 * so the literal twin would reject every named `XVFSState`.
 */
export interface VFSStateBase {
  type: string
  config?: unknown
  // Set by a backend whose mount cannot be rebuilt from this state alone,
  // so `Workspace.load` asks for the live VFS back instead of
  // rebuilding one. See `vfsStateRequiresOverride`.
  needs_override?: boolean
}
