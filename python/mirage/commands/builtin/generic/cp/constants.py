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

from mirage.types import CopyDeref, FileType

UPDATE_MODES = ("all", "none", "none-fail", "older")
# What --sparse and --reflink take, in the order cp lists each.
SPARSE_MODES = ("never", "auto", "always")
REFLINK_MODES = ("auto", "always", "never")
CONTEXT_IGNORED = (
    "cp: warning: ignoring --context; it requires an SELinux-enabled kernel"
)
# What --preserve and --no-preserve name, in the order cp lists them.
PRESERVE_ATTRS = (
    "mode",
    "timestamps",
    "ownership",
    "links",
    "context",
    "xattr",
    "all",
)
# What -p and a bare --preserve keep; -a keeps every one.
DEFAULT_KEEP = frozenset({"mode", "ownership", "timestamps"})
ALL_KEEP = frozenset(PRESERVE_ATTRS) - {"all"}
NO_SELINUX = (
    "cp: cannot preserve security context without an SELinux-enabled kernel"
)
# What cp's option loop checks as it takes each option, in the order typed.
LOOP_CHECKED = (
    "update",
    "sparse",
    "reflink",
    "context",
    "preserve",
    "no_preserve",
    "target_directory",
)
SPECIAL_FILE_NOUNS = {
    FileType.FIFO: "fifo",
    FileType.CHAR_DEVICE: "special file",
    FileType.BLOCK_DEVICE: "special file",
    FileType.SOCKET: "special file",
}

# Each option of cp's link policy, and what it asks for; the last typed
# wins (coreutils 9.7: `-L -P` copies the link, `-P -L` what it names).
DEREF_OPTIONS = {
    "dereference": CopyDeref.ALWAYS,
    "no_dereference": CopyDeref.NEVER,
    "H": CopyDeref.COMMAND_LINE,
    "d": CopyDeref.NEVER,
    "archive": CopyDeref.NEVER,
}
