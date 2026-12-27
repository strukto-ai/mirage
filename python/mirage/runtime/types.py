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

from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Generic, Literal, Protocol, TypeAlias, TypeVar

from mirage.execution.types import MachineName
from mirage.io import IOResult, OpReport
from mirage.io.types import ByteSource
from mirage.runtime.constants import CODE_MODE
from mirage.runtime.stored import StoredValues
from mirage.types import FileStat, JsonValue, PathSpec

# Whose code mode a program's functions answer as: what a call returns
# and how one that fails says so.
CodeMode = Literal["codex", "claude_code"]
# A true result asks the runtime to print a notification in stdout order.
CodeControl: TypeAlias = Callable[
    [Literal["yield", "notify", "limit"], str], bool | None
]


# One function a program may call: its one arguments object in, its
# answer out.
FunctionCall: TypeAlias = Callable[
    [Mapping[str, JsonValue]], Awaitable[JsonValue]
]


class CallBudget(Protocol):
    """A program's host-call accounting, shared by the language bridges."""

    def admit(self, name: str, size: int, pending: int) -> None: ...

    async def invoke(
        self, name: str, call: FunctionCall, given: Mapping[str, JsonValue]
    ) -> JsonValue: ...


class RuntimeIdentity(Protocol):
    """The runtime metadata shared by routing and capability checks."""

    @property
    def name(self) -> str: ...

    @property
    def captures(self) -> Sequence[str]: ...

    @property
    def reach(self) -> "RuntimeReach": ...

    @property
    def machine(self) -> MachineName | None: ...


_R = TypeVar("_R", bound=RuntimeIdentity, covariant=True)


@dataclass(frozen=True, slots=True)
class RouteDecision(Generic[_R]):
    """The one-line placement decision the dispatcher consults.

    Both fields hold runtimes: the decision IS "which runtime runs
    which command". The workspace runtime is a legal value in either; a
    command placed on it is served by the workspace executor itself.

    Args:
        bindings (Mapping[str, _R | None]): every command some entry
            captures, resolved for this line: the runtime it runs on,
            or None when a route to the workspace keeps the line off
            its only capturer, an ``@line`` line executor (exit 126, never a
            silent fallback to the workspace).
        fallback (_R | None): where commands no entry captures run:
            the catch-all workspace runtime, or None when the workspace
            runtime declares captures; unbound commands then exit 126.
        machine (str | None): the machine the line or the command names
            (``execute(machine=)``, a policy's ``Route``), which a
            command Mirage runs itself is then about; None when none is
            named, and for a route that keeps the line in Mirage.
    """

    bindings: Mapping[str, _R | None] = field(default_factory=dict)
    fallback: _R | None = None
    machine: str | None = None


# The languages a runtime can interpret. A Literal, not str, so a typo is
# a type error instead of a selector that silently matches nothing and
# reports "no runtime".
Language: TypeAlias = Literal["python", "js"]

# The sandboxes ``code_execute`` runs a program on, by the name a machine's
# ``runtime:`` gives them: Monty runs Python, QuickJS JavaScript. Each hands
# a program the workspace's functions (``CodeModeMixin``).
CodeRuntime: TypeAlias = Literal["monty", "quickjs"]

# Which entry points code executed by a runtime has to the outside world. The
# workspace dispatch is a gate: it checks mount modes, session grants,
# and policy, records the op, and only then touches the real backend
# behind the mount (s3, disk, an API). Reach states whether that gate
# is avoidable, not where bytes physically end up; a "workspace" write to an
# s3 mount still lands in real s3, but only after the gate said yes.
# - "workspace": the gate is the code's only entry point. The engine runs as an
#   in-process guest with no syscalls, so its I/O can only travel the
#   VFS bridge (or the workspace executor itself) and a mount-mode or
#   policy refusal is final.
# - "process": the code has host entry points around the gate. It is, or
#   spawns, a real process on this machine with the user's own
#   filesystem and network, so it can reach the same backends (and
#   everything else) without the gate seeing it.
# - "remote": the code runs on another machine and acts on that
#   machine's world; the gate never sees those effects.
RuntimeReach: TypeAlias = Literal["workspace", "process", "remote"]


