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
  NativeCopy,
  PathSpec,
  StatFn,
  ReaddirFn,
  PrimitiveCopy,
  PrimitiveMove,
  ReadStreamFn,
} from '../../../../types.ts'
import type { TransferLinks, TransferPolicy } from './types.ts'
import type { WalkDeclinedError } from '../../../../errors/types.ts'
import { copying } from '../../../../context/session_context.ts'
import { primeStream, closeQuietly } from '../../../../io/stream.ts'
import { isStdin, stdinByName, resolveSource } from '../../utils/stream.ts'
import type { ByteSource } from '../../../../io/types.ts'
import { isFsError, fsStrerror, isEnoent } from '../../../../errors/fs.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import { pathExists } from '../../utils/copy.ts'
import { backupTarget } from '../../utils/backup.ts'
import { transferLine, copyFailed, cloneFailed } from './messages.ts'
import { removedFirst } from './overwrite.ts'
import { ByteSpool } from '../../../../io/spool.ts'
import { classify } from '../../../../errors/classify.ts'

// Copy one entry natively, or by bytes where a link leads elsewhere. The
// dispatcher follows a link standing at the destination name, so a native
// copy whose link leads onto another mount answers EXDEV; that entry goes
// through the relay's read and write instead, which follow the link wherever
// it lands. Every other entry keeps the backend's copy (a Drive document
// stays a document). Mirrors Python's copy_entry.
export async function copyEntry(
  strategy: NativeCopy,
  copies: TransferLinks | undefined,
  src: PathSpec,
  dst: PathSpec,
): Promise<void> {
  try {
    await strategy.copy(src, dst)
  } catch (err) {
    if (
      copies === undefined ||
      ((err as { code?: string }).code !== 'EXDEV' &&
        (err as Partial<WalkDeclinedError>).declined !== true)
    )
      throw err
    await copying(async () => {
      const data = await primeStream(copies.relay.read(src))
      try {
        await copies.relay.write(dst, data)
      } finally {
        await closeQuietly(data)
      }
    })
  }
}

// Whether a file opens for reading, as cp opens its source before it touches
// the destination; one that does not is that file's failure, in cp's words.
// Mirrors Python's source_opens.
async function sourceOpens(
  copies: TransferLinks,
  src: PathSpec,
  errors: string[],
): Promise<boolean> {
  if (isStdin(src, false)) return true
  let data: ByteSource
  try {
    data = await primeStream(copies.relay.read(src))
  } catch (err) {
    if (!isFsError(err)) throw err
    errors.push(`cp: cannot open '${src.rawPath}' for reading: ${String(fsStrerror(err))}`)
    return false
  }
  await closeQuietly(data)
  return true
}

/**
 * Refuse a file --reflink=always wants cloned, leaving what cp leaves once
 * the clone fails (coreutils 9.7). A backup cp made is put back, so what
 * stood at the destination stays, and -v names both moves. Under
 * --remove-destination it is removed, a link standing there itself, and
 * nothing takes its place. cp then opens the source, and one that does not
 * open is the failure it names, with the destination as those steps left it.
 * Otherwise a file standing there is left empty, as
 * cp's open leaves it; one the mount will not open is that file's failure,
 * which -f removes instead. No mount clones a file, and one on another mount,
 * a followed link's included, is EXDEV. Mirrors Python's refuse_clone.
 */
export async function refuseClone(
  deviceOf: ((path: string) => string) | null,
  policy: TransferPolicy,
  stat: StatFn,
  readdir: ReaddirFn | undefined,
  dispatch: DispatchFn | undefined,
  unlink: ((path: PathSpec) => Promise<void>) | null,
  removeRefused: ((path: PathSpec) => Promise<void>) | null,
  copies: TransferLinks | undefined,
  errors: string[],
  lines: string[] | undefined,
  src: PathSpec,
  target: PathSpec,
): Promise<void> {
  const stands = (await pathExists(stat, target)) || copies?.links.statAt(target.virtual) != null
  let backup: PathSpec | null = null
  if (policy.backup !== null && stands) {
    try {
      backup = await backupTarget(
        copies?.relay.readdir ?? readdir,
        target,
        policy.backup,
        policy.suffix,
      )
    } catch (err) {
      if (!isFsError(err)) throw err
      errors.push(`cp: cannot backup '${target.rawPath}': ${String(fsStrerror(err))}`)
      return
    }
  }
  if (backup !== null) {
    lines?.push(transferLine(src, target, backup))
    lines?.push(`'${backup.rawPath}' -> '${target.rawPath}' (unbackup)`)
  } else {
    if (unlink !== null && !(await removedFirst(unlink, stat, target, errors, lines))) return
    lines?.push(transferLine(src, target, null))
  }
  if (copies !== undefined && !(await sourceOpens(copies, src, errors))) return
  if (backup === null && unlink === null && dispatch !== undefined && stands) {
    try {
      await dispatch('write', target, [new Uint8Array()])
    } catch (err) {
      if (!isFsError(err)) throw err
      const said = [copyFailed('cp', src, target, err)]
      if (!(await removedForRetry(removeRefused, target, err, 'cp', errors, said))) return
    }
  }
  const owns = copies?.owns
  const crosses =
    deviceOf !== null
      ? deviceOf(src.virtual) !== deviceOf(target.virtual)
      : owns !== undefined && owns(src.virtual) !== owns(target.virtual)
  errors.push(cloneFailed(src, target, crosses ? 'EXDEV' : 'ENOTSUP'))
}

