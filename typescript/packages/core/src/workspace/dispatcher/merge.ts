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

import { isFsError, isMissError, walkDeclined } from '../../errors/fs.ts'
import { Checked, type HeldRow, StatAnswer, type TreeEntry } from '../../rs/namespace.ts'
import { rstripSlash } from '../../stdlib/str.ts'
import { FileStat, FileType, type PathSpec, type Visibility } from '../../types.ts'
import { Made } from '../../utils/dates.ts'
import { hiddenUnder, visibleLinks } from '../../utils/hidden.ts'
import { getLogger } from '../../utils/log.ts'
import { mergeReaddir, namespaceListing } from '../../view/namespace_view.ts'
import type { MountEntry } from '../mount/mount.ts'
import type { Namespace } from '../mount/namespace/namespace.ts'
import { answerPaths, patched, visibleAnswer, visibleEntries } from './answers.ts'
import { type Call, spelledUnder } from './call.ts'
import { HIDE_FILTERED_OPS } from './constants.ts'
import { sees } from './reader.ts'

const logger = getLogger('mirage.workspace.dispatcher.merge')

/**
 * What `mount`'s store holds at the folder `name` the namespace adds below
 * `path`: nothing there says the folder is the namespace's, and a folder the
 * store cannot be asked about is left to the store's count. Mirrors Python's
 * `_folder_held`.
 */
async function folderHeld(mount: MountEntry, path: string, name: string): Promise<number> {
  const base = rstripSlash(path)
  try {
    const held = (await mount.call('stat', `${base}/${name}`)) as FileStat
    return held.type === FileType.DIRECTORY ? Checked.DIRECTORY : Checked.OTHER
  } catch (err) {
    if (isMissError(err)) return Checked.MISSING
    if (!isFsError(err)) throw err
    logger.debug?.(`${base}/${name} not checked: ${String(err)}`)
    return Checked.UNCHECKED
  }
}

/**
 * Lays the namespace over what a backend answers: the child mounts and links
 * below a listing, the fields set on a row, and the names a session may not
 * see. Mirrors Python's `NamespaceMerge`.
 */
export class NamespaceMerge {
  // When the namespace was made, the time of a folder only it holds.
  private readonly made = new Made()

  constructor(private readonly namespace: Namespace) {}

  /**
   * Merge the namespace into a backend answer and drop hidden names.
   *
   * A listing gains the child mounts and links the namespace holds below
   * it and loses every name the session hides; a stat gains the attribute
   * overlay recorded at its path. Mirrors Python's NamespaceMerge.filter.
   */
  filter(call: Call, result: unknown): unknown {
    if (
      (call.name === 'readdir' || (call.name === 'read_tree' && call.kwargs?.level === true)) &&
      Array.isArray(result)
    ) {
      return spelledUnder(
        call,
        visibleEntries(
          mergeReaddir(
            call.vis,
            result,
            this.namespace.mountPrefixes(),
            this.namespace,
            call.path.virtual,
          ),
          call.path.virtual,
          call.vis,
        ),
      )
    }
    if (call.name === 'read_tree' && result instanceof Map) {
      result = this.treeRows(
        call,
        this.withLinks(call.path, result as Map<string, FileStat>, call.vis),
      )
    }
    // A tree read keys its entries below the path. files_containing names
    // each hit by its own path, so check every hit.
    if (
      HIDE_FILTERED_OPS.has(call.name) &&
      call.name !== 'search_files' &&
      result !== null &&
      result !== undefined &&
      (call.name !== 'read_tree' || hiddenUnder(call.vis, call.path.virtual))
    ) {
      return visibleAnswer(call.name, call.vis, call.path, result)
    }
    return result
  }

  /**
   * A custom function's answer as the session may see it. A list of paths,
   * or of records with a `path`, loses what the session hides, as a
   * `files_containing` answer does. Any other answer cannot be told apart
   * from what it names, so it is declined while the session hides anything
   * under the call's path. No answer reveals nothing. Mirrors Python's
   * NamespaceMerge.custom_answer.
   */
  customAnswer(call: Call, mount: MountEntry, result: unknown): unknown {
    if (result === null || result === undefined) return result
    const named = answerPaths(result)
    if (named !== null) {
      return (result as unknown[]).filter((_, i) => sees(call.vis, this.namespace, named[i] ?? ''))
    }
    if (hiddenUnder(call.vis, call.path.virtual))
      throw walkDeclined(mount.vfs.name, call.name, call.path)
    return result
  }

