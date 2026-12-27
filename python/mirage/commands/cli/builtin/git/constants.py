# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import re
from string import ascii_letters

from dulwich.refs import Ref

# The modes git records in a tree. It reads only the owner execute bit
# to choose between the two regular ones, and a mount that reports no
# mode at all stages the ordinary one. A symlink is its own object
# type, and its blob is the target string rather than anything the
# target holds; symlinks are namespace state in mirage, so that mode is
# only ever reached through the name plane.
REGULAR = 0o100644
EXECUTABLE = 0o100755
SYMLINK = 0o120000
# A gitlink: the commit another repository is checked out at. It is not
# an object this repository holds, so nothing about it is written into
# the working tree; git only makes sure a directory stands at the name.
GITLINK = 0o160000
UNMERGED = "U"
# What ``--ignore-submodules`` leaves out of a submodule's changes: nothing,
# untracked files in it, every uncommitted change in it, or all of them.
IGNORE_NONE = "none"
IGNORE_UNTRACKED = "untracked"
IGNORE_DIRTY = "dirty"
IGNORE_ALL = "all"
# A subtree, which git spells 40000 in a tree object and 040000 when it
# prints one.
TREE = 0o040000
TREE_MODE = f"{TREE:06o}"
GITLINK_MODE = f"{GITLINK:06o}"
OWNER_EXECUTE = 0o100
# The part of a tree entry's mode that is a permission: what a restored
# entry's own bits are set from, the object type above it being the
# mount's business rather than the tree's.
PERMISSION_BITS = 0o777
# The bits a file renders with while none are set on it, 0666 under the
# default umask.
UNSET_PERMISSIONS = 0o644

# The object types git knows, in its own order.
OBJECT_TYPES = ("blob", "tree", "commit", "tag")

# The symbolic ref every verb resolves first, and the ref-space spelling
# dulwich takes for it.
HEAD = "HEAD"
HEAD_REF = Ref(b"HEAD")

# git's default funcname: the nearest earlier line that starts with a
# letter, "_" or "$" names a hunk, trimmed of the only four bytes git's
# own ctype calls blank.
FUNCNAME_START = frozenset(ascii_letters + "_$")
GIT_SPACE = b" \t\n\r"

# The directory (or, in a linked worktree, the file) a checkout keeps
# its repository under.
GIT_DIR = ".git"

# Where the object database keeps loose objects and packs, the suffix
# of a pack's index, and how many hex digits of an id name the
# directory a loose object is filed under.
OBJECTS_DIR = "objects"
PACK_DIR = "objects/pack"
IDX_SUFFIX = ".idx"
FANOUT_LEN = 2

# A pack is read a block at a time, the last few blocks kept, so the many
# small objects side by side cost one read; and the bytes of delta bases a
# stored pack's indexing keeps, past which the furthest are let go and
# rebuilt when next needed.
PACK_BLOCK = 1 << 16
PACK_BLOCKS = 16
PACK_CACHE_BYTES = 2 * 1024 * 1024

# The commits a shallow repository holds without their parents, and
# the label git decorates each of them with.
SHALLOW_FILE = "shallow"
GRAFTED = "grafted"

# The pretty kinds a placeholder template spells, and the kinds that end
# every entry with a newline rather than separating entries by one.
TEMPLATE_KINDS = ("format", "tformat")
TERMINATED_KINDS = ("oneline", "tformat")

# What ``%m`` prints: ``<`` for a commit on the left side of an ``A...B``,
# ``-`` for one that bounds the walk and ``>`` for any other.
LEFT_MARK = "<"
RIGHT_MARK = ">"
BOUNDARY_MARK = "-"

# The rules a short ref name is tried against, in the order
# gitrevisions(7) lists them.
# The names git reads as a file in the git directory rather than under
# refs/: FETCH_HEAD, ORIG_HEAD, MERGE_HEAD and their kind.
ROOT_REF = re.compile(r"[A-Z_]+_HEAD")

DWIM_RULES = (
    "{}",
    "refs/{}",
    "refs/tags/{}",
    "refs/heads/{}",
    "refs/remotes/{}",
    "refs/remotes/{}/HEAD",
)

# The branch a new repository, or a clone whose remote names no usable
# HEAD, starts on when nothing says otherwise.
DEFAULT_BRANCH = "master"
LOGS_DIR = "logs"

# Where a repository keeps a directory for each linked worktree, and the
# file in it that says where that worktree is.
WORKTREES = "worktrees"
GITDIR_FILE = "gitdir"

# What makes a word a pattern git reads as a path unseen: one of these with
# no backslash before it (git 2.50.1).
WILDCARD = re.compile(r"(?:[^\\]|\\.)*?[*?\[]", re.DOTALL)
