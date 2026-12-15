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

from mirage.accessor.machine import MachineAccessor
from mirage.core.posix.errors import refusal
from mirage.core.posix.utils import join_root
from mirage.io.types import ByteSource
from mirage.types import PathSpec
from mirage.utils.path import norm, parent
from mirage.utils.quote import single_quote


def machine_path(accessor: MachineAccessor, path: PathSpec) -> str:
    """A mount path's path on the machines.

    Args:
        accessor (MachineAccessor): the mount's machines.
        path (PathSpec): the path on the mount.
    """
    return join_root(accessor.root, path.mount_path)


def mount_prefix(path: PathSpec) -> str:
    """The virtual path of the mount root ``path`` is under.

    Args:
        path (PathSpec): a path on the mount.
    """
    virtual = path.virtual.rstrip("/")
    return norm(virtual[: len(virtual) - len(path.vfs_path)] or "/")


def folder_of(path: PathSpec) -> PathSpec:
    """The folder a name is in, on the same mount; the mount's root for
    a name at the root, and for the root itself.

    Args:
        path (PathSpec): a path on the mount.
    """
    virtual = parent(path.virtual.rstrip("/") or "/")
    key = path.vfs_path.strip("/").rpartition("/")[0]
    if not path.vfs_path.strip("/"):
        virtual = mount_prefix(path)
    return PathSpec(virtual=virtual, directory=parent(virtual), vfs_path=key)


def leaf(path: PathSpec) -> str:
    """The last name of a path on the mount, ``/`` for its root.

    Args:
        path (PathSpec): the path.
    """
    return path.mount_path.rstrip("/").rsplit("/", 1)[-1] or "/"


def virtual_path(
    accessor: MachineAccessor, path: PathSpec, real: str
) -> str | None:
    """The virtual name a path on the machines has on the mount ``path``
    is on; None for one outside the mount's root.

    Args:
        accessor (MachineAccessor): the mount's machines.
        path (PathSpec): a path on the mount.
        real (str): an absolute path on the machines.
    """
    root = accessor.root.rstrip("/")
    if root and real != root and not real.startswith(root + "/"):
        return None
    return norm(f"{mount_prefix(path)}/{real[len(root) :].lstrip('/')}")


async def run_checked(
    accessor: MachineAccessor,
    machine: str,
    command: str,
    path: PathSpec,
    stdin: ByteSource | None = None,
    *,
    bounded: bool = False,
) -> bytes:
    """Run one line on a machine and return its output; a line that
    fails raises the error its first complaint names.

    Args:
        accessor (MachineAccessor): the mount's machines.
        machine (str): the machine's name.
        command (str): the line.
        path (PathSpec): the path a failure names.
        stdin (ByteSource | None): the bytes fed to the line.
        bounded (bool): hold its output to the workspace's memory room,
            for a line that reads a file's content.
    """
    status, out, err = await accessor.run(
        machine, command, stdin, bounded=bounded
    )
    if status != 0 or err:
        raise refusal(path, err)
    return out


def number_word(value: int) -> str:
    """A number as one word of a line a machine's shell reads. Anything
    else is refused: a string from an untyped caller would be read as
    shell text.

    Args:
        value (int): the number.
    """
    if not isinstance(value, int):
        raise TypeError(
            "a machine's line takes an integer here, got "
            f"{type(value).__name__}"
        )
    return str(value)


def in_folder(line: str, target: str, make_parent: bool) -> str:
    """A line that makes a new name, its folder made first when asked.

    Args:
        line (str): the line making the name.
        target (str): the new name's path on the machine.
        make_parent (bool): make its folder there first.
    """
    if not make_parent:
        return line
    folder = target.rsplit("/", 1)[0] or "/"
    return f"mkdir -p -- {single_quote(folder)} && {line}"
