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

import type { OwnedScope } from './types.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import { FileType, PathSpec, type FileStat } from '../../../../types.ts'
import { isFsError } from '../../../../errors/fs.ts'
import { sortedPrefix } from '../../../../utils/key_prefix.ts'
import { CycleError, respellOne } from '../../../../utils/path.ts'
import { rstripSlash, stripSlash } from '../../../../utils/slash.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import { isStdin } from '../../utils/stream.ts'
import type { WalkBudget } from '../../utils/tree.ts'
import type { Files } from '../../../../workspace/files.ts'
import { LinkResolver, linkView, mountView } from '../../utils/links.ts'

/** Whether the namespace links below an operand can take its walk to another mount. */
export function linksCrossMount(virtual: string, vfs: Files | undefined): boolean {
  const links = linkView(vfs)
  const mounts = mountView(vfs)
  if (links === undefined || mounts === undefined) return false
  const owner = mounts.rootOf(virtual)
  const below = rstripSlash(virtual) + '/'
  const directories = new Set([virtual])
  let ownerLinks: string[] | undefined
  for (const directory of directories) {
    let candidates: Iterable<string>
    if (directory === virtual) {
      candidates = links.subtree(directory).map(([link]) => link)
    } else {
      ownerLinks ??= links
        .subtree(owner)
        .map(([link]) => link)
        .sort(compareCodePoints)
      candidates = sortedPrefix(ownerLinks, rstripSlash(directory) + '/')
    }
    for (const link of candidates) {
      let target: string
      try {
        target = links.resolve(link)
      } catch (error) {
        if (error instanceof CycleError) continue
        throw error
      }
      if (mounts.rootOf(target) !== owner || mounts.descendants(target).length > 0) return true
      if (!target.startsWith(below)) directories.add(target)
    }
  }
  return false
}

/** Whether walking this effective path can reach another owner. */
export function crossesOwners(
  virtual: string,
  vfs: Files | undefined,
  followLinks: boolean,
): boolean {
  return (
    (mountView(vfs)?.descendants(virtual).length ?? 0) > 0 ||
    (followLinks && linksCrossMount(virtual, vfs))
  )
}

/** Lazily partition an operand into maximal scopes with one owner.
 * Expand directories that reach mount boundaries or need per-file routing.
 * Listings come through the dispatcher so shadowed entries stay hidden. */
export async function* ownedScopes(
  path: PathSpec,
  dispatch: DispatchFn,
  vfs: Files | undefined,
  admit: (path: PathSpec, stat: FileStat) => boolean,
  walked = false,
  followLinks = false,
  ancestors: readonly string[] = [],
  splitDirectory?: (virtual: string) => boolean,
  budget?: WalkBudget,
): AsyncIterable<OwnedScope> {
  if (path.walkError !== null || isStdin(path)) {
    yield { path, walked }
    return
  }
  let entries: string[]
  let target = path.virtual
  try {
    const links = followLinks ? linkView(vfs) : undefined
    const resolver = links === undefined ? null : new LinkResolver(links, dispatch, '/')
    target = resolver?.target(path.virtual) ?? path.virtual
    const stopped = budget?.stoppedAt(target) === true
    if (stopped && !crossesOwners(target, vfs, followLinks)) return
    const [info] = await dispatch('stat', path, [], { nofollow: true })
    let stat = info as FileStat
    if (resolver !== null && stat.type === FileType.SYMLINK) stat = await resolver.stat(target)
    if (walked && !admit(path, stat)) return
    if (target !== path.virtual) {
      // Registered handlers can read directly by backend key.
      await dispatch('stat', path, [], { admit_only: true })
    }
    if (followLinks && stat.type === FileType.DIRECTORY && ancestors.includes(target)) {
      yield { path, walked, warning: `grep: ${path.rawPath}: warning: recursive directory loop\n` }
      return
    }
    if (
      stat.type !== FileType.DIRECTORY ||
      !(stopped || crossesOwners(target, vfs, followLinks) || splitDirectory?.(target) === true)
    ) {
      if (budget !== undefined && walked && stat.type === FileType.FILE) {
        const before = budget.stopped.length
        if (!budget.spend(target)) {
          for (const line of budget.stopped.slice(before)) {
            yield { path, walked, diagnostic: `grep: ${line}\n` }
          }
          return
        }
      }
      yield target === path.virtual
        ? { path, walked, stat }
        : { path, walked, stat, resolveHint: PathSpec.fromStrPath(target) }
      return
    }
    entries = (await dispatch('readdir', path))[0] as string[]
  } catch (error) {
    if (!isFsError(error)) throw error
    yield { path, walked, error: error as Error }
    return
  }
  if (followLinks) ancestors = [...ancestors, target]
  for (const entry of entries) {
    const virtual =
      path.virtual.replace(/\/$/, '') + '/' + (entry.replace(/\/$/, '').split('/').at(-1) ?? '')
    const child = new PathSpec({
      virtual,
      directory: virtual,
      vfsPath: stripSlash(virtual),
      rawPath: respellOne(virtual, path.virtual, path.rawPath),
    })
    yield* ownedScopes(
      child,
      dispatch,
      vfs,
      admit,
      true,
      followLinks,
      ancestors,
      splitDirectory,
      budget,
    )
  }
}

