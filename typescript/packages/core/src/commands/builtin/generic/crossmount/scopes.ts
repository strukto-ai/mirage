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
import { CycleError, respellOne } from '../../../../utils/path.ts'
import { rstripSlash, stripSlash } from '../../../../utils/slash.ts'
import { isStdin } from '../../utils/stream.ts'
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
  for (const directory of directories) {
    for (const [link] of links.subtree(directory)) {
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
): AsyncIterable<OwnedScope> {
  if (path.walkError !== null || isStdin(path)) {
    yield { path, walked }
    return
  }
  let entries: string[]
  try {
    const [info] = await dispatch('stat', path, [], { nofollow: true })
    let stat = info as FileStat
    let target: string | null = null
    if (followLinks && stat.type === FileType.SYMLINK) {
      const links = linkView(vfs)
      if (links !== undefined) {
        const resolver = new LinkResolver(links, dispatch, '/')
        target = resolver.target(path.virtual)
        stat = await resolver.stat(target)
      }
    }
    if (walked && !admit(path, stat)) return
    if (target !== null) {
      // Rewriting the operand would otherwise drop the link from admission.
      await dispatch('stat', path, [], { admit_only: true })
      const { virtual, directory, vfsPath } = PathSpec.fromStrPath(target)
      path = new PathSpec({ virtual, directory, vfsPath, rawPath: path.rawPath })
    }
    if (followLinks && stat.type === FileType.DIRECTORY && ancestors.includes(path.virtual)) {
      yield { path, walked, warning: `grep: ${path.rawPath}: warning: recursive directory loop\n` }
      return
    }
    const boundaries = mountView(vfs)?.descendants(path.virtual) ?? []
    if (
      stat.type !== FileType.DIRECTORY ||
      !(
        boundaries.length > 0 ||
        (followLinks && linksCrossMount(path.virtual, vfs)) ||
        splitDirectory?.(path.virtual) === true
      )
    ) {
      yield { path, walked, stat }
      return
    }
    entries = (await dispatch('readdir', path))[0] as string[]
  } catch (error) {
    if (!isFsError(error)) throw error
    yield { path, walked, error: error as Error }
    return
  }
  if (followLinks) ancestors = [...ancestors, path.virtual]
  for (const entry of entries) {
    const virtual =
      path.virtual.replace(/\/$/, '') + '/' + (entry.replace(/\/$/, '').split('/').at(-1) ?? '')
    const child = new PathSpec({
      virtual,
      directory: virtual,
      vfsPath: stripSlash(virtual),
      rawPath: respellOne(virtual, path.virtual, path.rawPath),
    })
    yield* ownedScopes(child, dispatch, vfs, admit, true, followLinks, ancestors, splitDirectory)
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
