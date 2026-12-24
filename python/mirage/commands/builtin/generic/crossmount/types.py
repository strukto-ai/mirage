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

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from enum import Enum, StrEnum
from typing import NamedTuple

from mirage.commands.config import AggregateFn, WalkScopeCharge
from mirage.io import IOResult
from mirage.io.types import ByteSource
from mirage.types import FileStat, PathSpec
from mirage.workspace.planner.walk import WalkFileCharge

OperandOrigin = Callable[[PathSpec], PathSpec | None]


class Strategy(Enum):
    """How a cross-mount command combines per-mount work.

    STREAM: ``cmd files...`` is equivalent to ``cat files... | cmd``, so
    each operand's raw bytes come from a native flagless ``cat`` on its
    owning mount and one native run of the real command consumes the
    merged stream.
    FANOUT: output is per-operand (filename-keyed lines or blocks), so the
    command runs natively once per operand on its owning mount and the
    outputs combine in operand order.
    RELAY: one run has to see every operand at once -- because their
    data must colocate (copy targets, diff sides), or because the layout
    is decided across the whole line (ls sorts and heads its operands
    together) -- so per-path primitives relay through the dispatcher and
    the shared generic does the work.
    """

    STREAM = "stream"
    FANOUT = "fanout"
    RELAY = "relay"


class Cmd(StrEnum):
    """Cross-mount capable command names.

    StrEnum members compare and hash as their plain string values, so
    ``cmd_name == Cmd.CP`` and ``cmd_name in RELAY_COMMANDS`` accept the
    raw ``str`` the executor passes.
    """

    CAT = "cat"
    NL = "nl"
    SORT = "sort"
    CUT = "cut"
    SED = "sed"
    REV = "rev"
    GREP = "grep"
    RG = "rg"
    HEAD = "head"
    TAIL = "tail"
    WC = "wc"
    DU = "du"
    FILE = "file"
    MD5 = "md5"
    MD5SUM = "md5sum"
    B2SUM = "b2sum"
    SHA1SUM = "sha1sum"
    SHA224SUM = "sha224sum"
    SHA256SUM = "sha256sum"
    SHA384SUM = "sha384sum"
    SHA512SUM = "sha512sum"
    STAT = "stat"
    STRINGS = "strings"
    TAC = "tac"
    LS = "ls"
    FIND = "find"
    RM = "rm"
    RMDIR = "rmdir"
    UNLINK = "unlink"
    TOUCH = "touch"
    MKDIR = "mkdir"
    TEE = "tee"
    CP = "cp"
    MV = "mv"
    DIFF = "diff"
    CMP = "cmp"
    AWK = "awk"
    BC = "bc"
    LINK = "link"
    SYNC = "sync"
    PASTE = "paste"
    COMM = "comm"
    JOIN = "join"
    TAR = "tar"
    UNZIP = "unzip"
    ZIP = "zip"
    REALPATH = "realpath"


CrossResult = tuple[ByteSource | None, IOResult]

RunSingle = Callable[..., Awaitable[CrossResult]]


class OperandRun(NamedTuple):
    scope: PathSpec
    data: bytes
    io: IOResult


@dataclass(frozen=True, slots=True)
class OwnedScope:
    path: PathSpec
    walked: bool = False
    stat: FileStat | None = None
    error: OSError | None = None
    diagnostic: str | None = None
    walk_root: str | None = None
    warning: str | None = None
    resolve_hint: PathSpec | None = None
    charge_walk_read: WalkScopeCharge | None = None
    charge_walk_file: WalkFileCharge | None = None
    # ripgrep maps the file rather than reads it, as the whole line decides.
    mapped: bool = False


@dataclass(frozen=True, slots=True)
class OperandMount:
    """One path operand of a line, as the workspace resolved it.

    What deciding whether a line crosses mounts needs, resolved by the
    caller so the decision reads no mount table.

    Args:
        path (PathSpec): the operand.
        mount (str | None): the prefix of the mount that owns it, None
            outside every mount.
        aggregate (AggregateFn | None): the reducer of what the line's
            command resolves to on that mount, None where it resolves
            nothing or a command without one.
        nests (bool): whether a mount sits below the operand.
    """

    path: PathSpec
    mount: str | None
    aggregate: AggregateFn | None = None
    nests: bool = False
