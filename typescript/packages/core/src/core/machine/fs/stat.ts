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

import type { MachineAccessor } from '../../../accessor/machine.ts'
import { fsError, isMissError } from '../../../errors/fs.ts'
import { POSIX } from '../../../errors/posix.ts'
import type { FsError } from '../../../errors/types.ts'
import { FileStat, FileType, type PathSpec } from '../../../types.ts'
import { msToRfc3339, wallNs } from '../../../utils/dates.ts'
import { contentTypeForPath } from '../../../utils/filetype.ts'
import { FIND_LOOP } from '../../posix/constants.ts'
import { refusal } from '../../posix/errors.ts'
import { parseEntries, treeCommand } from '../../posix/fs/stat.ts'
import type { PosixEntry } from '../../posix/types.ts'
import { KINDS } from '../constants.ts'
import { tokenOf } from '../fingerprint.ts'
import type { Holder } from '../types.ts'
import { leaf, mountPrefix, machinePath, virtualPath } from '../utils.ts'
import { currentCaller } from '../../../context/session_context.ts'
import { hiddenUnder, pathVisible } from '../../../utils/hidden.ts'
import { norm } from '../../../utils/path.ts'
import { singleQuote } from '../../../utils/quote.ts'
import { rstripSlash } from '../../../utils/slash.ts'

/**
 * A machine's entry as `stat` renders it: its kind, mode, times and owners
 * as the machine has them.
 *
 * @param name the entry's name.
 * @param entry what find printed for it.
 * @param machine the machine holding it.
 */
export function entryStat(name: string, entry: PosixEntry, machine: string): FileStat {
  const kind = KINDS[entry.kind] ?? FileType.FILE
  const modified = msToRfc3339(entry.mtimeMs)
  const regular = kind === FileType.FILE
  return new FileStat({
    name,
    size: regular ? entry.size : null,
    modified,
    fingerprint: tokenOf(entry, machine),
    type: kind,
    ...(regular ? { content: contentTypeForPath(name) } : {}),
    mode: entry.mode,
    uid: entry.uid,
    gid: entry.gid,
    atime: msToRfc3339(entry.atimeMs),
    nlink: entry.nlink,
    blocks: entry.blocks,
  })
}

/**
 * A machine's copy of a name as `stat` renders it, from the entry the
 * machine was asked for.
 *
 * @param name the entry's name.
 * @param one the machine and the entry it reported.
 */
export function holderStat(name: string, one: Holder): FileStat {
  if (one.entry === null) throw new Error(`${one.machine}: no entry was asked for ${name}`)
  return entryStat(name, one.entry, one.machine)
}

const GNU_LOOP_PREFIX = `${FIND_LOOP} '`
const GNU_LOOP_MID = "' is part of the same file system loop as '"
const GNU_LOOP_SUFFIX = "'."
const ELOOP_PREFIX = "find: '"
const ELOOP_SUFFIX = `': ${POSIX.ELOOP.phrase}`

/**
 * The path named by a `find` filesystem-loop complaint, or `''`. Mirrors
 * Python's `_loop_child`.
 *
 * @param line one diagnostic line from `find`.
 */
function loopChild(line: string): string {
  if (line.startsWith(GNU_LOOP_PREFIX) && line.endsWith(GNU_LOOP_SUFFIX)) {
    const body = line.slice(GNU_LOOP_PREFIX.length, -GNU_LOOP_SUFFIX.length)
    const cut = body.lastIndexOf(GNU_LOOP_MID)
    if (cut > 0 && cut + GNU_LOOP_MID.length < body.length) return body.slice(0, cut)
  }
  if (line.startsWith(ELOOP_PREFIX) && line.endsWith(ELOOP_SUFFIX)) {
    return line.slice(ELOOP_PREFIX.length, -ELOOP_SUFFIX.length)
  }
  return ''
}

/**
 * What find on a machine prints for a path and what is below it, the
 * path's own entry first.
 *
 * @param accessor the mount's machines.
 * @param machine the machine's name.
 * @param path the path.
 * @param depth 0 for the path alone, 1 for its children, null for
 *   everything below.
 */
