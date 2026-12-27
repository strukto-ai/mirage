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

// The modes git records in a tree. It reads only the owner execute bit to
// choose between the two regular ones, and a mount that reports no mode at all
// stages the ordinary one. A symlink is its own object type, and its blob is
// the target string rather than anything the target holds; symlinks are
// namespace state in mirage, so that mode is only ever reached through the
// name plane.
export const REGULAR = 0o100644
export const EXECUTABLE = 0o100755
export const SYMLINK = 0o120000
export const OWNER_EXECUTE = 0o100
// The part of a tree entry's mode that is a permission: what a restored
// entry's own bits are set from, the object type above it being the mount's
// business rather than the tree's.
export const PERMISSION_BITS = 0o777
/** The bits a file renders with while none are set on it, 0666 under the default umask. */
export const UNSET_PERMISSIONS = 0o644
// The same mode as `SYMLINK`, in the spelling a tree entry carries. The index
// records a number and a tree records git's octal string, so both spellings
// are real here and neither is a stand-in for the other.
export const SYMLINK_MODE = '120000'
/**
 * A gitlink: the commit another repository is checked out at. It is not an
 * object this repository holds, so nothing about it is written into the working
 * tree; git only makes sure a directory stands at the name.
 */
export const GITLINK_MODE = '160000'
// The same mode as `GITLINK_MODE`, as the index records it.
export const GITLINK = 0o160000
export const UNMERGED = 'U'
// What `--ignore-submodules` leaves out of a submodule's changes: nothing,
// untracked files in it, every uncommitted change in it, or all of them.
export const IGNORE_NONE = 'none'
export const IGNORE_UNTRACKED = 'untracked'
export const IGNORE_DIRTY = 'dirty'
export const IGNORE_ALL = 'all'
// The modes of a regular file and an executable one, as a tree entry spells
// them.
export const REGULAR_MODE = '100644'
export const EXECUTABLE_MODE = '100755'
// A subtree's mode, as a tree entry spells it.
export const TREE = 0o040000
export const TREE_MODE = TREE.toString(8).padStart(6, '0')
// The object types git knows, in its own order.
export const OBJECT_TYPES = ['blob', 'tree', 'commit', 'tag'] as const

// The symbolic ref every verb resolves first.
export const HEAD = 'HEAD'

// git's default funcname: the nearest earlier line that starts with a letter,
// "_" or "$" names a hunk, trimmed of the only four bytes git's own ctype
// calls blank.
export const FUNCNAME_START = /^[A-Za-z_$]/
export const GIT_SPACE: ReadonlySet<number> = new Set([0x20, 0x09, 0x0a, 0x0d])

// The directory (or, in a linked worktree, the file) a checkout keeps its
// repository under.
export const GIT_DIR = '.git'

// Where the object database keeps loose objects and packs, the suffix of a
// pack's index, and how many hex digits of an id name the directory a loose
// object is filed under.
export const OBJECTS_DIR = 'objects'
export const PACK_DIR = 'objects/pack'
export const IDX_SUFFIX = '.idx'
export const FANOUT_LEN = 2

// A pack is read a block at a time, the last few blocks kept, so the many
// small objects side by side cost one read; and the bytes of resolved packed
// objects one invocation keeps, so the bases a run of deltas shares are
// rebuilt once, which also bounds the delta bases a stored pack's indexing
// keeps.
export const PACK_BLOCK = 1 << 16
export const PACK_BLOCKS = 16
export const PACK_CACHE_BYTES = 2 * 1024 * 1024

// The commits a shallow repository holds without their parents, and the label
// git decorates each of them with.
export const SHALLOW_FILE = 'shallow'
export const GRAFTED = 'grafted'

// The pretty kinds a placeholder template spells, and the kinds that end every
// entry with a newline rather than separating entries by one.
export const TEMPLATE_KINDS: readonly string[] = ['format', 'tformat']
export const TERMINATED_KINDS: readonly string[] = ['oneline', 'tformat']

// What `%m` prints: `<` for a commit on the left side of an `A...B`, `-` for
// one that bounds the walk and `>` for any other.
export const LEFT_MARK = '<'
export const RIGHT_MARK = '>'
export const BOUNDARY_MARK = '-'

// The rules a short ref name is tried against, in the order gitrevisions(7)
// lists them.
// The names git reads as a file in the git directory rather than under
// refs/: FETCH_HEAD, ORIG_HEAD, MERGE_HEAD and their kind.
export const ROOT_REF = /^[A-Z_]+_HEAD$/

export const DWIM_RULES = [
  '{}',
  'refs/{}',
  'refs/tags/{}',
  'refs/heads/{}',
  'refs/remotes/{}',
  'refs/remotes/{}/HEAD',
]

// The branch a new repository, or a clone whose remote names no usable HEAD,
// starts on when nothing says otherwise.
export const DEFAULT_BRANCH = 'master'
export const LOGS_DIR = 'logs'

// Where a repository keeps a directory for each linked worktree, and the file
// in it that says where that worktree is.
export const WORKTREES = 'worktrees'
export const GITDIR_FILE = 'gitdir'

// What makes a word a pattern git reads as a path unseen: one of these with no
// backslash before it (git 2.50.1).
export const WILDCARD = /^(?:[^\\]|\\.)*?[*?[]/s
