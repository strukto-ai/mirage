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

import { S_IFMT } from '../../../utils/constants.ts'
import { posixStat } from '../../stat.ts'
import type { VFSStat } from '../../types.ts'
import type { MontyFsBits } from './loader.ts'
import { S_IFDIR, S_IFREG } from '../../../stdlib/stat.ts'

/**
 * The row's type bits, the one rule every answer derived from a mode
 * reads.
 *
 * monty's own `StatResult` keeps whatever type bits the mode carries
 * and ORs in a default only when it carries none, so a backend
 * reporting a character device (`/dev/null`) or a symlink stays one
 * and a backend reporting permissions alone still yields a mode
 * `S_ISDIR` can mask. Deriving the type from `isDir` alone reported
 * every such row regular.
 *
 * Args:
 *   st: the mount's row for the path.
 */
function fileType(st: VFSStat): number {
  const declared = st.mode & S_IFMT
  return declared !== 0 ? declared : st.isDir ? S_IFDIR : S_IFREG
}

/** Whether the row is a regular file: python's `S_ISREG` of its mode. */
export function isRegularRow(st: VFSStat): boolean {
  return fileType(st) === S_IFREG
}

/** Whether the row is a directory: python's `S_ISDIR` of its mode. */
export function isDirRow(st: VFSStat): boolean {
  return fileType(st) === S_IFDIR
}

/**
 * One mount row as the guest's stat fields, spelled the way CPython
 * spells them because the guest reads them by those names, from the
 * stat every runtime shares (`posixStat`), so an inode, a device, a
 * link count or an owner is the same number on every runtime. An
 * unknown modification time reads as epoch zero rather than the host
 * clock. Mirrors `python/mirage/runtime/python/monty/stat.py`.
 *
 * Args:
 *   st: the mount's row for the path.
 *   path: the path, which names the inode when the row names none.
 *   prefix: the owning mount's prefix, which names the device.
 */
export function statFields(st: VFSStat, path: string, prefix: string) {
  const posix = posixStat(st, path, prefix)
  return {
    st_mode: fileType(st) | (posix.mode & 0o7777),
    st_ino: posix.ino,
    st_dev: posix.dev,
    st_nlink: posix.nlink,
    st_uid: posix.uid,
    st_gid: posix.gid,
    st_size: posix.size,
    st_atime: posix.atimeMs / 1000,
    st_mtime: posix.mtimeMs / 1000,
    st_ctime: posix.ctimeMs / 1000,
  }
}

/**
 * The guest-side `os.stat_result` for one row.
 *
 * Wrapped in the engine's `ClassInstance` rather than returned bare:
 * a plain object converts structurally and arrives as a dict, so
 * `st.st_size` raised AttributeError. The wrapper
 * sends the object as a class instance with
 * its own name, so attribute access and `repr` both read as CPython's.
 * The sequence half of a real `stat_result` does not cross: the guest
 * cannot subscript, iterate or take `len` of the answer, because the
 * JS input encoder cannot construct a NamedTuple node. The protocol
 * supports it, and Python sends a real `StatResult`; the JS engine
 * cannot send that value back. This also prevents `os.chdir()`, which
 * requires a native NamedTuple stat result to validate the directory.
 *
 * Args:
 *   bits: the loaded engine's pieces.
 *   st: the mount's row for the path.
 *   path: the path, which names the inode.
 *   prefix: the owning mount's prefix, which names the device.
 */
export function statResult(bits: MontyFsBits, st: VFSStat, path: string, prefix: string): object {
  return new bits.ClassInstance(statFields(st, path, prefix), {
    name: 'stat_result',
    eagerAttrs: 'all',
  })
}
