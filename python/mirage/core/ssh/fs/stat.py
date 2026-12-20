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

import asyncssh

from mirage.accessor.ssh import SSHAccessor
from mirage.core.posix.utils import join_root
from mirage.core.ssh.constants import SFTP_KINDS
from mirage.core.ssh.fingerprint import token_of
from mirage.errors.fs import eacces, enoent, exdev
from mirage.types import FileStat, FileType, PathSpec
from mirage.utils.dates import epoch_to_iso, wall_ns
from mirage.utils.filetype import content_type_for_path
from mirage.utils.key_prefix import mounted_path
from mirage.utils.path import posix_normpath
from mirage.utils.stat_view import mode_type


def attrs_to_file_stat(
    name: str, attrs: asyncssh.SFTPAttrs, now_ns: int
) -> FileStat:
    """A remote inode's attributes as ``stat`` renders them.

    Fields setattr applies natively (mode, times) read from the remote
    inode, so external chmod/utime stays visible, mirroring disk.
    Ownership can never be applied natively (chown over SFTP needs
    privileges), so it lives wholly in the namespace overlay; server-side
    uid/gid numbers would also be machine-dependent noise. A directory
    has no rendered byte length, so its size is None whatever the remote
    inode reports.

    Args:
        name (str): the entry's name.
        attrs (asyncssh.SFTPAttrs): its attributes, links followed.
        now_ns (int): this host's wall clock, read before the request.
    """
    kind = (
        SFTP_KINDS.get(attrs.type)
        or mode_type(attrs.permissions or 0)
        or FileType.FILE
    )
    mod_str = epoch_to_iso(attrs.mtime) if attrs.mtime is not None else ""
    return FileStat(
        name=name,
        size=None if kind == FileType.DIRECTORY else attrs.size,
        modified=mod_str,
        fingerprint=(
            token_of(attrs.size, attrs.mtime, now_ns)
            if kind == FileType.FILE
            else None
        ),
        type=kind,
        content=content_type_for_path(name) if kind == FileType.FILE else None,
        mode=(
            attrs.permissions & 0o7777
            if attrs.permissions is not None
            else None
        ),
        atime=epoch_to_iso(attrs.atime) if attrs.atime is not None else None,
    )


async def stat(
    accessor: SSHAccessor,
    path_spec: PathSpec,
) -> FileStat:
    virtual = path_spec.virtual
    path = path_spec.mount_path
    sftp = await accessor.sftp()
    now_ns = wall_ns()
    try:
        attrs = await sftp.stat(join_root(accessor.config.root, path))
    except asyncssh.SFTPPermissionDenied as exc:
        raise eacces(virtual) from exc
    except asyncssh.SFTPNoSuchFile:
        raise enoent(virtual)
    return attrs_to_file_stat(
        path.rstrip("/").rsplit("/", 1)[-1] or "/", attrs, now_ns
    )


async def realpath(accessor: SSHAccessor, path: PathSpec) -> tuple[PathSpec]:
    """Return the remote link destination as a filterable virtual path.

    Args:
        accessor (SSHAccessor): the mount's connection.
        path (PathSpec): the path to resolve on the remote server.
    """
    sftp = await accessor.sftp()
    try:
        root = posix_normpath(await sftp.realpath(accessor.config.root))
        remote = posix_normpath(
            await sftp.realpath(join_root(root, path.mount_path))
        )
    except asyncssh.SFTPPermissionDenied as exc:
        raise eacces(path) from exc
    except asyncssh.SFTPNoSuchFile as exc:
        raise enoent(path) from exc
    prefix = root.rstrip("/") + "/"
    if not root.startswith("/") or (
        remote != root and not remote.startswith(prefix)
    ):
        raise exdev(path)
    key = "" if remote == root else remote[len(prefix) :]
    return (mounted_path(path, "/" + key),)
