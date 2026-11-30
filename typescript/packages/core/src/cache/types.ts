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

import type { OpRecord } from '../observe/record.ts'
import type { FileStat, PathSpec } from '../types.ts'
import type { ByteSource } from '../io/types.ts'

/** The active cache operations a backend needs from its cache manager. */
export interface CacheInvalidator {
  cachedSizes(paths: readonly PathSpec[]): Promise<(number | null)[]>
  isCached(path: PathSpec): Promise<boolean>
  probedStat(path: PathSpec): FileStat | null
}

/** A replacement with no destination-state requirement. Mirrors Python's `AnyWrite`. */
export interface AnyWrite {
  readonly kind: 'any'
}
export interface AbsentWrite {
  readonly kind: 'absent'
}
export interface MatchWrite {
  readonly kind: 'match'
  readonly version: string
}
export type WriteCondition = AnyWrite | AbsentWrite | MatchWrite
export const ANY_WRITE: AnyWrite = { kind: 'any' }
export const ABSENT_WRITE: AbsentWrite = { kind: 'absent' }
export type ConditionMode = 'absent' | 'match'
export type ConditionSupport = Readonly<Partial<Record<WriteKind, readonly ConditionMode[]>>>
export interface ReplaceRequest {
  readonly path: PathSpec
  readonly body: ByteSource
  readonly condition: WriteCondition
}
export type RewriteWriteFn<Written = FileStat | null> = (
  request: ReplaceRequest,
) => Promise<Written>

/**
 * A file's live tokens: the content token mirage compares, the native token
 * the backend's condition takes. Mirrors Python's `LiveVersion`.
 */
export interface LiveVersion {
  readonly content: string | null
  readonly native: string | null
}

/**
 * What a write on a `write: conditional` mount needs to know. Bound by the
 * mount's own entry points (`MountEntry.framed` and its command scope), so a write always sees
 * the context of the mount it lands on; an unconditional mount binds null,
 * which also clears an outer one. Mirrors Python's `WriteContext`.
 */
export interface WriteContext {
  readonly vfs: string
  /** The ops the backend can condition: put, copy, delete. */
  readonly conditions: readonly WriteKind[]
  /**
   * The live session's observed version, ABSENT when it found no file, or the
   * mount's version without a session.
   */
  readVersion(path: PathSpec): Promise<Measured | null>
  /** `readVersion` for many paths at once. */
  readVersions(paths: readonly PathSpec[]): Promise<(Measured | null)[]>
  /** Drops the mount's cached copy, so the read a refusal asks for fetches. */
  drop(path: PathSpec): Promise<void>
  /** Keeps a version for a path without bytes, the one a refused write lost on. */
  keep(path: PathSpec, version: Measured): Promise<void>
  /** Record this caller's read or mutation result. */
  observe?(record: OpRecord): void
  /** Retain a refused token. */
  lose?(path: PathSpec, version: string | null): void
  /** The ops the backend can condition on the file not existing. */
  readonly creates?: readonly WriteKind[]
}

export type WriteKind = 'put' | 'copy' | 'delete'

/**
 * The version the mount last saw for each of a walk's backend keys, by key,
 * for the keys it saw one for.
 */
export type KnownVersions = (keys: readonly string[]) => Promise<Map<string, string>>

/**
 * One store's batch write: each file's virtual path and whole content, in one
 * request, answered with what it recorded for each path. Mirrors Python's
 * `BatchFlush`.
 */
export type BatchFlush = (
  files: readonly (readonly [string, Uint8Array])[],
) => Promise<ReadonlyMap<string, OpRecord[]>>

/** An op's own read that found no file or no usable version. */
export enum OwnRead {
  ABSENT = 0,
  UNKNOWN = 1,
}

/** The version a key was measured on, or ABSENT for a key found gone. */
export type Measured = string | OwnRead.ABSENT
