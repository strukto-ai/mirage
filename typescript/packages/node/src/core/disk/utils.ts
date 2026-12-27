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

import type { Dirent, Stats } from 'node:fs'
import {
  constants,
  lstat,
  open,
  opendir,
  readdir,
  readlink,
  realpath,
  type FileHandle,
} from 'node:fs/promises'
import path from 'node:path'
import type { PathSpec } from '@struktoai/mirage-core/types'
import { enoent } from '@struktoai/mirage-core/errors/fs'
import { lstripSlash } from '@struktoai/mirage-core/utils/slash'
import { diskError } from './errors.ts'
import { getLogger } from '@struktoai/mirage-core/utils/log'

const logger = getLogger('mirage.core.disk.utils')

async function nativeRealpath(file: string): Promise<string> {
  return realpath(file)
}

/**
 * A probe the walk may stop short of awaiting: a failure nothing awaits is
 * logged, past the absence a walk ends on, instead of left unhandled.
 */
function settles<T>(pending: Promise<T>): Promise<T> {
  pending.catch((err: unknown) => {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR')
      logger.debug?.(`Disk probe failed: ${String(code)}`)
  })
  return pending
}

/**
 * Start a name's probes at once: its lstat, the lstat of its spelling with one
 * letter's case flipped, and the parent's open. All stay inside a parent the
 * walk has already proved is no link. A batch of checks hands `opened`, the
 * opens of the parents it has proved readable, so each parent opens once for
 * all of them, and `known`, a stat of the entry it already holds, which takes
 * the place of the lstat.
 */
export function probeName(
  parent: string,
  part: string,
  opened?: Map<string, Promise<void>>,
  known?: Stats,
) {
  const at = path.join(parent, part)
  const index = part.search(/[A-Za-z]/)
  let alternate: string | undefined
  if (index !== -1) {
    const char = part[index] ?? ''
    const flipped = char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase()
    alternate = path.join(parent, part.slice(0, index) + flipped + part.slice(index + 1))
  }
  let parentOpen = opened?.get(parent)
  if (parentOpen === undefined) {
    parentOpen = settles(openParent(parent))
    opened?.set(parent, parentOpen)
  }
  return {
    parent,
    part,
    at,
    info: known === undefined ? settles(lstat(at)) : Promise.resolve(known),
    alternate,
    alias: alternate === undefined ? undefined : settles(lstat(alternate)),
    opened: parentOpen,
  }
}

/**
 * Prove the requested spelling is the entry's own, listing the parent's names
 * only when nothing cheaper proves it. An ASCII name has one spelling unless
 * the directory folds case, and the name with one letter's case flipped tells:
 * absent, a link or another entry means the directory keeps case apart, so the
 * name that resolved is exact. Where it folds, a native path is trusted only
 * when the flipped, non-link spelling converges on the same full path whose
 * leaf is exactly the requested name. A name past ASCII may also fold or
 * normalize in ways one probe cannot see. Every proof that skips the listing
 * still opens the parent, so permissions stay uniform, once for a batch that
 * shares its opens (`probeName`); no name cache. Mirrors Python's exact_name.
 */
export async function exactName(
  probe: ReturnType<typeof probeName>,
  info: Stats,
): Promise<boolean> {
  const { parent, part, alternate } = probe
  let folds = false
  if (probe.alias !== undefined) {
    try {
      const alias = await probe.alias
      folds = !alias.isSymbolicLink() && alias.dev === info.dev && alias.ino === info.ino
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        logger.debug?.(`Disk spelling probe unavailable: ${String(code)}`)
        return (await readdir(parent)).includes(part)
      }
    }
  }
  if (/^\p{ASCII}*$/u.test(part) && !folds) {
    await probe.opened
    return true
  }
  if (folds && alternate !== undefined && ['darwin', 'win32'].includes(process.platform)) {
    try {
      const canonical = nativeRealpath(probe.at)
      const aliased = settles(nativeRealpath(alternate))
      if (path.basename(await canonical) === part && (await aliased) === (await canonical)) {
        await probe.opened
        return true
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES')
        logger.debug?.(`Native disk spelling proof unavailable: ${String(code)}`)
    }
  }
  return (await readdir(parent)).includes(part)
}

/**
 * Prove a parent readable as listing it would: opening it read-only is the
 * check opendir makes, without reading a batch of its entries. Windows
 * cannot open a directory as a file, so there its first entry is read.
 * Mirrors Python's `_open_parent`.
 */
async function openParent(parent: string): Promise<void> {
  if (process.platform === 'win32') {
    const listing = await opendir(parent, { bufferSize: 1 })
    try {
      await listing.read()
    } finally {
      await listing.close()
    }
    return
  }
  const handle = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY)
  await handle.close()
}

