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

import { DIR_MODE, FILE_MODE, LINK_MODE, S_IFMT } from '../../../utils/constants.ts'
import { posixStat } from '../../stat.ts'
import type { VFSEntry, VFSStat } from '../../types.ts'
import type { FSAttr, FSNode } from './types.ts'
import { S_IFCHR } from '../../../stdlib/stat.ts'

/** Whether a mode is a character device's, which the tree keeps and no mount does. */
export function isCharDevice(mode: number): boolean {
  return (mode & S_IFMT) === S_IFCHR
}

/**
 * The mode a row places its node with: a link's own, else the row's, else
 * a directory's or a file's by the row's flag.
 *
 * Args:
 *   row: the mount's row for the name.
 */
export function nodeMode(row: VFSStat | VFSEntry): number {
  return row.isLink === true ? LINK_MODE : (row.mode ?? (row.isDir ? DIR_MODE : FILE_MODE))
}

/**
 * A device node's row, which the tree answers itself: a device is not
 * mount content.
 *
 * Args:
 *   node: the device node.
 */
export function deviceRow(node: FSNode): VFSStat {
  return {
    size: 0,
    isDir: false,
    mode: node.mode,
    uid: node.uid ?? 0,
    gid: node.gid ?? 0,
    rdev: node.rdev,
    atimeMs: node.atime,
    mtimeMs: node.mtime,
  }
}

/**
 * Emscripten's stat of one node, from the stat every runtime shares
 * (`posixStat`), so an inode, a device, a link count or an owner is the
 * same number on every runtime. A node whose name went reports no link,
 * and the change time is the tree's own.
 *
 * Args:
 *   row: the mount's row for the node.
 *   node: the node described.
 *   path: the name its inode is reported under.
 *   prefix: the owning mount's prefix, which names the device.
 */
export function fsAttr(row: VFSStat, node: FSNode, path: string, prefix: string): FSAttr {
  const posix = posixStat(row, path, prefix)
  return {
    dev: posix.dev,
    ino: posix.ino,
    mode: posix.mode,
    nlink: node.unlinked === true ? 0 : posix.nlink,
    uid: posix.uid,
    gid: posix.gid,
    rdev: posix.rdev,
    size: posix.size,
    atime: new Date(posix.atimeMs),
    mtime: new Date(posix.mtimeMs),
    ctime: new Date(node.ctime),
    blksize: posix.blksize,
    blocks: posix.blocks,
  }
}

/**
 * Keep the owner a mount's row reports on the node `getattr` reads; the
 * owner and the group each on its own, since a chown may set either.
 *
 * Args:
 *   node: the node to update.
 *   row: the mount's row for it.
 */
export function takeOwner(node: FSNode, row: VFSStat | VFSEntry): void {
  if (typeof row.uid === 'number') node.uid = row.uid
  if (typeof row.gid === 'number') node.gid = row.gid
}
