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

# The names git reads as a file in the git directory rather than under
# refs/: FETCH_HEAD, ORIG_HEAD, MERGE_HEAD and their kind.
ROOT_REF = re.compile(r"[A-Z_]+_HEAD")

# The rules a short ref name is tried against, in the order
# gitrevisions(7) lists them.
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

# How a status row and ``--diff-filter`` letter each kind of change.
MODIFIED = "M"
ADDED = "A"
DELETED = "D"
TYPE_CHANGED = "T"
UNTRACKED = "?"
IGNORED = "!"

# git's own two rename knobs: a pair counts as a rename at 60% shared content,
# and the search is abandoned entirely once the add-by-delete matrix would
# exceed 200 by 200. Matching both is what makes mirage give up exactly where
# git gives up rather than answer differently.
RENAME_THRESHOLD = 60

# git's three untracked modes. "normal" names an untracked directory once
# instead of everything inside it, "all" names every file, and "no" leaves
# them out and is the reason the mode is threaded into the walk rather than
# filtered afterwards: not reporting them means not looking for them, which is
# the whole saving.
UNTRACKED_NO = "no"
UNTRACKED_NORMAL = "normal"
UNTRACKED_ALL = "all"

# A folder's own ignore file, and the repository's under its git directory.
GITIGNORE = ".gitignore"
INFO_EXCLUDE = "info/exclude"

# The hex digits of a whole object id and one spelled out, the fewest an
# abbreviated one keeps, whatever width is asked, and the id that stands for
# no object.
FULL_SHA = 40
HEX_ID = re.compile(r"[0-9a-f]{40}")
MINIMUM_ABBREV = 4
ZERO = b"0" * FULL_SHA

# What a move of HEAD or a new branch records in the reflog. There is no
# committer there, only a ref moving, so the stated identity commit uses is
# reused.
IDENTITY = b"mirage <mirage@localhost>"

# How the reflog spells a move from one branch or commit to another.
CHECKOUT_MOVE = "checkout: moving from "

# Where refs live under the git directory, the prefix of each kind, and what a
# symbolic ref's file starts with. git follows five of those in a row before
# it gives up.
REFS_DIR = "refs"
BRANCH_PREFIX = "refs/heads/"
TAG_PREFIX = "refs/tags/"
REMOTE_PREFIX = "refs/remotes/"
SYMREF_PREFIX = "ref: "
MAX_SYMREF_DEPTH = 5

# What a remote adds to a tag's name to list the commit under it.
PEELED = "^{}"

# The object types a revision can be asked to peel to.
COMMIT_TYPE = "commit"
TREE_TYPE = "tree"
TAG_TYPE = "tag"

# ``A..B`` hides A and walks B; a third dot walks both and hides only what
# they share. A leading caret hides one revision on its own, and ``@{`` opens
# a reflog selector.
RANGE = ".."
NEGATION = "^"
SELECTOR_OPEN = "@{"

# The options that name refs rather than one revision, and those that change
# how the revisions after them walk: ``unsorted`` is the order ``--no-walk``
# may be asked to keep.
ALL_REFS = "--all"
EXCLUDE_OPTION = "--exclude"
NOT_OPTION = "--not"
NO_WALK = "--no-walk"
DO_WALK = "--do-walk"
UNSORTED = "unsorted"

# The pathspec magic words ``ls-files --exclude`` reads apart.
TOP = "top"
LITERAL = "literal"

# The side of a patch that does not exist, and the lines a hunk shows around a
# change.
DEV_NULL = "/dev/null"
HUNK_CONTEXT = 3

# What a combined diff's mode line starts with; ``log --graph`` prints that
# line with no graph in front of it.
COMBINED_MODE = "mode "

# A diffstat is 80 columns wide when the output is not a terminal, and a file
# reads as binary when its first 8000 bytes hold a NUL.
STAT_WIDTH = 80
BINARY_SNIFF = 8000

# How ``status`` and ``branch`` name a HEAD on no branch, and what ``commit``
# says for a first commit when it prints the report.
DETACHED_AT = "HEAD detached at "
DETACHED_FROM = "HEAD detached from "
NO_BRANCH = "Not currently on any branch."
INITIAL_COMMIT = "Initial commit"

# git's word-for-word warning when HEAD leaves a branch, kept verbatim. It is
# the only thing telling a caller that commits made from here become
# unreachable once HEAD moves again, and an agent that has read this text
# before should not have to read a paraphrase of it.
DETACHED_ADVICE = """You are in 'detached HEAD' state. You can look around, \
make experimental
changes and commit them, and you can discard any commits you make in this
state without impacting any branches by switching back to a branch.

If you want to create a new branch to retain commits you create, you may
do so (now or later) by using -c with the switch command. Example:

  git switch -c <new-branch-name>

Or undo this operation with:

  git switch -

Turn off this advice by setting config variable advice.detachedHead to false
"""

# What git says of a remote it could not reach.
UNREACHABLE = (
    "fatal: Could not read from remote repository.\n\n"
    "Please make sure you have the correct access rights\n"
    "and the repository exists."
)

# The stream a usage block is printed on.
STDOUT = "stdout"
STDERR = "stderr"

# The end-of-options marker, which the parser consumes.
MARKER = "--"

# How a config file escapes a value, and the bits of the integer ``config
# --type=int`` prints.
VALUE_ESCAPES = {"\n": "\\n", "\t": "\\t", '"': '\\"', "\\": "\\\\"}
WIDE_INT_BITS = 63
