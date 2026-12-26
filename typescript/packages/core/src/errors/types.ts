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

import type { PathSpec } from '../types.ts'

/**
 * A filesystem condition mirage can report, named once.
 *
 * Every boundary that has to say a condition in a number (POSIX for the
 * kernel adapters, preview1 for a WASI guest, CPython errnos for a
 * monty guest) keeps only a table from these names to its own numbers,
 * and nothing else. The POSIX table is the shared base and lives here;
 * each runtime dialect lives beside its boundary (`runtime/js/wasi.ts`,
 * `runtime/python/monty/errors.ts`). Every table stays total over this
 * union, and each table's own test fails a half-added member. The
 * spellings are the uppercase POSIX names because that is what `.code`
 * already carries throughout the TypeScript tree (python's enum uses
 * the same member names with lowercase values).
 *
 * One member is mirage's own condition rather than a POSIX spelling:
 * `NO_XATTR` is "attribute not set", which POSIX names ENOATTR on macOS
 * and ENODATA on Linux. `EBADF` is the shell's own: no mount raises it,
 * only a standard input that is closed or write-only. `STALE_WRITE` is a
 * lost conditional write: the host's ESTALE number with its own phrase and
 * its own code, so a kernel ESTALE from a disk or NFS mount keeps "Stale
 * file handle". `EDQUOT` is a write past its mount's capacity; its phrase
 * is fixed as Linux spells it, where macOS's strerror says "Disc".
 */
export type FsCondition =
  | 'EBADF'
  | 'ENOENT'
  | 'ENOTDIR'
  | 'EISDIR'
  | 'EEXIST'
  | 'EACCES'
  | 'EPERM'
  | 'ENOTEMPTY'
  | 'EXDEV'
  | 'ENOTSUP'
  | 'ELOOP'
  | 'EINVAL'
  | 'EIO'
  | 'EBUSY'
  | 'EROFS'
  | 'EFBIG'
  | 'EDQUOT'
  | 'EPIPE'
  | 'ENXIO'
  | 'NO_XATTR'
  | 'STALE_WRITE'

/** One condition's POSIX rendering: errno plus strerror text. */
export interface PosixErrno {
  errno: number
  phrase: string
}

export interface FsError<Code extends string = string> extends Error {
  code: Code
  // The virtual path the user typed (PathSpec.virtual) — the ONLY path that
  // may ever reach a user-facing error message. Backends pass the PathSpec and
  // the helper reads .virtual, so a stripped path or real fs path can never
  // be stamped here by accident.
  virtualPath: string
}

export type FileTooLargeError = FsError<'EFBIG'>
export type QuotaExceededError = FsError<'EDQUOT'>
export type ReadOnlyError = FsError<'EROFS'>

export interface BadDescriptorError extends FsError<'EBADF'> {
  // EBADF only: no descriptor was open at all (`<&-`), so the fstat a
  // command takes of it before reading failed first. Mirrors Python's
  // BadDescriptorError.unopened.
  unopened: boolean
}

/**
 * A path the kernel walk does not resolve: its own `.` and `..`
 * (`dotRefusal`), ENOENT or ENOTDIR at a name in front of a dot, or an
 * operand whose `walkError` the walk answered before the command ran
 * (`walkRefusal`), the empty name's ENOENT or a link loop's ELOOP.
 *
 * Final, which is why it is marked: a keyed store's plain miss can still be
 * an implicit directory, and the layers that ask (the read commands'
 * directory probes) re-read ENOENT that way, but a name in front of a dot
 * that is missing or a plain file is not a directory under any reading, and
 * neither is the empty name or a link loop. Every catch site keyed on the
 * code still sees its own. Mirrors Python's DotWalkError.
 */
export type DotWalkError = DotWalkMissing | DotWalkNotDir | DotWalkLoop

export interface DotWalkMissing extends FsError<'ENOENT'> {
  readonly dotWalk: true
}

export interface DotWalkNotDir extends FsError<'ENOTDIR'> {
  readonly dotWalk: true
}

export interface DotWalkLoop extends FsError<'ELOOP'> {
  readonly dotWalk: true
}

/**
 * A conditional write the backend refused; `landed` marks a move whose copy
 * landed and whose source's delete lost, which `mv` reports as a failed
 * removal. Mirrors Python's StaleWriteError.
 */
