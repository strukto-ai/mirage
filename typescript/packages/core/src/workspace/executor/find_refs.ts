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

import type { StatPath } from '../../view/types.ts'
import type { FileStat } from '../../types.ts'
import { isoTimestamp } from '../../utils/dates.ts'
import { CycleError } from '../../utils/path.ts'
import { classifyBarePath } from '../expand/classify/index.ts'
import type { MountRegistry } from '../mount/registry.ts'
import type { Namespace } from '../mount/namespace/namespace.ts'
import type { NamespaceReader } from '../dispatcher/reader.ts'
import { mergeOverlayStat } from '../mount/namespace/overlay.ts'
import { encodeText } from '../../shell/bytes.ts'
import { quoteArg } from '../../utils/quote.ts'

/** GNU's line for a `-newer` reference that does not exist; `utf8` says the
 * line runs under a UTF-8 locale. */
export function missingReferenceLine(ref: string, utf8 = false): Uint8Array {
  return encodeText(`find: ${quoteArg(ref, utf8)}: No such file or directory\n`)
}

/** GNU's line for a `-newer` reference that is a symlink loop, under a
 * policy that follows it; `utf8` says the line runs under a UTF-8 locale. */
export function loopReferenceLine(ref: string, utf8 = false): Uint8Array {
  return encodeText(`find: ${quoteArg(ref, utf8)}: Too many levels of symbolic links\n`)
}

/**
 * The stat a `-newer` reference compares by, or null when absent.
 *
 * GNU reads the reference with the link policy the leading option set:
 * `-P` (the default) takes a symlink's own mtime, `-H` and `-L` take its
 * target's. A link lives in the namespace, so its own row comes from
 * there and never touches a backend, which is also what makes a loop
 * under `-P` an ordinary reference. Under a following policy the target
 * is resolved through the namespace, which throws CycleError on a loop,
 * and a dangling one falls back to the link's own row, as GNU's
 * stat-then-lstat does.
 */
export async function referenceStat(
  virtual: string,
  statPath: StatPath,
  namespace: Namespace | null,
  follow: boolean,
): Promise<FileStat | null> {
  if (namespace === null) return statPath(virtual)
  const links = namespace.sessionLinks()
  const own = links.linkStatAt(virtual)
  if (own === null) {
    const stat = await statPath(virtual)
    return stat === null ? null : mergeOverlayStat(namespace.metaFor(virtual), stat)
  }
  if (!follow) return own
  const target = links.follow(virtual)
  const stat = await statPath(target)
  return stat === null ? own : mergeOverlayStat(namespace.metaFor(target), stat)
}

/**
 * Each `-newer FILE` reference's modification time.
 *
 * A backend's find op can stat nothing outside its own mount, while the
 * reference may live on any mount and carry a namespace-overlay mtime (a
 * `touch -d` on a backend that stores none). So the executor resolves each
 * reference through the dispatcher once, before it binds the parsed
 * expression, and the tree holds a timestamp that needs no further I/O. A
 * reference that does not exist is GNU's error, exit 1, and no walk runs;
 * so is a symlink loop under `-H` or `-L`, in GNU's other words. `follow`
 * is whether the leading `-H`/`-L` follows a reference that is a symlink;
 * `-P`, the default, reads the link itself; `utf8` says the line runs under
 * a UTF-8 locale. Returns the times in epoch
 * seconds and null, or an empty list and the error line for the first
 * reference that does not exist.
 */
/**
 * The paths an entry is, as `-samefile` compares it with where its
 * reference leads: the entry with every link above its name followed, and
 * under a walk that follows links (`-L`, `-follow`) where the name leads
 * too. The first stays in, since a link that leads nowhere is itself, as
 * GNU's stat falls back to it. Mirrors Python's `entry_paths`.
 */
export function entryPaths(
  links: NamespaceReader,
  follow: boolean,
): (virtual: string) => readonly string[] {
  return (virtual) => {
    const own = links.followParent(virtual)
    return follow ? [links.follow(virtual), own] : [own]
  }
}

/**
 * Where each `-samefile FILE` reference leads. No backend numbers its
 * files, so one file is one path: the reference with every link above its
 * name followed, and the name too under `-H` or `-L` unless it leads
 * nowhere, as GNU's stat falls back to the link. A reference that does not
 * exist is GNU's error, exit 1, and no walk runs; so is a symlink loop
 * under a policy that follows. Returns the paths and null, or an empty
 * list and, for the first reference that does not exist, its place among
 * them and the error line. Mirrors Python's `resolve_same_files`.
 */
export async function resolveSameFiles(
  refs: readonly string[],
  registry: MountRegistry,
  cwd: string,
  statPath: StatPath,
  namespace: Namespace | null = null,
  follow = false,
  utf8 = false,
): Promise<[string[], [number, Uint8Array] | null]> {
  const links = namespace === null ? null : namespace.sessionLinks()
  const paths: string[] = []
  for (const [place, ref] of refs.entries()) {
    if (ref === '') return [[], [place, missingReferenceLine(ref, utf8)]]
    const scope = classifyBarePath(ref, registry, cwd)
    const virtual = typeof scope === 'string' ? ref : scope.virtual
    try {
      const stat = await referenceStat(virtual, statPath, namespace, follow)
      if (stat === null) return [[], [place, missingReferenceLine(ref, utf8)]]
      if (links === null) {
        paths.push(virtual)
        continue
      }
      let led = follow ? links.follow(virtual) : null
      if (led === null || (await statPath(led)) === null) led = links.followParent(virtual)
      paths.push(led)
    } catch (err) {
      if (err instanceof CycleError) return [[], [place, loopReferenceLine(ref, utf8)]]
      throw err
    }
  }
  return [paths, null]
}

export async function resolveNewerRefs(
  refs: readonly string[],
  registry: MountRegistry,
  cwd: string,
  statPath: StatPath,
  namespace: Namespace | null = null,
  follow = false,
  utf8 = false,
): Promise<[number[], Uint8Array | null]> {
  const times: number[] = []
  for (const ref of refs) {
    if (ref === '') return [[], missingReferenceLine(ref, utf8)]
    const scope = classifyBarePath(ref, registry, cwd)
    const virtual = typeof scope === 'string' ? ref : scope.virtual
    let stat: FileStat | null
    try {
      stat = await referenceStat(virtual, statPath, namespace, follow)
    } catch (err) {
      if (err instanceof CycleError) return [[], loopReferenceLine(ref, utf8)]
      throw err
    }
    if (stat === null) return [[], missingReferenceLine(ref, utf8)]
    // A reference with no reported mtime is never "older" than anything:
    // the epoch bound admits every dated entry, which is the most a
    // backend without times can honestly say.
    times.push(isoTimestamp(stat.modified) ?? 0)
  }
  return [times, null]
}
