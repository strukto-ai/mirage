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

import { BaseVFS } from '../../vfs/base.ts'
import { callNames, declaredCalls } from '../../vfs/call.ts'
import { WRITE_EFFECTS } from '../../vfs/constants.ts'
import { Effect, Target, type VfsCall } from '../../types.ts'

// The ops the namespace answers itself, declared the way `vfsCall` declares
// a VFS function: a link and an extended attribute live on the path's node,
// never in a backend.
export const NAMESPACE_CALLS: ReadonlyMap<string, VfsCall> = new Map(
  (
    [
      ['symlink', Effect.CREATE, Target.LINK],
      ['readlink', Effect.READ, Target.LINK],
      ['getxattr', Effect.READ, Target.ANY],
      ['listxattr', Effect.READ, Target.ANY],
      ['setxattr', Effect.ATTR, Target.ANY],
      ['removexattr', Effect.ATTR, Target.ANY],
    ] as const
  ).map(([name, effect, target]) => [
    name,
    { name, effect, target, creates: false, subtree: false },
  ]),
)

// The built-in functions every mount answers, as `BaseVFS` declares them;
// every op class below is read off these and the namespace's.
const VFS_CALLS = declaredCalls(BaseVFS)
export const CALLS: ReadonlyMap<string, VfsCall> = new Map([...VFS_CALLS, ...NAMESPACE_CALLS])

// The content reads the warm file cache may answer: a cached whole-file
// value can serve them (sliced for ranged reads) without touching the
// backend, subject to the reconciler's consistency check. A call that
// answers for part of a file (first_lines, last_lines, line_count,
// checksum, follow, lines_containing) is neither served from the cache nor
// kept in it; its caller reads a cached file instead.
export const READ_SHORTCUT_OPS: ReadonlySet<string> = new Set([
  'first_lines',
  'last_lines',
  'line_count',
  'checksum',
  'follow',
  'lines_containing',
])
export const DISPATCH_READ_OPS: ReadonlySet<string> = new Set(
  [...callNames(VFS_CALLS, { effects: [Effect.READ], targets: [Target.FILE] })].filter(
    (name) => !READ_SHORTCUT_OPS.has(name),
  ),
)
// The calls whose ENOENT tells a session the file is not there, so its next
// write on a conditional mount asks that it still not be.
export const MISS_OPS: ReadonlySet<string> = new Set([
  ...DISPATCH_READ_OPS,
  ...READ_SHORTCUT_OPS,
  'stat',
])

// The calls that stand in for a whole read of a file. The cache stage answers
// each null for a file the read cache holds, so its caller reads the file
// instead and is served the copy a read would be.
export const READ_STAND_IN_OPS: ReadonlySet<string> = new Set([
  'first_lines',
  'last_lines',
  'line_count',
  'checksum',
])

// The writes a staged mount holds until its unit ends: every one that changes
// a file's bytes, a copy's among them (the bytes of its `dst`). Every other
// change (a folder, a removal, a move, an attribute) lands at once, after the
// held files it touches. Mirrors Python's `HELD_WRITE_OPS`.
export const HELD_WRITE_OPS: ReadonlySet<string> = new Set([
  'write',
  'append',
  'pwrite',
  'truncate',
  'create',
  'copy',
])

// The reads a store answers in its own way, which a unit holding files under
// their path has answered null, so its caller reads the files as a plain
// read does and is served the bytes the unit holds. Mirrors Python's
// `HELD_DECLINED_OPS`.
export const HELD_DECLINED_OPS: ReadonlySet<string> = new Set([
  ...READ_SHORTCUT_OPS,
  'read_tree',
  'walk_tree',
  'search',
  'files_containing',
  'search_files',
])

// Backend mutations that run the dispatcher's post-write bookkeeping:
// file-cache eviction, parent index invalidation, and overlay time
// clearing (plus the observed-mtime stamp for the content writes in
// STAMP_WRITE_OPS). An attribute change keeps its own overlay bookkeeping
// in applySetattr.
export const DISPATCH_WRITE_OPS = callNames(VFS_CALLS, {
  effects: WRITE_EFFECTS.filter((effect) => effect !== Effect.ATTR),
})

// What the admission gates classify as a write (VfsContext.write): every op
// that changes the mount, including the attribute changes and the
// namespace's own writes, which need write admission without joining the
// post-write invalidation path.
export const POLICY_WRITE_OPS = callNames(CALLS, { effects: WRITE_EFFECTS })

// The extended-attribute ops, which the node table answers: what a caller
// sets is stored on the path's node beside the overlay's mode and times.
export const XATTR_OPS: ReadonlySet<string> = new Set([
  'getxattr',
  'listxattr',
  'setxattr',
  'removexattr',
])

// Ops the node table itself answers: a symlink is namespace state with
// no backend behind it, so the dispatcher is the authority for both
// directions (create and readlink) rather than a router to a mount.
export const NAMESPACE_TABLE_OPS = callNames(NAMESPACE_CALLS, { targets: [Target.LINK] })

