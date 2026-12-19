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

from stat import S_IFDIR, S_IFMT, S_IFREG, S_IMODE
from typing import Any

from mirage.runtime.python.monty.loader import load_monty_module
from mirage.runtime.stat import posix_stat
from mirage.runtime.types import VFSEntry, VFSStat


def file_type(st: VFSStat | VFSEntry) -> int:
    """Use the row's declared POSIX type, falling back for permission-only modes."""
    return S_IFMT(st.mode or 0) or (S_IFDIR if st.is_dir else S_IFREG)


def is_regular_row(st: VFSStat | VFSEntry) -> bool:
    return file_type(st) == S_IFREG


def is_dir_row(st: VFSStat | VFSEntry) -> bool:
    return file_type(st) == S_IFDIR


def stat_result(st: VFSStat, path: str, prefix: str) -> Any:
    """The guest's `os.stat_result` from the stat every runtime shares.

    An unknown modification time reads as epoch zero, which monty keeps
    rather than substituting the host clock.

    Args:
        st (VFSStat): the mount's row for the path.
        path (str): the path, which names the inode when the row names
            none of its own.
        prefix (str): the owning mount's prefix, which names the device.
    """
    posix = posix_stat(st, path, prefix)
    return load_monty_module().StatResult(
        st_mode=file_type(st) | S_IMODE(posix.mode),
        st_ino=posix.ino,
        st_dev=posix.dev,
        st_nlink=posix.nlink,
        st_uid=posix.uid,
        st_gid=posix.gid,
        st_size=posix.size,
        st_atime=posix.atime_ns / 1_000_000_000,
        st_mtime=posix.mtime_ns / 1_000_000_000,
        st_ctime=posix.ctime_ns / 1_000_000_000,
    )