class DispatchFn(Protocol):
    """The workspace dispatch: run the function ``name`` against the
    mount owning ``path`` and return its result with the accounting
    IOResult.

    The contract a sandboxed runtime's file I/O rides: defined here,
    on the consumer side, because runtimes receive it through a binding while
    the workspace provides it, and the runtime package imports no
    workspace module. ``report``, when a caller passes one, is stamped
    by the dispatcher the moment the op completes, so an observer reads what
    ran even when a later step throws the result away; runtimes never
    pass it."""

    def __call__(
        self,
        name: str,
        path: PathSpec,
        /,
        *,
        report: OpReport | None = None,
        **kwargs: Any,
    ) -> Awaitable[tuple[Any, IOResult]]: ...


@dataclass(frozen=True, slots=True)
class CommandRuntime:
    """Where an interpreter command (python3, js) runs its code, as the
    line placed it, and what policy lets that code start and load.

    Args:
        bound (RuntimeIdentity | None): the runtime the line bound the
            command to; None when none is.
        exec_allowed (bool): whether policy lets the command start an
            interpreter.
        exec_path_allowed (Callable[[str], bool] | None): whether policy
            lets an interpreter load code from a path; None outside a
            workspace, where ``exec_allowed`` decides.
        settle (Callable[[], Awaitable[None]] | None): what the workspace
            does once the program's run ends, since the program may have
            written past the dispatcher; None outside a workspace.
        functions (Mapping[str, FunctionCall]): the functions the code
            may call by name, each an installed CLI's subcommand run as
            its own line in the session.
        code_mode (CodeMode): whose code mode the functions answer as.
        stored (StoredValues): what the session's programs keep for a
            later one, ``store(key, value)`` and ``load(key)``.
        catalog (Callable[[], JsonValue] | None): builds the session's
            visible tools when a program reads ``ALL_TOOLS``: TypeScript
            declarations for JavaScript, MCP definitions for Python.
        code_control (CodeControl | None): the cell's progress and yield handler.
        budget (CallBudget | None): tool call limits for this program.
    """

    bound: RuntimeIdentity | None = None
    exec_allowed: bool = True
    exec_path_allowed: Callable[[str], bool] | None = None
    settle: Callable[[], Awaitable[None]] | None = None
    functions: Mapping[str, FunctionCall] = field(default_factory=dict)
    code_mode: CodeMode = CODE_MODE
    stored: StoredValues = field(default_factory=StoredValues)
    catalog: Callable[[], JsonValue] | None = None
    code_control: CodeControl | None = None
    budget: CallBudget | None = None


class ShellFn(Protocol):
    """Run one shell line in the calling session and return its result,
    the line reading the given input (None keeps the ambient one).

    The entry point a handler reaches the executor through, as awk's
    command pipes and ``system()`` and a CLI's ``ctx.shell`` do. Defined
    beside DispatchFn for the same reason: the consumer receives it, the
    workspace provides it.
    """

    def __call__(
        self, line: str, stdin: ByteSource | None = None, /
    ) -> Awaitable[IOResult]: ...


# Live view of the workspace mount prefixes, read per run so mounts
# added or removed after construction are always picked up.
PrefixSource: TypeAlias = Callable[[], list[str]]

# Live view of the link names one directory owns, read per listing so a
# link created after construction is always seen.
LinkChildrenSource: TypeAlias = Callable[[str], set[str]]