// Ops the node table answers when the path itself is a link, and only
// then. The name is the whole of what exists there, so forwarding one
// reaches a backend that has never heard of it: an unlink answered
// ENOENT with the link still in the table, and a rename moved nothing.
// `stat` joins them only under `nofollow`, which is how a caller spells
// lstat; a following stat arrives already resolved to its target.
export const LINK_ENTRY_OPS: ReadonlySet<string> = new Set(['unlink', 'rename', 'stat'])

// The attribute fields a setattr op can carry, in one place so the
// requested/residual split and the overlay write read the same names.
export const SETATTR_KEYS = ['mode', 'uid', 'gid', 'atime', 'mtime'] as const

// Ops that change a file's bytes or its name. A store that cannot write in
// place (S3, redis) answers pwrite, append and truncate by reading the file
// and writing it back whole, so two of these on one path at once could each
// put back bytes the other had just replaced; the dispatcher runs them one
// at a time per path, as a kernel's inode lock orders writers to one file.
// A file copy holds both its names, so it never copies a file another
// writer is halfway through.
export const SERIAL_WRITE_OPS = callNames(VFS_CALLS, {
  effects: [Effect.WRITE, Effect.REMOVE, Effect.RENAME, Effect.COPY],
  targets: [Target.FILE, Target.ANY],
})

// Ops whose `dst` holds a copy of what their path holds: the path is read
// and only the `dst` written.
export const COPY_OPS = callNames(VFS_CALLS, { effects: [Effect.COPY] })

// Ops whose `dst` is a name they create: walked as a create, judged as a
// write, and on the mount that serves the path.
export const DESTINATION_OPS: ReadonlySet<string> = new Set(['rename', ...COPY_OPS])

// Ops that open what a name leads to, through a descriptor's own name
// (`/dev/stderr`) to what the descriptor has open.
export const OPENING_OPS: ReadonlySet<string> = new Set([
  'read',
  'write',
  'append',
  'pwrite',
  'truncate',
  'stat',
])

// Ops that take a name, and every name below it, from the file there: a
// redirect writing that file follows a rename and loses it to a removal.
export const UNLINKING_OPS = callNames(VFS_CALLS, { effects: [Effect.REMOVE, Effect.RENAME] })

// Ops that reach everything below their paths: a read-only region or a
// path rule anywhere under one is theirs to answer for.
export const SUBTREE_OPS: ReadonlySet<string> = new Set(
  [...CALLS].filter(([, mark]) => mark.subtree).map(([name]) => name),
)

// Ops a backend answers in one call for what a walk does entry by entry.
// When the command's path rules or a coded policy reach below the path, the
// dispatcher declines them (ENOTSUP; a search answers null) and the caller
// walks, so every entry passes the checks a walk's own calls pass. A hide
// declines them too, except the reads in HIDE_FILTERED_OPS.
export const NATIVE_WALK_OPS: ReadonlySet<string> = new Set([
  ...[...SUBTREE_OPS].filter((name) => name !== 'rename'),
  ...COPY_OPS,
])

// The one-call reads whose answer names every entry it holds: under a hide
// the dispatcher drops each hidden entry from the answer instead of
// declining, which leaves what the walk would see, since a hidden path reads
// as absent everywhere.
export const HIDE_FILTERED_OPS: ReadonlySet<string> = new Set([
  'read_tree',
  'search',
  'files_containing',
  'search_files',
])

// Ops that open the regular file they name with O_CREAT, which answers a
// slash-terminated name (`x/`, `x/./`, only ever a directory) with EISDIR.
export const FILE_CREATE_OPS = callNames(VFS_CALLS, { effects: [Effect.WRITE], creates: true })

// Ops that create the name itself: an existing one answers EEXIST, before a
// trailing slash on it is judged.
export const ENTRY_CREATE_OPS = callNames(CALLS, { effects: [Effect.CREATE] })

// Ops that create the path they name. A hidden target refuses these
// through `hiddenRefusal` with `create` set: EACCES when the directory
// the create lands in is visible (a hidden name there reads as a file
// the session cannot write), ENOENT when that directory is hidden too,
// the same answer every read gives for it. Every other op on a hidden
// path answers ENOENT, the no-name-leak rule.
export const HIDDEN_CREATE_OPS: ReadonlySet<string> = new Set([
  ...FILE_CREATE_OPS,
  ...ENTRY_CREATE_OPS,
])

// Ops that open their path as a directory. Under the caller's `nofollow` a
// link at the final name is ENOTDIR, as open(2) answers a link with
// O_DIRECTORY | O_NOFOLLOW.
export const DIRECTORY_OPEN_OPS: ReadonlySet<string> = new Set([
  'readdir',
  'read_tree',
  'walk_tree',
])

// Ops with lstat semantics: they act on the entry named by the path, so
// no stat surface (dispatch, the Files facade, FUSE) may rewrite their
// operand through the symlink table.
export const NO_FOLLOW_OPS: ReadonlySet<string> = new Set([
  ...callNames(CALLS, { effects: [Effect.REMOVE, Effect.RENAME] }),
  ...callNames(CALLS, { targets: [Target.LINK] }),
])

// Content-writing ops whose completion stamps an observed mtime on the
// namespace node (removals invalidate but must not stamp).
export const STAMP_WRITE_OPS = callNames(VFS_CALLS, { effects: [Effect.WRITE, Effect.CREATE] })