/**
 * The host path a mount-relative key names below `root`, worked out from the
 * key alone: nothing on the way is looked at, so it is no proof
 * (`resolveInside` is). A key that leads out of the root throws. Mirrors
 * Python's `inside_path`.
 */
export function insidePath(root: string, virtual: string): string {
  const base = path.resolve(root)
  const full = path.resolve(base, lstripSlash(virtual))
  if (full !== base && !full.startsWith(base.endsWith(path.sep) ? base : base + path.sep)) {
    throw new Error(`path escapes root: ${virtual}`)
  }
  return full
}

/**
 * The host path for a mount path, refused as absent when a component below
 * the root is a symlink. A VFS never stores a symlink, so a host link is not
 * an entry of the mount: following it would let a path the root admits
 * spelled-wise read or write wherever the link points on the host, and
 * `readdir` leaves it out so every walk agrees. Components past the first
 * absent one are left to the op, which answers its own ENOENT or creates.
 * Fresh native proofs avoid sibling scans where supported; other names require
 * listing. Parents remain readable on both paths for uniform permissions.
 * Mirrors Python's resolve_inside.
 *
 * It answers for the tree as it stands when called. The mount's own writers
 * cannot make a host link (`ln -s` lands in the namespace), but another host
 * process that swaps a directory for a link between this check and the op
 * is beyond it: closing that race needs every op to walk by file descriptor
 * with O_NOFOLLOW (openat2's RESOLVE_BENEATH), which node:fs cannot express.
 * `rmR`, which would empty all a link leads to, has a way round that.
 *
 * @param root - the mount root on the host.
 * @param spec - the operand, the path any refusal names.
 * @param virtual - the mount-relative path, when not `spec.mountPath`.
 * @param opened - the opens of the parents a batch of checks has proved
 *   readable, shared across its calls (`probeName`).
 * @param link - whether the last name may be a link, answered unfollowed (an
 *   lstat); a link anywhere above it still refuses.
 */
export async function resolveInside(
  root: string,
  spec: PathSpec,
  virtual: string = spec.mountPath,
  opened?: Map<string, Promise<void>>,
  link = false,
): Promise<string> {
  const base = path.resolve(root)
  const full = insidePath(root, virtual)
  if (full === base) return full
  const parts = path.relative(base, full).split(path.sep)
  const end = parts.includes('') ? parts.indexOf('') : parts.length
  let probe = end > 0 ? probeName(base, parts[0] ?? '', opened) : null
  for (let i = 0; probe !== null; i++) {
    const current = probe
    probe = null
    let info
    let exact
    try {
      info = await current.info
      // The next name's probes start once this one is proved no link, so
      // none of them walks through a host link out of the root.
      if (!info.isSymbolicLink() && i + 1 < end) {
        probe = probeName(current.at, parts[i + 1] ?? '', opened)
      }
      if (!info.isSymbolicLink()) exact = await exactName(current, info)
      else
        exact =
          link && i + 1 === parts.length && (await readdir(current.parent)).includes(current.part)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return full
      throw diskError(err, spec)
    }
    if (!exact) throw enoent(spec)
  }
  return full
}

/**
 * A host link's target when the mount shows the link, null when it hides it:
 * the target must be UTF-8, relative and, read name by name from the link's
 * folder, never climb above the root, so no host path outside the root is ever
 * named.
 * The link is never followed. Mirrors Python's `shown_target`.
 *
 * @param root - the mount root on the host.
 * @param link - the link, below the root.
 */
export async function shownTarget(root: string, link: string): Promise<string | null> {
  let target
  try {
    target = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      await readlink(link, { encoding: 'buffer' }),
    )
  } catch (err) {
    logger.debug?.(`${link}: link not read: ${String(err)}`)
    return null
  }
  if (path.isAbsolute(target)) return null
  const from = path.relative(path.resolve(root), path.dirname(path.resolve(link)))
  let depth = from === '' ? 0 : from.split(path.sep).length
  for (const part of target.split(path.sep === '/' ? '/' : /[\\/]/)) {
    if (part === '' || part === '.') continue
    depth += part === '..' ? -1 : 1
    if (depth < 0) return null
  }
  return target
}

/**
 * Open a host file a state named, without following a link. A captured
 * file read later (a copy, a restore) is refused when a link or anything
 * but a regular file has replaced it since.
 */
export async function openRegular(file: string): Promise<FileHandle> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`not a regular file: ${file}`)
  } catch (err) {
    await handle.close()
    throw err
  }
  return handle
}

/**
 * List visible entries without following host symlinks. Every disk walk leaves
 * links out, so a walk never meets one; only `readdir` asks for them
 * (`links`), to list each unfollowed (`shownTarget`).
 */
export async function readEntries(directory: string, links = false): Promise<Dirent[]> {
  return (await readdir(directory, { withFileTypes: true })).filter(
    (entry) => links || !entry.isSymbolicLink(),
  )
}