@dataclass(frozen=True, slots=True)
class VFSStat:
    """One path's metadata, in the shape every guest encoder needs
    (TS ``VFSStat``).

    Built once at the file adapter out of the mount's own ``FileStat``, so a
    surface projects rather than translates: preview1 keeps the type
    bits and drops the rest, monty fills a ``StatResult``, Emscripten
    fills an ``FSAttr``.

    Args:
        size (int): rendered content bytes, ``DIR_SIZE`` for a
            directory and 0 for an unknown size.
        is_dir (bool): the path is a directory.
        mode (int): the full st_mode, type bits included, so a chmod
            the shell made is what a guest's stat reports. ``is_dir``
            and ``is_link`` are this field's type bits spelled out;
            mode is the authority and they are the convenience.
        mtime_ns (int | None): modification time in epoch nanoseconds,
            None when the source reports none. A guest wire with no
            validity channel spells None as 0 at its own boundary.
            Nanoseconds here and milliseconds in TypeScript, on purpose:
            epoch nanoseconds are past 2**53, so a JS number cannot hold
            them exactly, while a python int can and preview1 asks in
            them.
        is_link (bool): the path is a symlink. Only ever true for a
            stat the caller asked not to follow, since every other
            answer is the target's.
        rdev (int): encoded logical major:minor for a character device,
            otherwise 0.
        atime_ns (int | None): access time in epoch nanoseconds, None
            when the source reports none.
        uid (int | None): the owner's numeric id, None when unknown or
            stored as a name.
        gid (int | None): the group's numeric id, read the same way.
        nlink (int | None): the link count, None when the backend counts
            none.
        blocks (int | None): the 512-byte blocks the entry takes, None
            when nothing says.
        source (FileStat | None): original row for checking retained metadata
            without losing unknown size or backend-specific fields.
        name (str | None): the path the row's file has once the links
            are followed, which names its inode however the path that
            reached it was spelled; None when the row is not a mount's.
        mount (str | None): the prefix of the mount serving the row's
            file when it was asked for, which names its device; None
            when no mount serves it or the row is not a mount's.
    """

    size: int
    is_dir: bool
    mode: int
    mtime_ns: int | None = None
    is_link: bool = False
    rdev: int = 0
    atime_ns: int | None = None
    uid: int | None = None
    gid: int | None = None
    nlink: int | None = None
    blocks: int | None = None
    source: FileStat | None = field(default=None, repr=False, compare=False)
    name: str | None = field(default=None, compare=False)
    mount: str | None = field(default=None, compare=False)


@dataclass(frozen=True, slots=True)
class VFSEntry:
    """One directory entry as the mounts report it (TS ``VFSEntry``).

    Resolved once at the file adapter by the entry's own stat, so no guest
    pays one stat per entry for a fact the file adapter already had. An entry
    the file adapter did not classify (a guest that asked for names only, or a
    stat that failed) rides as a size-0 non-directory with no mode or
    mtime: "not known", rather than a default a guest cannot tell from
    a real answer. A slash-marked directory carries neither either,
    which is the whole point of the mark.

    Args:
        path (str): the entry's virtual path, in the file adapter's own
            spelling (a backend that slash-marks directories keeps the
            trailing slash).
        size (int): rendered content bytes, 0 for directories and
            unclassified entries.
        is_dir (bool): the entry is a directory.
        is_link (bool): the entry is a namespace symlink. Marked from
            the name plane, which is the only authority for one: no
            backend listing reports a link and stat follows, so a
            directory link would otherwise read as a plain directory
            and a cyclic one would recurse a whole-tree walk forever.
        mode (int | None): the entry's full st_mode, None when the row
            carries no stat (a slash-marked or unclassified entry).
        mtime_ns (int | None): modification time in epoch nanoseconds,
            None on the same rows and for the same reason. 0 is a real
            answer here (1970-01-01T00:00:00Z, and what an unknown
            mtime collapses to once a stat did happen).
        rdev (int): encoded logical major:minor for a character device,
            otherwise 0.
        atime_ns (int | None): access time a stat reported, on the same
            rows as the mode.
        uid (int | None): owner a stat reported; None when it had none.
        gid (int | None): group, read the same way.
    """

    path: str
    size: int
    is_dir: bool
    is_link: bool = False
    mode: int | None = None
    mtime_ns: int | None = None
    rdev: int = 0
    atime_ns: int | None = None
    uid: int | None = None
    gid: int | None = None