/**
 * The operand, then each visible mount root below it, as start points.
 *
 * Each start is one mount's own part of the operand's tree: the operand's
 * mount answers for everything but the mounts inside it, and every mount
 * below answers from its root, spelled as the operand was typed. A hidden
 * mount is never a start, though it still shadows the parent backend's keys.
 */
export function mountStarts(path: PathSpec, vfs: Files | undefined): PathSpec[] {
  const mounts = mountView(vfs)
  if (path.walkError !== null || mounts === undefined) return [path]
  return [
    path,
    ...mounts.visibleDescendants(path.virtual).map(
      (root) =>
        new PathSpec({
          virtual: root,
          directory: root,
          vfsPath: stripSlash(root),
          rawPath: respellOne(root, path.virtual, path.rawPath),
        }),
    ),
  ]
}

/** Which start points a walk from their operand reaches.
 * A walk that cannot read a directory never sees what lies inside it,
 * mounts included. A start below a part whose run failed therefore counts
 * only when every directory from that part down to it lists through the
 * dispatcher; every other start counts as it is. */
export async function reached(
  paths: readonly PathSpec[],
  starts: readonly (readonly [number, PathSpec])[],
  failed: readonly boolean[],
  dispatch: DispatchFn,
): Promise<boolean[]> {
  const key = (index: number, virtual: string): string =>
    `${String(index)}\0${rstripSlash(virtual) || '/'}`
  const broken = new Set(
    starts.filter((_, i) => failed[i] === true).map(([index, start]) => key(index, start.virtual)),
  )
  const listed = new Map<string, boolean>()
  const lists = async (virtual: string): Promise<boolean> => {
    let known = listed.get(virtual)
    if (known === undefined) {
      try {
        await dispatch('readdir', PathSpec.fromStrPath(virtual))
        known = true
      } catch (err) {
        console.warn(`cannot list ${virtual}: ${String(err)}`)
        known = false
      }
      listed.set(virtual, known)
    }
    return known
  }
  const found: boolean[] = []
  for (const [index, start] of starts) {
    const path = paths[index]
    const base = rstripSlash(path?.virtual ?? '')
    const parts = stripSlash(start.virtual.slice(base.length)).split('/').slice(0, -1)
    const trail = [
      base || '/',
      ...parts.map((_, end) => `${base}/${parts.slice(0, end + 1).join('/')}`),
    ]
    const hit = trail.findIndex((d) => broken.has(key(index, d)))
    let reach = true
    if (start !== path && hit >= 0) {
      for (const virtual of trail.slice(hit)) {
        reach = await lists(virtual)
        if (!reach) break
      }
    }
    found.push(reach)
  }
  return found
}
