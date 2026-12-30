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

from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass, field

from mirage.commands.builtin.generic.cp.attributes import Keeper
from mirage.commands.builtin.generic.cp.types import (
    CpFlags,
    TransferLinks,
    TransferPolicy,
)
from mirage.commands.builtin.generic.cp.walk import SourceTrees
from mirage.errors.types import FsCondition
from mirage.io.types import ByteSource
from mirage.runtime.types import DispatchFn
from mirage.types import (
    CopyStrategy,
    FileStat,
    NativeMove,
    PathSpec,
    ReaddirFn,
    StatFn,
)


@dataclass(slots=True)
class CpRun:
    """What one cp line copies its sources with, and what it has said.

    Attributes:
        flags (CpFlags): the line's flags.
        strategy (CopyStrategy): the copy capability of the mount.
        stat (StatFn): stats a path; raises when missing.
        following (StatFn): stats a destination through a link at its name.
        readdir (ReaddirFn | None): lists a folder for its backup versions.
        key_of (Callable[[PathSpec], str]): a path's backend storage key.
        policy (TransferPolicy): what a file standing at a target meets.
        trees (SourceTrees): the walks of the sources.
        dst (PathSpec): the destination operand.
        dst_kind (tuple[bool, bool, FsCondition | None]): whether it
            exists, whether it is a directory, and what refused its stat.
        cwd (str): the directory a typed ``--parents`` prefix resolves
            against.
        stdin (ByteSource | None): what a source naming standard input
            has open.
        link_at (Callable | None): the link standing at a target's name.
        copies (TransferLinks | None): the namespace's links; None outside
            a workspace.
        dispatch (DispatchFn | None): the command's dispatcher; None
            outside a workspace.
        device_of (Callable[[str], str] | None): the mount a path lives on.
        keeper (Keeper | None): gives a copy its source's attributes.
        aside (NativeMove | None): renames a target aside for its backup
            where the copy itself moves no bytes.
        unlink (Callable | None): ``--remove-destination``'s removal.
        remove_refused (Callable | None): ``-f``'s removal of a target
            that would not open.
        refuse_link (Callable | None): refuses a file whose ``-l`` link
            cannot be made.
        clone (Callable | None): refuses a file ``--reflink=always`` wants
            cloned.
        reads (Callable | None): told the files a copy is about to read.
        frees_names (bool): whether a link standing at a target makes way
            for the copy: a backup moves it aside, ``--remove-destination``
            removes it.
        whole_trees (bool): whether a fresh directory may be copied in one
            backend call, which no per-entry rule allows.
        guards_created (bool): whether a file this line made is refused as
            the target of a later source.
        errors (list[str]): the lines of stderr.
        warned (int): how many of ``errors`` do not fail the line.
        lines (list[str]): the lines of stdout.
        announced (list[str] | None): ``lines`` where ``-v`` says what was
            copied; None without it.
        first_copy (dict[str, PathSpec]): where each source went first, by
            storage key.
        first_link (dict[str, PathSpec]): the same for a link, by name.
        created (set[str]): the storage keys of the files this line made.
    """

    flags: CpFlags
    strategy: CopyStrategy
    stat: StatFn
    following: StatFn
    readdir: ReaddirFn | None
    key_of: Callable[[PathSpec], str]
    policy: TransferPolicy
    trees: SourceTrees
    dst: PathSpec
    dst_kind: tuple[bool, bool, FsCondition | None]
    cwd: str
    stdin: ByteSource | None
    link_at: Callable[[PathSpec], FileStat | None] | None
    copies: TransferLinks | None
    dispatch: DispatchFn | None
    device_of: Callable[[str], str] | None
    keeper: Keeper | None
    aside: NativeMove | None
    unlink: Callable[[PathSpec], Awaitable[None]] | None
    remove_refused: Callable[[PathSpec], Awaitable[None]] | None
    refuse_link: Callable[[PathSpec, PathSpec], Awaitable[bool]] | None
    clone: Callable[[PathSpec, PathSpec], Awaitable[None]] | None
    reads: Callable[[Iterable[PathSpec]], None] | None
    frees_names: bool
    whole_trees: bool
    guards_created: bool
    errors: list[str]
    warned: int
    lines: list[str]
    announced: list[str] | None
    first_copy: dict[str, PathSpec] = field(default_factory=dict)
    first_link: dict[str, PathSpec] = field(default_factory=dict)
    created: set[str] = field(default_factory=set)