@dataclass(frozen=True, slots=True)
class ScriptSource:
    """A program's source: a policy program or a script CLI.

    A yaml ``script:`` value references a ``.py`` or ``.js``/``.mjs``
    file whose content is embedded here at load; code passes the text.
    It runs as a program on the runtime its config names, never edited.

    Args:
        source (str): the script program.
        language (Language): the script's language ("python" or "js"),
            stamped from the file extension at config load; the
            programmatic default is "python".
        module (bool): the source is an ES module (a ``.mjs`` file), so
            a js engine must run it in module mode or ``import`` and
            top-level ``await`` fail. Stamped from the extension at
            load beside ``language``, since the path is gone once the
            source is embedded.
    """

    source: str
    language: Language = "python"
    module: bool = False


@dataclass(frozen=True, slots=True)
class Program:
    """One program a language runtime runs, as it resolved it from its
    operands: what the ``Context`` does not already carry.

    The runtime reads the working directory, the environment and the
    interpreter switches off ``ctx``; this is the rest, the source and
    the argv it found.

    Args:
        code (str): the source to run (a script's text, a ``-c``
            payload, the program a ``-m`` runs, or piped stdin).
        args (list[str]): argv exposed to the program, argv[0] excluded.
        prog (str | None): argv[0]: the script as typed, ``-c`` for a
            CPython payload, the installed head word of a script CLI;
            None leaves the engine's own spelling. "" is an answer
            (CPython's for a program piped in with no operand).
        stdin (ByteSource | None): the input left after any read as
            source, still unread; an engine that takes its input whole
            collects it.
        script_path (PathSpec | None): the script the program was read
            from, ``raw_path`` as typed.
        script_cli (bool): an installed script CLI, which also finds its
            argv and stdin as program globals.
    """

    code: str
    args: list[str] = field(default_factory=list)
    prog: str | None = None
    stdin: ByteSource | None = None
    script_path: PathSpec | None = None
    script_cli: bool = False


@dataclass(frozen=True, slots=True)
class RunResult:
    """How one run ended: its exit status alone. What it wrote went to
    the ``OutputFn`` sinks it was given as it ran, a transport that gets
    its answer whole included, so no run holds its output.

    Args:
        exit_code (int): the run's exit status.
    """

    exit_code: int


@dataclass(frozen=True, slots=True)
class RunAnswer:
    """What a run answered, kept whole for its caller to read once it
    ends (``answer_of``): one of Mirage's own probe lines on a machine (a
    check, a scan, a status, a named pipe's path) or a policy program's
    verdict. Never a command's output, which streams through
    ``OutputFn`` and leaves its run only a status.

    Args:
        exit_code (int): the run's status.
        stdout (bytes): what it printed.
        stderr (bytes): what it said on stderr.
    """

    exit_code: int
    stdout: bytes = b""
    stderr: bytes = b""


class ByteReader(Protocol):
    """The byte reads a transport over a pipe needs: SFTP's exact frames,
    and MCP's lines read a chunk at a time."""

    async def readexactly(self, n: int) -> bytes: ...

    async def read(self, n: int = -1) -> bytes: ...


class PipeWriter(Protocol):
    """Where a pipe's bytes go: an ``asyncio.StreamWriter``, or anything
    with its three calls. ``drain`` waits while the writer holds more
    unsent than it lets wait."""

    def write(self, data: bytes) -> None: ...

    async def drain(self) -> None: ...

    def close(self) -> None: ...


# What a caller asks of a runtime: run code in its language (``code``),
# a whole shell line, ``sh -c`` with the line in ``ctx.flags["c"]``
# (``line``), or a program whose argv is the texts (``process``).
ExecutionKind: TypeAlias = Literal["code", "line", "process"]

# Where a streamed process's output goes, each write awaited before the
# next is read.
OutputFn: TypeAlias = Callable[[bytes], Awaitable[None]]

# Guest APIs that can operate on workspace files. Policy and backend support
# still decide whether an individual operation is allowed.
FilesystemOperation: TypeAlias = Literal[
    "read", "write", "list", "stat", "glob"
]