  /**
   * A stat its store answered (`row`, null for a miss) as the dispatcher
   * answers it: the fields the namespace sets laid over the row
   * (`Namespace.statAnswer`), or the directory it makes where the store
   * holds nothing; null where the miss stands. A folder the namespace adds
   * to a directory is asked of the store, as the answer asks for it.
   * Mirrors Python's NamespaceMerge.stat_row.
   */
  async statRow(call: Call, mount: MountEntry, row: unknown): Promise<unknown> {
    if (row !== null && !(row instanceof FileStat)) return row
    const held: HeldRow | null =
      row === null
        ? null
        : [row.type === FileType.DIRECTORY, row.name === '/', row.modified !== null, row.nlink]
    let checked: number[] = []
    for (;;) {
      const answer = this.namespace.statAnswer(
        call.path.virtual,
        call.visConfig ?? null,
        held,
        checked,
      )
      if (answer[0] === StatAnswer.MISSING) return null
      if (answer[0] !== StatAnswer.CHECK) {
        const base =
          row ?? new FileStat({ name: '', type: FileType.DIRECTORY, modified: this.made.iso() })
        return patched(base, answer[1])
      }
      checked = []
      for (const name of answer[1]) checked.push(await folderHeld(mount, call.path.virtual, name))
    }
  }

  /**
   * A stat the namespace answers itself (a link's own row, a directory no
   * mount serves) on the device `virtual` is on (`Namespace.device`), as the
   * stats of a backend are (`statRow`). Anything but a stat passes
   * unchanged. Mirrors Python's NamespaceMerge.on_device.
   */
  onDevice(name: string, virtual: string, result: unknown): unknown {
    if (name !== 'stat' || !(result instanceof FileStat)) return result
    return result.with({ dev: this.namespace.device(virtual) })
  }

  /**
   * The namespace's own answer for a path no backend serves.
   *
   * Child mounts and symlinks are structure the dispatcher owns, so a
   * directory that exists only because a mount or link sits below it
   * still lists and stats. Null for any other op, or when the
   * namespace knows nothing at `virtual`.
   */
  namespaceAnswer(
    name: string,
    virtual: string,
    vis: Visibility | null,
  ): string[] | FileStat | null {
    if (name === 'readdir') {
      return namespaceListing(vis, this.namespace.mountPrefixes(), this.namespace, virtual)
    }
    if (name === 'stat') {
      const made = this.namespace.namespaceStat(virtual, vis)
      if (made === null) return null
      const [named, nlink] = made
      return new FileStat({
        name: named,
        type: FileType.DIRECTORY,
        modified: this.made.iso(),
        nlink,
      })
    }
    return null
  }

  /**
   * A subtree read with the fields the namespace sets on each row
   * (`Namespace.treeAnswer`): a link for each mount point a directory in it
   * holds that the read does not, as a stat counts one, the overlay, and the
   * device. Mirrors Python's NamespaceMerge._tree_rows.
   */
  private treeRows(call: Call, tree: Map<string, FileStat>): Map<string, FileStat> {
    const entries: TreeEntry[] = []
    for (const [rel, row] of tree) entries.push([rel, row.modified !== null, row.nlink])
    const fields = this.namespace.treeAnswer(call.path.virtual, call.visConfig ?? null, entries)
    const out = new Map<string, FileStat>()
    let index = 0
    for (const [rel, row] of tree) {
      const held = fields[index++]
      out.set(rel, held === undefined ? row : patched(row, held))
    }
    return out
  }

  /**
   * A subtree read with the links the namespace holds below `path` on the
   * same mount, each as the link it is. No backend stores a link, so a walk
   * that reads the subtree in one call meets them only here, as a listing
   * meets them in `readdir`; a link that leads where the session cannot see
   * is left out, as a listing leaves it out. A link shadows what the backend
   * holds at its name and below it, as a stat of the name answers the link.
   * Mirrors Python's NamespaceMerge._with_links.
   */
  private withLinks(
    path: PathSpec,
    tree: Map<string, FileStat>,
    vis: Visibility | null,
  ): Map<string, FileStat> {
    const base = rstripSlash(path.virtual)
    const owner = this.namespace.tryMountFor(path.virtual)
    const links = this.namespace.symlinkTargets()
    const merged = new Map(tree)
    const candidates = this.namespace
      .linkStatsBelow(path.virtual)
      .filter(([virtual]) => this.namespace.tryMountFor(virtual) === owner)
    const visible = visibleLinks(
      vis,
      candidates.map(([virtual]) => virtual),
      links,
    )
    for (const [index, [virtual, row]] of candidates.entries()) {
      if (!visible[index]) continue
      const rel = virtual.slice(base.length + 1)
      if (merged.has(rel)) {
        for (const key of [...merged.keys()]) if (key.startsWith(`${rel}/`)) merged.delete(key)
      }
      merged.set(rel, row)
    }
    return merged
  }
}