export interface StaleWriteError extends FsError {
  readonly landed: boolean
  readonly recovered?: boolean | null
  readonly recoveryError?: string | null
  readonly recoveryReason?: string | null
}

// The registry's refusal for a path that falls outside every mount. Mirrors
// Python's `ValueError("no mount matches path: ...")`; the stamp exists so
// the exists-family probes can recognize it without sniffing message text,
// and the message stays unstamped by a POSIX code so command stderr keeps
// rendering it verbatim (parity with Python, where ValueError is not an
// OSError and gets no strerror suffix).
export interface NoMountError extends Error {
  noMount: true
}

// A mount was asked for an op its backend does not register; the error also
// names the op, so capability probes (metadata.ts) can test for one specific
// gap instead of sniffing message text. Mirrors Python's
// OperationNotSupportedError.
export interface OperationNotSupportedError extends FsError {
  op: string
}

// A one-call walk the dispatcher declined for the caller's view: a hide, the
// command's path rule or a coded preVfs policy reaches below the path, so the
// caller walks it entry by entry and each call is judged on its own. A
// backend's own refusal stays a plain OperationNotSupportedError. Mirrors
// Python's WalkDeclinedError.
export interface WalkDeclinedError extends OperationNotSupportedError {
  declined: true
}

// A glob that matches more paths than its mount's walkLimit. The line is
// refused rather than run on part of what it names, as exec(2) refuses an
// argument list too long. Mirrors Python's GlobLimitError.
export class GlobLimitError extends Error {
  constructor(word: string, limit: number) {
    super(`${word}: matches more than ${String(limit)} files (walk_limit); narrow the path`)
    this.name = 'GlobLimitError'
  }
}

/**
 * A search index that refused, failed or broke its promise. The search of
 * that folder ends there, and the command goes on to the next.
 */
export class SearchIndexError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'SearchIndexError'
  }
}

// A walk past its mount's `walkLimit`. The message is the line the command
// prints where it stopped (`directory` is the operand, or the mount root
// below it); grep and rg throw it to stop reading a directory, keep what
// they printed and exit 2.
// Mirrors Python's mirage.errors.types.WalkLimitError.
export class WalkLimitError extends Error {
  readonly directory: PathSpec
  constructor(
    directory: PathSpec,
    limit: number,
    indexed = false,
    readonly alreadyReported = false,
  ) {
    const bound = indexed ? 'search_limit' : 'walk_limit'
    super(
      `${directory.rawPath === '' ? '.' : directory.rawPath}: stopped after ${String(limit)} files ` +
        `(${bound}); narrow the path`,
    )
    this.name = 'WalkLimitError'
    this.directory = directory
  }
}

// A command or op overran its timeout budget (exit 124).
// Mirrors Python's mirage.errors.types.CommandTimeoutError.
export class CommandTimeoutError extends Error {
  readonly command: string
  readonly seconds: number
  constructor(command: string, seconds: number) {
    super(`${command}: timed out after ${String(seconds)}s`)
    this.name = 'CommandTimeoutError'
    this.command = command
    this.seconds = seconds
  }
}

/**
 * A store's own failure (an SDK's error, an HTTP status) at one path.
 *
 * Thrown where one run reads several mounts, so the run reports a store that
 * failed as it does a missing file and goes on with the others. It has no
 * code: a command prints the store's words alone. Mirrors Python's
 * `StoreError`.
 */
export class StoreError extends Error {
  constructor(
    readonly virtualPath: string,
    words: string,
    options?: ErrorOptions,
  ) {
    super(words, options)
    this.name = 'StoreError'
  }
}

/**
 * EINVAL: a new name the store cannot hold, such as one that is not UTF-8
 * where names are text. Stamped like the other per-operand errors, so a
 * command renders `<cmd>: <path>: Invalid argument` and moves on, where any
 * other EINVAL carries its own words. Mirrors Python's `InvalidNameError`.
 */
export class InvalidNameError extends Error implements FsError {
  readonly code = 'EINVAL'

  constructor(readonly virtualPath: string) {
    super(virtualPath)
    this.name = 'InvalidNameError'
  }
}

/** A source-removal failure after a confirmed copy. Mirrors Python's MoveError. */
export class MoveError extends Error {
  constructor(
    readonly error: unknown,
    readonly recoveryReason: string,
    readonly recovered = false,
    readonly recoveryError: unknown = null,
  ) {
    super(error instanceof Error ? error.message : String(error), { cause: error })
    this.name = 'MoveError'
  }
}
