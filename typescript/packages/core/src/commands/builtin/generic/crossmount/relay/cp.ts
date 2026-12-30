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

import type { ByteSource } from '../../../../../io/types.ts'
import type { PathSpec } from '../../../../../types.ts'
import { cpGeneric } from '../../cp/cp.ts'
import type { CrossResult } from '../types.ts'
import type { DispatchFn } from '../../../../../runtime/types.ts'
import { flatScopes, parentFollowed, statOp, transferPrimitives } from '../utils.ts'
import type { FlagValue } from '../../../../spec/types.ts'
import type { LinkView, MountView } from '../../../../../view/types.ts'
import { FlagView } from '../../../../spec/flag_view.ts'
import { specOf } from '../../../../spec/builtins.ts'
import { rstripSlash } from '../../../../../utils/slash.ts'
import { readerOf, type Files } from '../../../../../workspace/files.ts'
import type { NamespaceReader } from '../../../../../workspace/dispatcher/reader.ts'
import { linkLocation, linkView, mountView, typedLink } from '../../../utils/links.ts'
import { dispatchedReadTree, subtreeWalk } from '../../../../../workspace/planner/walk.ts'
import { callerSignal } from '../../../../../context/session_context.ts'
import type { ReadTree } from '../../../../../workspace/planner/types.ts'
import { parseFlags } from '../../cp/flags.ts'

// List a directory for cp -x: a mount root below the operands is empty, so
// the copy makes the mount point and reads nothing on the other filesystem,
// as GNU's --one-file-system does.
function ownFilesystem(
  readdir: (p: PathSpec) => Promise<string[]>,
  mounts: MountView,
  starts: ReadonlySet<string>,
  path: PathSpec,
): Promise<string[]> {
  if (!starts.has(path.virtual) && mounts.isRoot(path.virtual)) return Promise.resolve([])
  return readdir(path)
}

// The links below a directory that cp -x reaches: none under a mount root its
// listing leaves empty, at or below the directory.
function ownLinks(
  links: LinkView,
  mounts: MountView,
  starts: ReadonlySet<string>,
  directory: string,
): ReturnType<LinkView['subtree']> {
  const below = `${rstripSlash(directory)}/`
  return links.subtree(directory).filter(([virtual]) => {
    const root = rstripSlash(mounts.rootOf(virtual)) || '/'
    return starts.has(root) || !`${root}/`.startsWith(below)
  })
}

// The mount a name sits on, as link(2) finds it: the links above the name
// followed, the name itself kept. Mirrors Python's _device_of.
function deviceOf(reader: NamespaceReader, mounts: MountView, virtual: string): string {
  return mounts.rootOf(parentFollowed(reader, virtual))
}

// Whether a source is copied without a read: it and its target sit on one
// mount once the links above both are followed, and that mount's store copies.
// Mirrors Python's _duplicates.
function duplicates(
  reader: NamespaceReader,
  mounts: MountView,
  src: PathSpec,
  target: PathSpec,
): boolean {
  const here = parentFollowed(reader, src.virtual)
  const there = parentFollowed(reader, target.virtual)
  return mounts.rootOf(here) === mounts.rootOf(there) && mounts.answers(here, 'copy')
}

/**
 * A subtree read as `cp -x` uses it: none of a mount root that is no operand
 * (`starts`), which `ownFilesystem` lists as empty. Mirrors Python's
 * `_own_tree`.
 */
function ownTree(readTree: ReadTree, mounts: MountView, starts: ReadonlySet<string>): ReadTree {
  return (path, limit, level, remainingDepth) =>
    !starts.has(path.virtual) && mounts.isRoot(path.virtual)
      ? Promise.resolve(null)
      : readTree(path, limit, level, remainingDepth)
}

// Copy operands that span mounts via the shared generic cp. Pure wiring: the
// generic runs in its primitive (no native copy) mode, reading from the
// source mount and writing to the destination mount through dispatch-relayed
// primitives.
export async function runCp(
  scopes: PathSpec[],
  flagKwargs: Record<string, FlagValue>,
  dispatch: DispatchFn,
  // Maps an operand to its storage identity so two prefixes over one
  // store compare equal.
  storageKey?: (path: PathSpec) => string,
  // The namespace's links, which a copy that does not follow them recreates
  // by name.
  vfs?: Files,
  // The working directory a typed link source resolves against.
  cwd = '/',
  // Where -i reads its answers.
  stdin: ByteSource | null = null,
  // Told the files the command is about to read, in order.
  reads?: (files: readonly PathSpec[]) => void,
): Promise<CrossResult> {
  const flat = flatScopes(scopes)
  const stat = statOp(dispatch)
  const fl = new FlagView(flagKwargs, specOf('cp'))
  const view = mountView(vfs)
  const mounts = fl.asBool('one_file_system') ? view : undefined
  const starts = new Set(scopes.map((s) => s.virtual))
  const strategy = transferPrimitives(dispatch)
  if (mounts !== undefined) {
    const { readdir } = strategy
    strategy.readdir = (p) => ownFilesystem(readdir, mounts, starts, p)
  }
  const nsLinks = linkView(vfs)
  const links: LinkView | undefined =
    mounts === undefined || nsLinks === undefined
      ? nsLinks
      : { ...nsLinks, subtree: (d) => ownLinks(nsLinks, mounts, starts, d) }
  const wholeTree = dispatchedReadTree(
    dispatch,
    view,
    links === undefined ? null : (virtual) => linkLocation(links, virtual),
    true,
  )
  const readTree = mounts === undefined ? wholeTree : ownTree(wholeTree, mounts, starts)
  const signal = callerSignal()
  return cpGeneric(
    flat,
    stat,
    strategy,
    parseFlags(fl),
    storageKey,
    undefined,
    links === undefined ? undefined : (p: PathSpec) => typedLink(links, p, cwd),
    links === undefined
      ? undefined
      : {
          links,
          dispatch,
          cwd,
          relay: strategy,
          relayStat: stat,
        },
    stdin,
    dispatch,
    undefined,
    cwd,
    vfs === undefined || view === undefined
      ? undefined
      : (path: string) => deviceOf(readerOf(vfs), view, path),
    vfs === undefined || view === undefined
      ? undefined
      : (src: PathSpec, target: PathSpec) => duplicates(readerOf(vfs), view, src, target),
    reads,
    view?.concurrentReads,
    view?.rootOf,
    () => subtreeWalk(readTree, strategy.readdir, stat, view, signal),
    view?.answers.bind(view),
  )
}