/**
 * Copy one file between the strategy's mounts, reporting a failure in GNU's
 * words; false when it failed. Under -f a file at `dst` the copy may not open
 * is removed (`removeRefused`) and the copy tried once more, as GNU does; a file it
 * cannot remove is named so, and with nothing there the refusal stands.
 * Mirrors Python's transfer_file.
 */
export async function transferFile(
  strategy: PrimitiveCopy | PrimitiveMove,
  src: PathSpec,
  dst: PathSpec,
  cmdName: string,
  errors: string[],
  removeRefused: ((path: PathSpec) => Promise<void>) | null = null,
): Promise<boolean> {
  // Standard input reads once, so the second try is given again what the
  // first took of it and reads on from there.
  const spool = removeRefused !== null && isStdin(src, false) ? new ByteSpool() : null
  const live = spool === null ? null : strategy.read(src)[Symbol.asyncIterator]()
  const tried =
    spool === null || live === null ? strategy : { ...strategy, read: () => held(spool, live) }
  const said: string[] = []
  try {
    const [landed, refused] = await transferOnce(tried, src, dst, cmdName, said)
    if (landed) return true
    if (!(await removedForRetry(removeRefused, dst, refused, cmdName, errors, said))) return false
    return await transferFile(tried, src, dst, cmdName, errors)
  } finally {
    await live?.return?.()
    await spool?.close()
  }
}

/** What an earlier read took of `live`, then `live` from where that read
 * left it. Each piece is kept in `spool` as it is handed on, so the source is
 * read as it arrives, and once: a read that stops leaves `live` open for the
 * next, which a `for await` over it would close. Mirrors Python's _held. */
async function* held(
  spool: ByteSpool,
  live: AsyncIterator<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  yield* spool.stream()
  for (;;) {
    const next = await live.next()
    if (next.done === true) return
    await spool.append(next.value)
    yield next.value
  }
}

/**
 * Whether -f removed a file at `dst` the copy was refused, so the copy goes
 * again; otherwise the failure is reported: the copy's own lines, or GNU's
 * `cannot remove` when the file stays. Mirrors Python's removed_for_retry.
 */
export async function removedForRetry(
  removeRefused: ((path: PathSpec) => Promise<void>) | null,
  dst: PathSpec,
  refused: unknown,
  cmdName: string,
  errors: string[],
  said: readonly string[],
): Promise<boolean> {
  const why = refused === null ? null : classify(refused)
  if (removeRefused === null || (why !== 'EACCES' && why !== 'EPERM')) {
    errors.push(...said)
    return false
  }
  try {
    await removeRefused(dst)
  } catch (err) {
    if (!isFsError(err)) throw err
    if (isEnoent(err)) errors.push(...said)
    else errors.push(`${cmdName}: cannot remove '${dst.rawPath}': ${String(fsStrerror(err))}`)
    return false
  }
  return true
}

/**
 * One try at copying a file between the strategy's mounts: whether it landed,
 * and the refusal of the destination when that is why not. A store-to-store
 * copy goes first where the strategy has one: the destination's store copies
 * from the source's without the bytes passing through mirage. EXDEV from it
 * says the stores cannot, as ENOTSUP does from a store with no copy of its
 * own, and a declined walk says a hide or rule wants the copy made by parts;
 * either way the bytes move through a read and a write, the file
 * materialized in between. Mirrors Python's _transfer_once.
 */
async function transferOnce(
  strategy: PrimitiveCopy | PrimitiveMove,
  src: PathSpec,
  dst: PathSpec,
  cmdName: string,
  errors: string[],
): Promise<[boolean, unknown]> {
  if (strategy.copy !== undefined) {
    try {
      await strategy.copy(src, dst)
      return [true, null]
    } catch (err) {
      const cannot = classify(err) === 'EXDEV' || classify(err) === 'ENOTSUP'
      if ((err as Partial<WalkDeclinedError>).declined !== true && !cannot) {
        if (!isFsError(err)) throw err
        errors.push(copyFailed(cmdName, src, dst, err))
        const theirs = (err as { virtualPath?: string }).virtualPath === src.virtual
        return [false, theirs ? null : err]
      }
    }
  }
  return copying(async (): Promise<[boolean, unknown]> => {
    let data: ByteSource
    const reading = { failed: false }
    try {
      data = await primeStream(strategy.read(src), () => {
        reading.failed = true
      })
    } catch (err) {
      if (!isFsError(err)) throw err
      errors.push(
        `${cmdName}: cannot open '${src.rawPath}' for reading: ${String(fsStrerror(err))}`,
      )
      return [false, null]
    }
    try {
      await strategy.write(dst, data)
    } catch (err) {
      if (!isFsError(err)) throw err
      errors.push(
        reading.failed
          ? `${cmdName}: error reading '${src.rawPath}': ${String(fsStrerror(err))}`
          : copyFailed(cmdName, src, dst, err),
      )
      return [false, reading.failed ? null : err]
    } finally {
      await closeQuietly(data)
    }
    return [true, null]
  })
}

/**
 * A source's bytes, standard input's for one naming it, as open(2) of its
 * link opens what the descriptor has open. Mirrors Python's attached_read.
 */
export function attachedRead(
  read: ReadStreamFn,
  stdin: ByteSource | null,
  path: PathSpec,
): AsyncIterable<Uint8Array> {
  if (!isStdin(path, false)) return read(path)
  return stdinByName(stdin, path) ?? resolveSource(stdin)
}
