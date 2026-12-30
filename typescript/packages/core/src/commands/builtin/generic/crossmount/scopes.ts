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
import { FileStat, FileType, PathSpec } from '../../../../types.ts'
import { isFsError } from '../../../../errors/fs.ts'
import { sortedPrefix } from '../../../../utils/key_prefix.ts'
import { parent, respellOne } from '../../../../utils/path.ts'
import { rstripSlash, stripSlash } from '../../../../utils/slash.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import { isStdin } from '../../utils/stream.ts'
import type { WalkBudget } from '../../../../workspace/planner/walk.ts'
import type { Files } from '../../../../workspace/files.ts'
import type { LinkView } from '../../../../view/types.ts'
import { LinkResolver, linkView, mountView } from '../../utils/links.ts'
import { getLogger } from '../../../../utils/log.ts'
import { CycleError } from '../../../../utils/errors.ts'

export type LinkNames = (path: string) => Iterable<string>

const logger = getLogger('mirage.commands.builtin.generic.crossmount.scopes')

/** Reuse visible link names across prefix lookups while resolving targets live. */
export function indexedLinkNames(links: LinkView): LinkNames {
  let probed = false
  let names: string[] | undefined
  return (virtual) => {
    if (!probed) {
      probed = true
      return links.subtree(virtual).map(([path]) => path)
    }
    names ??= links
      .subtree('/')
      .map(([path]) => path)
      .sort(compareCodePoints)
    return sortedPrefix(names, rstripSlash(virtual) + '/')
  }
}

/** Whether the namespace links below an operand can take its walk to another
 * mount. `visible` leaves out hidden mounts, for a caller whose output would
 * tell of one; they still split a walk otherwise. */