export async function entries(
  accessor: MachineAccessor,
  machine: string,
  path: PathSpec,
  depth: number | null,
): Promise<PosixEntry[]> {
  const askedNs = wallNs()
  const scope = machinePath(accessor, path)
  let command = treeCommand(scope, depth)
  const streams = accessor.streams(machine)
  if (!streams) {
    // Send the records directly to stdout and append the captured diagnostics after a NUL.
    command = `exec 3>&1; err=$(${command} 2>&1 >&3); status=$?; printf "\\0%s" "$err"; exit "$status"`
  }
  const [status, stdout, stderr] = await accessor.run(machine, command)
  let out = stdout
  let err = stderr
  if (!streams) {
    const joined = out.length > 0 ? out : err
    const end = joined.lastIndexOf(0)
    out = end === -1 ? new Uint8Array() : joined.subarray(0, end)
    err = joined.subarray(end + 1)
  }
  const found = parseEntries(out, askedNs)
  if (status !== 0 || err.length > 0) {
    const complaints = new TextDecoder().decode(err).trim()
    const directory = found?.[0]?.rel === '' && found[0].kind === 'd'
    const skipLoops = depth !== 0 && directory && (status === 0 || status === 1)
    const prefix = `${rstripSlash(scope)}/`
    let missed: FsError | undefined
    for (const raw of complaints.split('\n')) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      if (line.trim() === '') continue
      const child = skipLoops ? loopChild(line) : ''
      if (child.length > prefix.length && child.startsWith(prefix)) continue
      const error = refusal(path, new TextEncoder().encode(line))
      if (!isMissError(error)) throw error
      missed ??= error
    }
    if (missed !== undefined && !directory) throw missed
    if (missed !== undefined || !skipLoops || complaints === '') throw fsError(path, 'EIO')
  }
  if (found?.[0]?.rel !== '') throw refusal(path, new Uint8Array())
  return found
}

/**
 * A path's entry on one machine.
 *
 * @param accessor the mount's machines.
 * @param machine the machine's name.
 * @param path the path.
 */
export async function statEntry(
  accessor: MachineAccessor,
  machine: string,
  path: PathSpec,
): Promise<PosixEntry> {
  const [entry] = await entries(accessor, machine, path, 0)
  if (entry === undefined) throw refusal(path, new Uint8Array())
  return entry
}

/**
 * A path's stat on one machine.
 *
 * @param accessor the mount's machines.
 * @param machine the machine's name.
 * @param path the path.
 */
export async function stat(
  accessor: MachineAccessor,
  machine: string,
  path: PathSpec,
): Promise<FileStat> {
  return entryStat(leaf(path), await statEntry(accessor, machine, path), machine)
}

/**
 * Whether the running session hides anything in the mount `path` is on,
 * where a machine's own links may lead to a hidden name. Mirrors Python's
 * `hasHides`.
 *
 * @param path a path on the mount.
 */
export function hasHides(path: PathSpec): boolean {
  return hiddenUnder(currentCaller().session?.visibility ?? null, mountPrefix(path))
}

/**
 * The machines on which `path` resolves, through the machine's own links, to
 * a name the running session hides: `/tmp/public` linked to a hidden
 * `/tmp/secret` reads the secret on the machine, where Mirage checks only its
 * own link table. Each machine answers for itself, so another machine's
 * visible files at the path stay; none is asked for a session that hides
 * nothing in the mount. Mirrors Python's `hidden_machines`.
 *
 * @param accessor the mount's machines.
 * @param path the path an op names.
 */
export async function hiddenMachines(accessor: MachineAccessor, path: PathSpec): Promise<string[]> {
  if (!hasHides(path)) return []
  const names = accessor.names()
  const hidden = await Promise.all(names.map((machine) => isHiddenOn(accessor, machine, path)))
  return names.filter((_, at) => hidden[at])
}

/**
 * Where a path leads on a machine through the machine's own links
 * (`readlink -f`): the deepest folder above it that exists, resolved, with
 * the names below it that do not exist yet; null where not even `/`
 * resolves. Mirrors Python's `_real_path`.
 *
 * @param accessor the mount's machines.
 * @param machine the machine asked.
 * @param target the path on the machine.
 */
async function realPath(
  accessor: MachineAccessor,
  machine: string,
  target: string,
): Promise<string | null> {
  let missing = ''
  let at = target
  for (;;) {
    const [status, out] = await accessor.run(machine, `readlink -f -- ${singleQuote(at)}`)
    if (status === 0) {
      const found = new TextDecoder().decode(out).replace(/\n$/, '')
      return missing === '' ? found : `${rstripSlash(found)}${missing}`
    }
    if (at === '' || at === '/') return null
    const cut = at.lastIndexOf('/')
    missing = `/${at.slice(cut + 1)}${missing}`
    at = cut > 0 ? at.slice(0, cut) : '/'
  }
}

/**
 * Whether `path` resolves on one machine, through that machine's own links,
 * to a name the running session hides (`hiddenMachines`); no for a session
 * that hides nothing in the mount, which asks nothing. A name whose folders
 * do not all exist yet is judged where the deepest one that does leads
 * (`realPath`), since making the rest follows the same links. Mirrors
 * Python's `is_hidden_on`.
 *
 * @param accessor the mount's machines.
 * @param machine the machine asked.
 * @param path the path an op names.
 */
export async function isHiddenOn(
  accessor: MachineAccessor,
  machine: string,
  path: PathSpec,
): Promise<boolean> {
  if (!hasHides(path)) return false
  const vis = currentCaller().session?.visibility ?? null
  const real = await realPath(accessor, machine, machinePath(accessor, path))
  if (real === null) return false
  const seen = virtualPath(accessor, path, real)
  return seen !== null && seen !== norm(path.virtual) && !pathVisible(vis, seen)
}
