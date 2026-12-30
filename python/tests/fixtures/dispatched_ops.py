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

import dataclasses
from typing import Any

from mirage.cache.index import NULL_INDEX
from mirage.context import Caller, current_caller
from mirage.policy import Action, Deny, Policy, VfsContext
from mirage.policy.types import EntryGate
from mirage.runtime.python.monty import MontyRuntime
from mirage.types import MountMode, PathSpec
from mirage.utils.key_prefix import mounted_path
from mirage.vfs.base import VFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.mount.spec import Mount


def path_of(virtual: str) -> PathSpec:
    return PathSpec(
        virtual=virtual,
        directory=virtual.rsplit("/", 1)[0] or "/",
        vfs_path="",
        raw_path=virtual,
        resolved=True,
    )


class CachingRAM(RAMVFS):
    caches_reads = True


class SearchedRAM(RAMVFS):
    """A RAM mount whose searches answer every file it holds and whose
    walk guard keeps the count it is handed."""

    def __init__(self) -> None:
        super().__init__()
        self.counted: list[int | None] = []

    async def files_containing(
        self, path, text, *, whole_word, ignore_case, index=NULL_INDEX
    ):
        return [mounted_path(path, key) for key in self._store.files]

    async def before_full_walk(self, path, *, files=None, index=NULL_INDEX):
        self.counted.append(files)


def searched() -> SearchedRAM:
    vfs = SearchedRAM()
    vfs._store.dirs.update({"/d", "/d/secret"})
    vfs._store.files.update({"/d/a.txt": b"a\n", "/d/secret/b.txt": b"b\n"})
    return vfs


class DenyLocked(Policy):
    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        if ctx.path.virtual.startswith("/data/locked/"):
            return Deny("locked\n")
        return None


async def ruled(
    rules: dict[str, Any],
    vfs: VFS | Mount | None = None,
    hide: tuple[str, ...] = (),
    write: str | None = None,
) -> Workspace:
    """A workspace holding a folder ``/r/box``, whose session ``s`` runs
    under command rules.

    Args:
        rules (dict[str, Any]): the session's ``commands``.
        vfs (VFS | Mount | None): what ``/r`` mounts; None for RAM.
        hide (tuple[str, ...]): the paths hidden from the session.
        write (str | None): the workspace's write policy.
    """
    ws = Workspace(
        {"/r": vfs or RAMVFS()},
        mode=MountMode.EXEC,
        machines=[MontyRuntime()],
        profiles={"s": {"commands": rules, "paths": {"hide": list(hide)}}},
        **({} if write is None else {"write": write}),
    )
    made = await ws.shell(
        "mkdir -p /r/box/in /r/empty /r/full && cd /r/box && echo k > key && "
        "echo d > in/deep && ln -s in link && echo o > /r/full/key"
    )
    assert made.exit_code == 0, made.stderr
    ws.create_session("s", profile="s")
    return ws


async def tree(ws: Workspace) -> bytes | None:
    found = await ws.shell("find /r | sort; cat /r/box/key /r/full/key")
    assert found.exit_code == 0, found.stderr
    return found.stdout


def by_command(gate: EntryGate) -> Caller:
    """The caller of an op a command makes, with ``gate``: what its bound
    dispatch passes.

    Args:
        gate (EntryGate): the command's gate.
    """
    return dataclasses.replace(current_caller(), rule_gate=gate)