export function linksCrossMount(
  virtual: string,
  vfs: Files | undefined,
  budget?: WalkBudget,
  linkNames?: LinkNames,
  visible = false,
): boolean {
  const links = linkView(vfs)
  const mounts = mountView(vfs)
  if (links === undefined || mounts === undefined) return false
  const namesBelow = linkNames ?? indexedLinkNames(links)
  const owner = mounts.rootOf(virtual)
  const below = rstripSlash(virtual) + '/'
  const directories = new Set([virtual])
  const processedLinks = new Set<string>()
  for (const directory of directories) {
    for (const link of namesBelow(directory)) {
      if (processedLinks.has(link)) continue
      processedLinks.add(link)
      let target: string
      try {
        target = links.resolve(link)
      } catch (error) {
        if (!(error instanceof CycleError)) throw error
        logger.debug?.(`cannot determine search owner for ${link}: ${error.message}`)
        continue
      }
      if (
        (mounts.rootOf(target) !== owner && budget?.stoppedAt(target) !== true) ||
        (visible ? mounts.visibleDescendants(target) : mounts.descendants(target)).some(
          (root) => budget?.stoppedAt(root) !== true,
        )
      )
        return true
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
  budget?: WalkBudget,
  linkNames?: LinkNames,
): boolean {
  return (
    mountView(vfs)
      ?.descendants(virtual)
      .some((root) => budget?.stoppedAt(root) !== true) === true ||
    (followLinks && linksCrossMount(virtual, vfs, budget, linkNames))
  )
}

type Admit = (path: PathSpec, stat: FileStat) => boolean | Promise<boolean>

/** Check parents in walk order, so a pruned directory is never listed. */
async function wayAdmitted(admit: Admit, top: string, start: PathSpec): Promise<boolean> {
  const trail: string[] = []
  for (let name = parent(start.virtual); name !== top; name = parent(name)) trail.push(name)
  for (const name of trail.reverse()) {
    const folder = new FileStat({ name, type: FileType.DIRECTORY })
    if (!(await admit(PathSpec.fromStrPath(name), folder))) return false
  }
  return true
}

/** The boundaries left for the dispatcher after one owner searches. */
function* wholeStarts(
  held: PathSpec,
  vfs: Files | undefined,
  linkNames: LinkNames | undefined,
): Iterable<PathSpec> {
  const mounts = mountView(vfs)
  if (mounts === undefined) return
  const owner = mounts.rootOf(held.virtual)
  for (const start of mountStarts(held, vfs).slice(1)) {
    if (mounts.rootOf(parent(start.virtual)) === owner) yield start
  }
  const links = linkView(vfs)
  if (links === undefined || linkNames === undefined) return
  const below = rstripSlash(held.virtual) + '/'
  for (const link of linkNames(held.virtual)) {
    if (mounts.rootOf(parent(link)) !== owner) continue
    let target: string
    try {
      target = links.resolve(link)
    } catch (error) {
      if (!(error instanceof CycleError)) throw error
      logger.debug?.(`cannot determine search owner for ${link}: ${error.message}`)
      continue
    }
    if (mounts.rootOf(target) === owner) {
      // Starts inside the operand are already covered above.
      if (target === held.virtual || target.startsWith(below)) continue
      if (
        mounts.visibleDescendants(target).length === 0 &&
        !linksCrossMount(target, vfs, undefined, linkNames, true)
      )
        continue
    }
    yield new PathSpec({
      virtual: link,
      directory: link,
      vfsPath: stripSlash(link),
      rawPath: respellOne(link, held.virtual, held.rawPath),
    })
  }
}

/** Lazily partition an operand into maximal scopes with one owner.
 * Expand directories that reach mount boundaries or need per-file routing.
 * Listings come through the dispatcher so shadowed entries stay hidden.
 * `known` is what a stat of `path` itself, not following a link, already
 * answered (the row, or the error it met), so it is not asked again.
 * `descend` is the command's own walk of an operand that has to be split, in
 * place of listing it here. A directory whose mount searches it with a command
 * of its own (`searchesWhole`) goes to that one whole, as on a line of its own,
 * and the mounts below follow it. */
export async function* ownedScopes(
  path: PathSpec,
  dispatch: DispatchFn,
  vfs: Files | undefined,
  admit: Admit,
  walked = false,
  followLinks = false,
  ancestors: readonly string[] = [],
  splitDirectory?: (virtual: string) => boolean,
  budget?: WalkBudget,
  linkNames?: LinkNames,
  followedRoot?: string,
  known?: FileStat | Error,
  descend?: (path: PathSpec) => AsyncIterable<OwnedScope>,
  searchesWhole?: (virtual: string) => boolean,
): AsyncIterable<OwnedScope> {
  if (path.walkError !== null || isStdin(path)) {
    yield { path, walked }
    return
  }
  let entries: string[]
  let target = path.virtual
  try {
    const links = followLinks ? linkView(vfs) : undefined
    if (links !== undefined) linkNames ??= indexedLinkNames(links)
    const resolver = links === undefined ? null : new LinkResolver(links, dispatch, '/')
    target = followedRoot ?? path.virtual
    if (resolver !== null) target = resolver.target(target)
    const stopped = budget?.stoppedAt(target) === true
    if (stopped && !crossesOwners(target, vfs, followLinks, budget, linkNames)) return
    if (known instanceof Error) throw known
    let stat: FileStat
    if (known !== undefined && !walked && followedRoot === undefined) {
      stat = known
    } else {
      const [info] = await dispatch('stat', path, [], {
        nofollow: walked || followedRoot === undefined,
      })
      stat = info as FileStat
    }
    if (resolver !== null && stat.type === FileType.SYMLINK) stat = await resolver.stat(target)
    if (walked && !(await admit(path, stat))) return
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
      !(
        stopped ||
        followedRoot !== undefined ||
        crossesOwners(target, vfs, followLinks, undefined, linkNames) ||
        splitDirectory?.(target) === true
      )
    ) {
      yield {
        path,
        walked,
        stat,
        ...(target === path.virtual ? {} : { resolveHint: PathSpec.fromStrPath(target) }),
        ...(budget !== undefined && walked && stat.type === FileType.FILE
          ? { chargeWalkFile: budget.fileCharge(target) }
          : {}),
      }
      return
    }
    if (searchesWhole?.(target) === true) {
      yield {
        path,
        walked,
        stat,
        ...(target === path.virtual ? {} : { resolveHint: PathSpec.fromStrPath(target) }),
      }
      const held = new PathSpec({
        virtual: target,
        directory: target,
        vfsPath: stripSlash(target),
        rawPath: path.rawPath,
      })
      if (followLinks) ancestors = [...ancestors, target]
      for (const start of wholeStarts(held, vfs, followLinks ? linkNames : undefined)) {
        if (!(await wayAdmitted(admit, target, start))) continue
        yield* ownedScopes(
          start,
          dispatch,
          vfs,
          admit,
          true,
          followLinks,
          ancestors,
          splitDirectory,
          budget,
          linkNames,
          undefined,
          undefined,
          descend,
          searchesWhole,
        )
      }
      return
    }
    if (descend !== undefined) {
      yield* descend(path)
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
    const name = rstripSlash(entry).split('/').at(-1) ?? ''
    const virtual = rstripSlash(path.virtual) + '/' + name
    const child = new PathSpec({
      virtual,
      directory: virtual,
      vfsPath: stripSlash(virtual),
      rawPath: respellOne(virtual, path.virtual, path.rawPath),
      dotted:
        followedRoot !== undefined && path.dotted !== null
          ? rstripSlash(path.dotted) + '/' + name
          : null,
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
      linkNames,
      followedRoot === undefined ? undefined : rstripSlash(target) + '/' + name,
      undefined,
      undefined,
      searchesWhole,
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
        logger.debug?.(`cannot list ${virtual}: ${String(err)}`)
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
