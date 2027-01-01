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

from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from typing import Any

from mirage.observe.record import OpRecord
from mirage.types import Limit, MountMode, PathSpec


@dataclass
class MountRow:
    """What the ``Files`` facade knows about one mount.

    Args:
        prefix (str): the mount prefix.
        resource_type (str): the VFS name, recorded on each op.
        mode (MountMode): the mount's access mode.
        sizes_always_known (bool): mirrors ``VFS.sizes_always_known``;
            read by the fskit mount guard, which cannot serve a VFS that
            sizes files only on read.
        sole_writer (bool): mirrors ``VFS.sole_writer``; read by
            mirage-fuse's server, which lets its client keep such a
            mount's answers until a change is pushed.
        renders (Callable[[str | None], bool] | None): mirrors
            ``Mount.renders``: whether a read of a filetype returns a
            rendering rather than the stored bytes.
        anchor (bool): the scratch root: the one the workspace adds when
            no mount claims ``/``, or one a restore marks as such.
        visible (Callable[[str | None], bool] | None): whether the
            session a call through a facade of the given session id runs
            as (None: the default facade) is told of the mount at all,
            None for always (a session's own documents mount answers it).
        searchable (tuple[str, ...] | None): the mount VFS's
            ``searchable`` globs, the files its ``files_containing``
            answers for; None for every file.
        unsearchable (tuple[str, ...]): the mount VFS's
            ``unsearchable`` names, which its search leaves out.
        walk_limit (int): the mount VFS's ``walk_limit``, -1
            for no cap.
        search_limit (int | None): backend limit for indexed candidates,
            or None to share the walk limit.
        search_inline_bytes (int | None): the mount VFS's
            ``search_inline_bytes``, None for the usual budget.
        command_limits (Mapping[str, Limit]): the mount's own command
            limits.
        workspace_limits (Mapping[str, Limit]): the workspace's, which
            a command's walk resolves through beside the mount's.
        calls (frozenset[str]): the functions the mount's VFS answers
            itself: each dispatcher call it defines, and ``read_range``
            when the backend accepts byte windows.
        local (bool): the mount lists from its own store (its VFS's
            ``local``), so listing a folder costs no request.
        named_pipes (bool): a name there may be a pipe another process
            writes (its VFS's ``named_pipes``).
        keeps_listings (bool): the mount keeps listings past the command
            that fetched them (an index ttl above zero), so a stat it
            answers may come from one as it was then.
        keeps_stat (Callable[[str], Awaitable[bool]] | None): whether the
            mount's kept listings answer a stat of a path, which then asks
            the backend nothing.
        keeps_bodies (bool): the mount serves a file's bytes from the
            workspace's file cache without asking the backend first
            (reads cached under ``read: bounded``), so a read may answer
            bytes older than a stat taken beside it.
        storage (str): where the mount's bytes live (``Mount.storage``).
        pinned (Callable[[str], bool] | None): whether the mount pins a
            path to an older version (a restore's revisions), whose
            length a stat does not give; None for none pinned.
    """

    prefix: str
    resource_type: str
    mode: MountMode
    sizes_always_known: bool = False
    sole_writer: bool = False
    renders: Callable[[str | None], bool] | None = None
    anchor: bool = False
    visible: Callable[[str | None], bool] | None = None
    searchable: tuple[str, ...] | None = None
    unsearchable: tuple[str, ...] = ()
    walk_limit: int = -1
    search_limit: int | None = None
    search_inline_bytes: int | None = None
    command_limits: Mapping[str, Limit] = field(default_factory=dict)
    workspace_limits: Mapping[str, Limit] = field(default_factory=dict)
    calls: frozenset[str] = frozenset()
    local: bool = False
    named_pipes: bool = False
    keeps_listings: bool = False
    keeps_stat: Callable[[str], Awaitable[bool]] | None = None
    keeps_bodies: bool = False
    concurrent_reads: int = 1
    pinned: Callable[[str], bool] | None = None
    storage: str = ""

    @property
    def default_limit(self) -> Limit:
        """The bottom layer of a command's limit here: the mount's
        ``walk_limit``."""
        return Limit(walk_limit=self.walk_limit)


@dataclass
class ExecutionNode:
    """A node in the execution tree capturing per-command stderr and exit code.

    Args:
        command (str | None): Leaf command string, None for operators.
        op (str | None): Operator ("|", ";", "&&", "||"), None for leaf nodes.
        stderr (bytes): This node's stderr output.
        exit_code (int): This node's exit code.
        children (list[ExecutionNode]): Child nodes (empty for leaf commands).
        records (list[OpRecord]): I/O operation records for this node.
        paths (list[PathSpec]): Classified path operands of a leaf mount
            command. Transient (not serialized): lets the lazy-stream drain
            respell filesystem errors as typed, like the eager chokepoint.
        refused (bool): The admission gate refused the line, so it never
            ran. Transient: the redirect layer reads it to leave output
            targets untouched, where an ordinary failure still creates
            and truncates them as bash's open-before-exec would.
        unopened (bool): A redirect target could not be opened, so the
            command never ran. Transient: the ERR action answers a group
            or loop that fails this way, which its own commands would
            have answered otherwise.
    """

    command: str | None = None
    op: str | None = None
    stderr: bytes = b""
    exit_code: int = 0
    children: list["ExecutionNode"] = field(default_factory=list)
    records: list[OpRecord] = field(default_factory=list)
    paths: list[PathSpec] = field(default_factory=list)
    refused: bool = False
    unopened: bool = False

    def to_dict(self) -> dict[str, Any]:
        """Build the policy result without recursing down long command lists."""
        result: dict[str, Any] = {}
        pending = [(self, result)]
        while pending:
            node, row = pending.pop()
            if node.command is not None:
                row["command"] = node.command
            if node.op is not None:
                row["op"] = node.op
            row["stderr"] = node.stderr.decode(errors="replace")
            row["exit_code"] = node.exit_code
            if node.children:
                children: list[dict[str, Any]] = [{} for _ in node.children]
                row["children"] = children
                pending.extend(zip(node.children, children, strict=True))
            if node.records:
                row["records"] = [r.to_dict() for r in node.records]
        return result


class StatusWriter:
    """Opaque per-line identity for status writes.

    Minted once per ``Workspace.shell`` and carried on the line's
    ``LineFrame``, so ``record_status`` can say whose ``$?`` the session
    is holding and a cancelled line puts back only what it overwrote.
    """

    __slots__ = ()
