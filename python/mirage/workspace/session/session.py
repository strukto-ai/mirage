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

import asyncio
import logging
from collections.abc import Callable, Iterator, Mapping
from collections.abc import Set as AbstractSet
from dataclasses import MISSING, dataclass, field, fields, replace
from typing import Any, ClassVar, TypeVar

from mirage.bridge.sync import soon
from mirage.cache.versions import VersionHistory
from mirage.core.dev.pipe import DevicePipe
from mirage.execution.job.table import JobTable
from mirage.execution.job.waits import Held, Hold, JobWaits
from mirage.execution.process.config import (
    DEFAULT_PROCESS_PERMISSIONS,
    ProcessPermissions,
)
from mirage.io.async_line_iterator import SharedInput, release_inputs
from mirage.io.network import NetworkSetting
from mirage.io.types import UnreadableInput
from mirage.policy.builtin.output_cap import command_limits_to_json
from mirage.policy.types import (
    AdmissionRules,
    Decision,
    HideReason,
    ProfileScripts,
)
from mirage.rs.session import ShellVars
from mirage.secrets.config import EnvVar
from mirage.shell.array import ShellArray
from mirage.shell.console import JobOutput, Terminal
from mirage.shell.constants import (
    DEFAULT_PATH,
    FD_STDERR,
    FD_STDOUT,
    IFS_DEFAULT,
    SHELL_ARGV0,
)
from mirage.shell.descriptors import (
    Descriptor,
    FileDescription,
    Inherited,
    Level,
    StreamOwner,
)
from mirage.shell.helpers import line_row, source_row
from mirage.shell.types import AliasExpansion, TSNodeLike
from mirage.shell.variable import (
    ManagedRef,
    ShellVar,
    VarAttr,
    attrs_from_letters,
    stored_attrs,
)
from mirage.types import (
    DEFAULT_VISIBILITY,
    HiddenPaths,
    HiddenVars,
    Limit,
    MountMode,
    ShowEntry,
    ShownPaths,
    Visibility,
)
from mirage.utils.clock import SystemClock
from mirage.utils.ids import IdSource, SystemIdSource, secure_draw
from mirage.workspace.node.types import Substitution
from mirage.workspace.session.constants import (
    INHERITED_FIELDS,
    STARTUP_VALUES,
)
from mirage.workspace.session.functions import (
    FunctionSite,
    function_sources,
)
from mirage.workspace.session.serialize import (
    commands_from_dict,
    commands_to_dict,
    decision_from_dict,
    decision_to_dict,
    scripts_from_dict,
    scripts_to_dict,
)
from mirage.workspace.types import StatusWriter

logger = logging.getLogger(__name__)


async def close_readers(endpoint: DevicePipe) -> None:
    """Close the streams readers opened on a pipe that ends: a later read
    finds the end of input either way, and nothing is left open for the
    event loop to finalize.

    Args:
        endpoint (DevicePipe): the substitution's pipe.
    """
    readers = list(endpoint.readers)
    endpoint.readers.clear()
    for reader in readers:
        try:
            await reader.aclose()
        except RuntimeError:
            # A reader still mid-pull in another task (a background job)
            # finds the end of input once that pull returns.
            logger.debug("a pipe reader was still reading", exc_info=True)


def _end_pipe(child: Substitution) -> None:
    """End a process substitution's side of its pipe: the reader of a
    ``<( )``, the input of a ``>( )``.

    Args:
        child (Substitution): the substitution.
    """
    if child.endpoint.readable:
        child.endpoint.pipe.close_reader()
    else:
        child.endpoint.pipe.end()


async def _settle(child: Substitution) -> None:
    """Give a process substitution's path back, its command ended.

    Args:
        child (Substitution): the substitution.
    """
    await close_readers(child.endpoint)
    child.release()


def _let_go(child: Substitution) -> None:
    """End a kept process substitution's pipe without waiting for its
    command, which may be reading an input that stays open.

    Args:
        child (Substitution): the substitution.
    """
    _end_pipe(child)
    loop = asyncio.get_running_loop()
    # Handed to the loop only then: a workspace that closes waits for what
    # it was handed before it stops the command.
    child.task.add_done_callback(lambda _: soon(loop, _settle(child)))


def let_go_held(held: list[Substitution]) -> None:
    """A holder's end lets go of the substitutions it held
    (``SessionState.hold_substitutions``): the last holder of one its shell
    let go of ends its pipe, and goes on without waiting for its command,
    as bash's job does not wait for a ``<( )`` it inherited.

    Args:
        held (list[Substitution]): what the holder held.
    """
    for child in held:
        child.holds -= 1
        if not child.holds and child.let_go:
            _let_go(child)


# The file-creation mask a fresh shell starts with, as bash's.
_FRESH_UMASK = 0o022

T = TypeVar("T")


def copy_state(value: Any) -> Any:
    """Copy one session field deeply enough that a child cannot write back.

    Args:
        value (Any): the field value.
    """
    if isinstance(value, dict):
        return {k: copy_state(v) for k, v in value.items()}
    if isinstance(value, set):
        return set(value)
    if isinstance(value, list):
        return list(value)
    if isinstance(value, ShellVars):
        return value.fork()
    return value


def vars_from_env(env: Mapping[str, str]) -> dict[str, ShellVar]:
    """Variable records for a plain name/value map.

    The one conversion from the shape an embedder speaks (a process
    environment) to the shape the session stores. Every seeded name is
    exported, because a process environment is by definition the
    exported set: these are the names the embedder means a child
    runtime to inherit, and `env_snapshot` hands on only what carries
    the attribute. Seeding them plain would leave them visible to `$X`
    and invisible to every runtime, which is not what an embedder
    passing an env dict is asking for.

    Args:
        env (Mapping[str, str]): the name/value pairs to seed.
    """
    exported = frozenset({VarAttr.EXPORT})
    return {name: ShellVar(value, exported) for name, value in env.items()}


def vars_from_dict(
    env: Mapping[str, str], attrs: Mapping[str, str]
) -> dict[str, ShellVar]:
    """Variable records for a stored session's two halves.

    The restore side of `to_dict`. `env` carries every scalar and
    `attrs` the letter cluster for the names that have one, so a name
    in `attrs` alone is bash's declared-but-unset third state
    (``export Z``) and restores with no value.

    Not `vars_from_env`: that one reads a bare map as a *process*
    environment and exports all of it, which is right for an embedder
    handing over an env dict and wrong here, where the attributes were
    recorded. Restoring through it promoted every plain ``X=hello`` to
    an exported one on the first reload.

    Args:
        env (Mapping[str, str]): stored ``name -> value`` pairs.
        attrs (Mapping[str, str]): stored ``name -> letters`` clusters.
    """
    out = {
        name: ShellVar(value, attrs_from_letters(attrs.get(name, "")))
        for name, value in env.items()
    }
    for name, letters in attrs.items():
        if name not in out:
            out[name] = ShellVar(None, attrs_from_letters(letters))
    return out


def vars_from_entries(
    entries: Mapping[str, str | EnvVar | Mapping[str, Any]],
) -> dict[str, ShellVar]:
    """Variable records for a workspace env block.

    The declaration side of the env plane: a bare string is the literal
    short form (exported, like `vars_from_env`), a mapping is coerced
    through `EnvVar`, and a managed entry becomes bash's third state --
    exported, unset -- carrying the pointer as `ManagedRef`. After this
    translation the session vars are the only truth the fill step
    reads.

    Args:
        entries (Mapping[str, str | EnvVar | Mapping[str, Any]]): the
            env block, name -> entry.
    """
    out: dict[str, ShellVar] = {}
    for name, entry in entries.items():
        if isinstance(entry, str):
            entry = EnvVar(value=entry)
        elif not isinstance(entry, EnvVar):
            entry = EnvVar.model_validate(entry)
        attrs = set()
        if entry.provider is not None:
            ref = ManagedRef(
                entry.provider,
                entry.ref,
                entry.key or name,
                entry.fetch == "eager",
            )
            attrs.add(VarAttr.EXPORT)
            if entry.readonly:
                attrs.add(VarAttr.READONLY)
            out[name] = ShellVar(None, frozenset(attrs), managed=ref)
            continue
        if entry.export:
            attrs.add(VarAttr.EXPORT)
        if entry.readonly:
            attrs.add(VarAttr.READONLY)
        out[name] = ShellVar(entry.value, frozenset(attrs))
    return out


def vars_to_fields(table: Mapping[str, ShellVar]) -> dict[str, Any]:
    """The stored shape of a bare variable table.

    The three keys a stored session writes (`to_dict`): ``env`` holds
    the plain scalars, ``var_attrs`` the letter clusters, ``managed``
    the pointers -- and a managed name serializes as its pointer, never
    its value, the same rule the session codec states. This exists for
    the workspace env template, a variable table with no session around
    it, so a snapshot or copy can carry the declaration.

    Args:
        table (Mapping[str, ShellVar]): the variable table.
    """
    managed = {
        name: var.managed
        for name, var in table.items()
        if var.managed is not None
    }
    fields: dict[str, Any] = {
        "env": {
            name: var.value
            for name, var in table.items()
            if isinstance(var.value, str) and name not in managed
        },
        "var_attrs": {
            name: stored_attrs(var) for name, var in table.items() if var.attrs
        },
    }
    if managed:
        refs: dict[str, dict[str, str]] = {}
        for name, ref in managed.items():
            entry = {"from": ref.source, "ref": ref.ref, "key": ref.key}
            if ref.eager:
                entry["fetch"] = "eager"
            refs[name] = entry
        fields["managed"] = refs
    return fields


def vars_from_fields(data: Mapping[str, Any]) -> dict[str, ShellVar]:
    """The variable table a `vars_to_fields` payload restores.

    `vars_from_dict` reads the two plain halves; each managed name then
    restores declared-but-unfetched, its value forced back to None so a
    payload that smuggles one in is discarded rather than trusted --
    exactly how `from_dict` restores a stored session's vars.

    Args:
        data (Mapping[str, Any]): the stored fields.
    """
    out = vars_from_dict(data.get("env") or {}, data.get("var_attrs") or {})
    for name, m in (data.get("managed") or {}).items():
        var = out.get(name, ShellVar(None, frozenset({VarAttr.EXPORT})))
        out[name] = replace(
            var,
            value=None,
            managed=ManagedRef(
                m["from"], m["ref"], m["key"], m.get("fetch") == "eager"
            ),
        )
    return out


class _Records(Mapping[str, T]):
    """A live, read-only view of the records holding one kind of value,
    as stored: hidden names and references are not resolved, and a
    lookup reads the one record it names.

    Args:
        records (ShellVars): the session's variables.
        kind (type[T]): the value's type.
    """

    __slots__ = ("_kind", "_records")

    def __init__(self, records: ShellVars, kind: type[T]) -> None:
        self._records = records
        self._kind = kind

    def __getitem__(self, name: str) -> T:
        var = self._records.get(name)
        if var is None or not isinstance(var.value, self._kind):
            raise KeyError(name)
        return var.value

    def __iter__(self) -> Iterator[str]:
        for name, var in self._records.records():
            if isinstance(var.value, self._kind):
                yield name

    def __len__(self) -> int:
        return sum(1 for _ in self)


class _ReadonlyNames(AbstractSet[str]):
    """A live view of the names ``readonly`` has marked.

    Args:
        records (ShellVars): the session's variables.
    """

    __slots__ = ("_records",)

    def __init__(self, records: ShellVars) -> None:
        self._records = records

    def __contains__(self, name: object) -> bool:
        if not isinstance(name, str):
            return False
        var = self._records.get(name)
        return var is not None and VarAttr.READONLY in var.attrs

    def __iter__(self) -> Iterator[str]:
        for name, var in self._records.records():
            if VarAttr.READONLY in var.attrs:
                yield name

    def __len__(self) -> int:
        return sum(1 for _ in self)


@dataclass(frozen=True, slots=True)
class HashedCommand:
    """Where the shell found a command on PATH, as ``hash`` remembers it.

    Args:
        path (str): the file, as the search spelled it.
        hits (int): how often the shell has looked the name up here.
        past_dot (bool): the search passed an entry for the working
            directory before it, which is looked at again first.
    """

    path: str
    hits: int = 0
    past_dot: bool = False


@dataclass
class SessionState:
    session_id: str
    versions: VersionHistory = field(
        default_factory=VersionHistory, repr=False, compare=False, kw_only=True
    )
    cwd: str = "/"
    # The spelling `cd` arrived at: `..` simplified textually, symlinks
    # left alone. bash reports it as `$PWD` and `pwd -L`, and applies the
    # next `cd`'s `..` to it. None whenever it would equal `cwd`, which is
    # every session that has not walked through a symlink. `cwd` stays
    # physical because it is what every operand resolves against.
    logical_cwd: str | None = None
    # One record per variable: value plus attributes. This is the whole
    # variable store -- `env`, `arrays` and `readonly_vars` are read-only
    # projections of it, so a name cannot be a scalar in one container
    # and an array in another, and an attribute cannot drift from the
    # value it describes.
    vars: ShellVars = field(default_factory=lambda: ShellVars.of({}))
    # The manager stamps it on the workspace clock.
    created_at: float = field(default_factory=SystemClock().now)
    functions: dict[str, str] = field(default_factory=dict)
    # The functions `readonly -f` has frozen. A set beside `functions`
    # rather than a flag on the source because readonly is the
    # session's property, not the definition's. Kept in step with the readonly
    # *variable* set only by name: `readonly -f f` and `readonly f` are
    # two different frozen things in bash, and each refuses in its own
    # voice.
    readonly_functions: set[str] = field(default_factory=set)
    # The functions `export -f` marked, which a nested shell inherits.
    exported_functions: set[str] = field(default_factory=set)
    last_exit_code: int = 0
    # `${PIPESTATUS[@]}`: the exit status of every segment of the last
    # pipeline, where a simple command is a one-segment pipeline. Written
    # only through `record_status` (`executor/statement.py`), the one
    # function `$?` goes through as well, so the two can never disagree.
    # Empty in a fresh shell, as bash's is: the first `${PIPESTATUS[*]}`
    # expands to nothing until a statement records one.
    pipe_status: tuple[int, ...] = ()
    # `${FUNCNAME[@]}`: the function frames on the call stack, innermost
    # first, a sourced file as `source` (`CallStack.function_names`).
    # Written where a frame is pushed and popped, and answered by the
    # arrays view before the store, so an assignment to it is ignored.
    # None once `unset FUNCNAME` has made it an ordinary name, as bash's
    # unset does for the rest of the shell.
    function_names: tuple[str, ...] | None = ()
    # `${BASH_LINENO[@]}`: the line each frame on the call stack was
    # called from, innermost first (`CallStack.call_lines`), written
    # beside `function_names`; `unset` cannot end it.
    call_lines: tuple[int, ...] = ()
    source_files: tuple[str, ...] = ()
    # Which line stamped the two fields above, so a cancelled line puts
    # back only what it overwrote. Two `execute()` calls can share one
    # session, and a restore of a snapshot older than a concurrent
    # line's finished status would resurrect a value the shell moved
    # past. Runtime identity, never serialized: a restored snapshot has
    # no line running on it.
    status_writer: StatusWriter | None = None
    # Where `$RANDOM` draws its first seed: the workspace's id source,
    # shared by every fork and never serialized.
    ids: IdSource = field(
        default_factory=SystemIdSource, repr=False, compare=False
    )
    shell_options: dict[str, bool] = field(default_factory=dict)
    # `shopt` options, kept apart from `set -o` ones because bash keeps
    # two vocabularies (`shopt -o` is the bridge). Only the names set
    # away from their default are stored; SHOPT_DEFAULTS supplies the
    # rest, so a listing prints every option bash knows.
    shopts: dict[str, bool] = field(default_factory=dict)
    # `alias NAME=VALUE` definitions. A subshell inherits them like a
    # forked shell would, and a nested `bash`/`sh` gets a copy that is
    # put back afterwards, the same rule functions already follow.
    aliases: dict[str, str] = field(default_factory=dict)
    # bash's hash table: the file each command name ran from on PATH,
    # which the shell runs again without searching until PATH is
    # assigned or `hash -r` forgets it. A subshell inherits it; a nested
    # shell starts empty. Not persisted: a restored session searches
    # afresh, as a new shell does.
    command_hash: dict[str, HashedCommand] = field(default_factory=dict)
    # The file-creation mask. bash's default for a fresh shell, and
    # exactly what mirage's 644/755 defaults for a new entry are.
    umask: int = _FRESH_UMASK
    mount_modes: dict[str, MountMode] | None = None
    # What exists for this session: the profile's hides, shows, hidden
    # variables and process scope, compiled once. The views
    # and the op boundary read it; fork carries it, to_dict serializes.
    visibility: Visibility = DEFAULT_VISIBILITY
    # The operator's reasons for grouped hides: never rendered to the
    # agent (a reason on ENOENT would confirm the path exists),
    # persisted so the host's read-back entry points survive a restart.
    hide_reasons: tuple[HideReason, ...] = ()
    # The profile's command trees, normalised: the top-level tree, each
    # mount entry's, and inline permissions', each judged on its own. A
    # durable restriction
    # like hidden_paths, so it persists with the session record.
    commands: AdmissionRules | None = None
    # The profile's policy programs by method, run by ScriptPolicy at
    # that method. A durable restriction like commands, so it persists
    # with the session record.
    scripts: ProfileScripts = field(default_factory=dict)
    # The name of the profile the session runs under, None for no
    # profile (root), empty for a document passed without a name (a uid
    # with no name). Who the session runs as. Stamped by the profile
    # like script, so it persists.
    profile: str | None = None
    command_limits: dict[str, Limit] = field(default_factory=dict)
    # Where the session's lines may connect besides the workspace's
    # network, from its profile. A durable restriction like commands.
    network: NetworkSetting | None = None
    terminal_output: bool = True
    processes: ProcessPermissions = DEFAULT_PROCESS_PERMISSIONS
    process_id: int | None = None
    shell_pid: int | None = None
    # When the running shell started, in epoch microseconds (``frame``).
    shell_started_us: int = 0
    process_depth: int = 0
    # How deep the shell this session runs is nested: the levels the shells
    # that started it had re-entered, which its call stack counts on from
    # (``CallStack.nesting``).
    shell_nesting: int = 0
    # The shell reads its commands from a file or its input (`bash
    # script`, `bash < file`), not a `-c` string: an `exit` among the
    # reader's own statements runs the EXIT action where it stands, its
    # redirections still in place, as bash's reader does.
    reads_input: bool = False
    # The shell has ended, by `exit` or `set -e`, its EXIT action run: a
    # reader takes no further command from its input.
    shell_exited: bool = False
    # The host's standing answers to asked lines (design 3.9): session
    # state like functions and cwd, persisted, read and written through
    # the manager by id so a fork shares them, never another session's.
    decisions: tuple[Decision, ...] = ()
    generation: int = 0
    last_bg_job_id: int | None = None
    positional_args: list[str] = field(default_factory=list)
    # What `$0` expands to. None is the shell itself; a nested `bash`/`sh`
    # sets it to the script file it is running, or to the name given after
    # `-c`, and restores it afterwards.
    script_name: str | None = None
    exit_trap: str | None = None
    exit_trap_inherited: bool = False
    # The `trap ... ERR` and `trap ... RETURN` actions, "" for an ignored
    # one, and whether the running scope hides each: a child shell lists
    # but runs neither unless `set -E` / `set -T`, and a scope that sets
    # one sees it. Live shell state, like the EXIT action.
    err_trap: str | None = None
    return_trap: str | None = None
    err_trap_hidden: bool = False
    return_trap_hidden: bool = False
    # Whether each action is running in this shell: bash runs neither
    # again until it finishes, whatever the action registers meanwhile. A
    # child shell starts with neither running.
    err_trap_running: bool = False
    return_trap_running: bool = False
    # The `trap ... TERM` actions by signal number, "" for an ignored
    # signal. A child shell keeps its parent's with
    # `signal_traps_inherited` set: it lists them, as bash's `trap -p`
    # does there, and runs none, while one it ignores stays ignored. A
    # new shell keeps only the ignored ones.
    signal_traps: dict[int, str] = field(default_factory=dict)
    signal_traps_inherited: bool = False
    # The signals ignored as this shell started, which it can neither trap
    # nor reset: its parent's ignored ones, and a background job's INT
    # and QUIT.
    entry_ignored: frozenset[int] = frozenset()
    # The signals this shell lists as ignored because its process is a
    # background job's, which ignores them (bash's INT, job control off):
    # it may still trap or reset them, and a shell it forks into a process
    # of its own lists none of them.
    job_ignored: frozenset[int] = frozenset()
    # The trapped signals that arrived while a command ran, whose actions
    # run once it ends; a child shell starts with none.
    pending_signals: set[int] = field(default_factory=set, repr=False)
    signal_trap_running: bool = False
    # The signal the shell ends of once its EXIT action runs, and `$?` then.
    fatal_signal: int | None = field(default=None, repr=False)
    status_before_signal: int = field(default=0, repr=False)
    signal_arrived: asyncio.Event | None = field(default=None, repr=False)
    tty: Terminal = field(default_factory=Terminal, repr=False)
    job_output: JobOutput | None = field(default=None, repr=False)
    job_waits: JobWaits | None = field(default=None, repr=False)
    # The captures this shell holds open as a child of the shell that
    # started it, which its redirects and its `exec` let go of; a fork
    # starts with none. `held_as` is how they name its streams when it
    # shares them with the shell it took the place of, None for a file.
    holds: list[Hold] = field(default_factory=list, repr=False)
    held_as: dict[Held, Held | None] = field(default_factory=dict, repr=False)
    # The redirects this shell is running a command under, the outermost
    # first.
    levels: list[Level] = field(default_factory=list, repr=False)
    # A per-call line's jobs, which a callback in it reaches; None otherwise.
    job_table: JobTable | None = field(default=None, repr=False)
    # Transient `set -e` marker: True when the failure just returned
    # came from a short-circuited &&/|| branch or a `!`-negated command,
    # which bash exempts from errexit. Reset on every node execution.
    errexit_immune: bool = field(default=False, repr=False)
    # Whether the running command is in a context where bash ignores
    # `set -e`: an `if`/`while`/`until` test, the left of `&&`/`||`, or
    # after `!`. Everything run there, a function or a subshell included,
    # ignores it (`ignoring_errexit`); a child shell keeps the context.
    errexit_ignored: bool = field(default=False, repr=False)
    # Whether `set -e` is ending the shell: its statements unwind
    # without running ERR or RETURN again, as bash's exit leaves at once.
    errexit_exiting: bool = field(default=False, repr=False)
    # The records running prefix assignments set aside, held until put back.
    _prefix_saves: list[dict[str, ShellVar | None]] = field(
        default_factory=list, repr=False
    )
    # Runtime memo of `positional_bytes`.
    _positional_held: tuple[list[str], int] | None = field(
        default=None, repr=False, compare=False
    )
    # Runtime memo of `env_snapshot`.
    _env_held: tuple[int, dict[str, str]] | None = field(
        default=None, repr=False, compare=False
    )
    # Hidden `getopts` state: the 1-based char offset within the current
    # word being scanned, plus the OPTIND value that offset belongs to.
    # A caller resetting OPTIND (e.g. to 1) makes the seen value stale,
    # which restarts the scan at the word's first letter, as bash 5.2
    # does: after `getopts ab o` reads `a` from `-ab`, `OPTIND=1` makes
    # the next one read `a` again, not `b`.
    _trap_status: int | None = field(default=None, repr=False)
    _getopts_pos: int = field(default=1, repr=False)
    _getopts_optind: int | None = field(default=None, repr=False)
    # A pipeline's per-segment statuses, parked by `handle_pipe` for the
    # statement boundary that closes it to claim. None between them.
    _pipe_status_pending: tuple[int, ...] | None = field(
        default=None, repr=False
    )
    # Alias bookkeeping. bash expands an alias when it *parses* the line
    # that uses it, so a definition takes effect from the next line read
    # (`alias x=..; x` on one line finds no `x`; the same two statements
    # on two lines do). mirage parses a whole program before running any
    # of it, so the rule is kept as a mark: each program loop entered
    # gets a parse id, a read is the (parse, row) a command began on
    # (`read_row`), and an alias changed in a read keeps the value that
    # read began with for the commands it read (`unalias x; x` still
    # runs `x`).
    # `_alias_expansion` tracks the text each alias inserted, so a value whose
    # first word is the alias itself (`alias ls='ls -1'`) stops there.
    # `exec` redirect-only state: where the shell's own stdout, stderr
    # and stdin point after a bare `exec > file` / `exec 2> file` /
    # `exec < file`. None is the terminal (the workspace's own output);
    # `""` is a closed descriptor (`exec >&-`), whose writes are
    # dropped. `exec_stdin` is the one descriptor an `exec <` opened:
    # every statement after it reads on from where the one before
    # stopped, across lines and into a child shell, which shares it as
    # bash's fork shares fd 0. `exec_stdin_unreadable` is what fd 0
    # gives once an `exec` left it unusable for reading: closed (`exec
    # <&-`) or open for writing only (`exec 0<&1`).
    # `exec_stdout_input` and `exec_stderr_input` are the read end a
    # stream holds after `exec 1<f` or `exec 1<&0`, which a dup shares
    # the offset of.
    descriptors: dict[int, Descriptor] = field(default_factory=dict)
    exec_stdout: str | None = None
    exec_stdout_input: SharedInput | None = None
    exec_stderr: str | None = None
    exec_stderr_input: SharedInput | None = None
    # Where the `exec` of the shell that forked this one had moved the
    # stdout and stderr it was handed: that shell sends on what comes up to
    # it there, so this one passes it up like any stream it was given
    # (`moved`).
    lent: dict[int, Descriptor] = field(default_factory=dict, repr=False)
    # The streams the shells around this one had set aside for the
    # redirects it was forked under, which it holds open while it stays a
    # shell, as bash's forked shell has a copy of each descriptor its
    # parent saved (`{ { sleep 1; } & } >/dev/null | cat` takes a second).
    kept: tuple[Inherited, ...] = field(default=(), repr=False)
    exec_stdin: SharedInput | None = None
    exec_stdin_unreadable: UnreadableInput | None = None
    # What fd 0 holds when it is not its own read end: `CLOSED` after
    # `exec <&-`, a writing stream's identity after `exec 0<&1`, so a
    # later dup from fd 0 copies that (`exec 2<&0` then writes to
    # stdout) or is refused (`0: Bad file descriptor`); None for the
    # read end itself.
    exec_stdin_identity: str | None = None
    # The readers another shell, a redirect or the line's caller closes.
    _borrowed: list[SharedInput] = field(default_factory=list, repr=False)
    # The process substitutions a descriptor of this shell kept past their
    # command (`exec 3< <(cmd)`), which it ends once none names them, or
    # as it ends; a fork starts with none.
    substitutions: list[Substitution] = field(default_factory=list, repr=False)
    # The substitutions the shell that started this one kept which a
    # descriptor this one copied still names, held open until it closes
    # them or ends (``hold_substitutions``); a fork starts with none.
    held_substitutions: list[Substitution] = field(
        default_factory=list, repr=False
    )
    # Set as the shell ends and its descriptors close, so a child it
    # started writes on the stream it was given whatever the shell's own
    # last pointed at.
    closed: bool = field(default=False, repr=False)
    _parse_seq: int = field(default=0, repr=False)
    _parse_current: int = field(default=0, repr=False)
    # The row the running parse starts on in the text that spelled it: 0
    # for a line, a function's definition row for its body, which is
    # parsed again from its own source but reads aliases where it was
    # written.
    _parse_row: int = field(default=0, repr=False)
    # The same row as `$LINENO` counts it, every line as typed: a row the
    # parse joined to the next (a backslash before the newline) counts.
    _line_row: int = field(default=0, repr=False)
    # What the running parse's diagnostics name as their source: None for
    # the shell's own input, `environment` for a function defined there,
    # the file for one sourced; and the command running in it, whose line
    # is `$LINENO` (`line_number`).
    _parse_name: str | None = field(default=None, repr=False)
    # What a syntax error in the running parse leads with: `eval`'s
    # `bash: eval: `, a sourced file's `name: `; None for the shell's own
    # input, `bash: -c: ` (`syntax_head`).
    _parse_head: str | None = field(default=None, repr=False)
    _line_node: TSNodeLike | None = field(default=None, repr=False)
    # The row the next nested parse starts on, which a sourced file (0)
    # and the rest of an input read again (its own parse's) set; None
    # numbers it on from the running command's line, as `eval` and
    # `$( )` do, or from 0 for a shell's own input.
    _parse_from: int | None = field(default=None, repr=False)
    # Whether the next nested parse is a `$( )` or `<( )` body, which
    # bash reads again as it prints it; and that running parse's line per
    # node, and the line each ends on, by id (`reread_lines`), None when
    # its rows count as typed.
    _reread: bool = field(default=False, repr=False)
    _line_rows: dict[int, tuple[int, int]] | None = field(
        default=None, repr=False
    )
    # The owner of this session's terminal streams, which an `exec` copy
    # of one names (`exec 3>&1`), and whether a line of the session is
    # running, whose outermost program routes what was written to them.
    # Each fork gets its own: a child shell writing to its parent's
    # terminal is writing to a stream it did not open.
    terminal: StreamOwner = field(default_factory=StreamOwner, repr=False)
    _line_open: bool = field(default=False, repr=False)
    # Per read that changed aliases, their values as it began (None: not
    # defined), for the commands of that read; per read that ran `shopt`
    # on `expand_aliases`, the option as it began. Released when the
    # typed line ends.
    _alias_marks: dict[tuple[int, int], dict[str, str | None]] = field(
        default_factory=dict, repr=False
    )
    _expand_aliases_marks: dict[tuple[int, int], bool] = field(
        default_factory=dict, repr=False
    )
    _alias_expansion: AliasExpansion | None = field(default=None, repr=False)
    # The aliases a running function's body expands, as its definition
    # saw them (``FunctionSite.aliases``); None reads the live table.
    _alias_view: dict[str, str] | None = field(default=None, repr=False)
    # Where each function was defined (``FunctionSite``), so its body
    # expands the aliases of that place and its approvals stand under
    # it; a function loaded from a stored session has none and runs as a
    # parse of its own.
    _function_sites: dict[str, FunctionSite] = field(
        default_factory=dict, repr=False
    )
    # What a copy starts anew: the fields with a value they begin at, and
    # those each session makes its own; set once the class exists.
    _started: ClassVar[dict[str, Any]]
    _made: ClassVar[tuple[tuple[str, Callable[[], Any]], ...]]

    def moved(self, fd: int, depth: int | None = None) -> Descriptor | None:
        """Where an ``exec`` of this shell moved its stdout or stderr;
        None while it still is what the shell, or the redirect running it,
        was given there.

        Args:
            fd (int): the descriptor, 1 or 2.
            depth (int | None): how many running redirects (``levels``)
                the asker runs under, the ones past it being looked
                beneath; None for all of them.
        """
        if depth is not None:
            for level in self.levels[depth:]:
                if fd in level.shadowed:
                    return level.shadowed[fd].moved
        bound = self.exec_stdout if fd == FD_STDOUT else self.exec_stderr
        if bound is None:
            return None
        descriptor = self.descriptors.get(fd)
        return None if descriptor is self.lent.get(fd) else descriptor

    def rebound(self, fd: int) -> Descriptor | None:
        """What an ``exec`` pointed stdout or stderr at since the innermost
        running redirect began, or the shell did; None while it stands as
        it did then.

        Args:
            fd (int): the descriptor, 1 or 2.
        """
        began = self.levels[-1].began[fd] if self.levels else None
        return None if self.moved(fd) is began else self.descriptors[fd]

    def lend(self, child: "SessionState") -> None:
        """Hand ``child``, which this shell forks, its stdout and stderr
        as they are (``lent``), and what its redirects set aside
        (``kept``). One that takes no write (``exec 1<f``) refuses the
        child's own, so the child has it like one it moved.

        Args:
            child (SessionState): the forked shell.
        """
        for fd, bound in (
            (FD_STDOUT, self.exec_stdout),
            (FD_STDERR, self.exec_stderr),
        ):
            held = None if bound is None else self.descriptors.get(fd)
            if held is not None and (held.file or held.stream):
                child.lent[fd] = held
        child.kept = self.set_aside()

    def set_aside(self) -> tuple[Inherited, ...]:
        """The streams this shell holds open under no descriptor of its
        own: what the redirects it runs a command under took over, and
        what the shells around it had set aside (``kept``)."""
        return (
            *self.kept,
            *(
                shadow.held
                for level in self.levels
                for shadow in level.shadowed.values()
                if shadow.held is not None
            ),
        )

    def open_files(self) -> Iterator[FileDescription]:
        """The files the shell's descriptors hold open to write, those a
        running redirect took over among them."""
        for table in (
            self.descriptors,
            *(level.before for level in self.levels),
        ):
            for descriptor in table.values():
                if descriptor.file is not None:
                    yield descriptor.file

    def open_inputs(self) -> list[SharedInput]:
        return [
            source
            for source in (
                self.exec_stdin,
                self.exec_stdout_input,
                self.exec_stderr_input,
                *(
                    descriptor.source
                    for descriptor in self.descriptors.values()
                ),
            )
            if source is not None
        ]

    def borrow_input(self, source: SharedInput) -> None:
        """Leave ``source`` to whoever handed it over to close, unless this
        shell opened it.

        Args:
            source (SharedInput): the input a statement was handed.
        """
        held = [*self.open_inputs(), *self._borrowed]
        if all(source.lines is not other.lines for other in held):
            self._borrowed = [*self._borrowed, source]

    async def release_inputs(self, inputs: list[SharedInput]) -> None:
        """Close the readers among ``inputs`` that this shell no longer
        names and did not inherit.

        Args:
            inputs (list[SharedInput]): the descriptors just let go.
        """
        await release_inputs(inputs, [*self.open_inputs(), *self._borrowed])

    async def close_inputs(self) -> None:
        """Close the readers this child shell opened, as it ends; the
        ones it inherited stay with the shell that opened them. The
        process substitutions it kept end with it, each ``>( )`` run out
        first (`exec > >(tee log)` writes all it was given) unless the
        shell was killed."""
        await release_inputs(self.open_inputs(), self._borrowed)
        task = asyncio.current_task()
        await self.end_substitutions(
            wait=task is None or not task.cancelling()
        )

    def catch_signal(self, signal: int, pid: int) -> bool | None:
        """How this shell answers ``signal`` sent to ``pid``: True when it
        keeps it for its action, which runs once the running command ends
        and cuts a ``wait`` short; False when it ignores it (``trap ''
        TERM``); None when it leaves it to what the signal does. An action
        it only lists, its parent's, is not its own, and a signal sent to
        the shell whose process it runs in (``$(kill $$)``) is not for it.

        Args:
            signal (int): the signal.
            pid (int): the process it was sent to.
        """
        action = self.signal_traps.get(signal)
        if (
            action is None
            or (action and self.signal_traps_inherited)
            or (self.process_id is not None and pid != self.process_id)
        ):
            return None
        if not action:
            return False
        self.pending_signals.add(signal)
        if self.signal_arrived is not None:
            self.signal_arrived.set()
        return True

    def takes_fatal_signal(self, signal: int, pid: int) -> bool:
        """Whether this shell takes ``signal`` sent to ``pid``, one it
        neither traps nor ignores, to run its EXIT action before it ends
        of it, as bash does: at once, its running command cut short and
        a ``wait`` too, with ``$?`` as the signal found it. Only an EXIT
        action of its own counts, and none while it runs.

        Args:
            signal (int): the signal.
            pid (int): the process it was sent to.
        """
        if (
            not self.exit_trap
            or self.exit_trap_inherited
            or self._trap_status is not None
            or (self.process_id is not None and pid != self.process_id)
        ):
            return False
        if self.fatal_signal is None:
            self.fatal_signal = signal
            self.status_before_signal = self.last_exit_code
        if self.signal_arrived is not None:
            self.signal_arrived.set()
        return True

    def keep_substitution(self, child: Substitution) -> None:
        """Keep a process substitution a descriptor of this shell names past
        its command. A ``<( )`` gives its path back, as bash closes the
        pipe's own descriptor once it is duplicated: the descriptors reading
        it go on through their line buffers (``readers``).

        Args:
            child (Substitution): the substitution.
        """
        if child.endpoint.readable:
            for descriptor in self.descriptors.values():
                source = descriptor.source
                if (
                    source is None
                    or source.pipe is None
                    or source.pipe.virtual != child.path
                ):
                    continue
                if all(source.lines is not lines for lines in child.readers):
                    child.readers.append(source.lines)
                source.pipe = None
            child.release()
        self.substitutions.append(child)

    def hold_substitutions(self, job: "SessionState") -> None:
        """Hold open each process substitution this shell kept that a
        child's copied descriptors name (``exec 3< <(cmd); cat <&3 &``, a
        later ``>( )`` writing to ``&3``) until the child closes the last
        of them or ends (``held_substitutions``), as a forked child's copy
        keeps a pipe open.

        Args:
            job (SessionState): the child's shell: a job's, a substitution's.
        """
        held = [child for child in self.substitutions if job._names(child)]
        for child in held:
            child.holds += 1
        job.held_substitutions.extend(held)

    def let_go_of_held(self) -> None:
        """Let go of every substitution this shell holds of the shell that
        started it, as it ends (``hold_substitutions``)."""
        held, self.held_substitutions = self.held_substitutions, []
        let_go_held(held)

    def _names(self, child: Substitution) -> bool:
        """Whether a descriptor of this shell still reads or writes a
        process substitution it kept.

        Args:
            child (Substitution): the substitution.
        """
        if not child.endpoint.readable:
            return child.path in self.named_pipes()
        return any(
            descriptor.source is not None
            and any(
                descriptor.source.lines is lines for lines in child.readers
            )
            for descriptor in self._kept_descriptors()
        )

    def _kept_descriptors(self) -> list[Descriptor]:
        """This shell's descriptors, and the ones a running redirect took
        over and puts back."""
        return [
            *self.descriptors.values(),
            *(
                shadow.kept
                for level in self.levels
                for shadow in level.shadowed.values()
                if shadow.kept is not None
            ),
        ]

    def named_pipes(self) -> set[str]:
        """The paths of the live pipes this shell's descriptors read or
        write."""
        named: set[str] = set()
        for descriptor in self._kept_descriptors():
            source = descriptor.source
            if source is not None and source.pipe is not None:
                named.add(source.pipe.virtual)
            if descriptor.file is not None and descriptor.file.pipe:
                named.add(descriptor.file.where.virtual)
        return named

    async def let_go_substitutions(self) -> None:
        """End the input of each process substitution this shell kept that
        no descriptor names any more (`exec 3<&-`), as closing the last
        descriptor on a pipe does: a `<( )` finds its reader gone, a
        `>( )` reads to the end. One that has ended gives its path back,
        and one a job still holds is the job's to end. One of its parent's
        this shell held and names no more it lets go of.
        """
        let_go_held([c for c in self.held_substitutions if not self._names(c)])
        self.held_substitutions = [
            c for c in self.held_substitutions if self._names(c)
        ]
        left: list[Substitution] = []
        for child in self.substitutions:
            named = self._names(child)
            if not named and child.holds:
                child.let_go = True
                continue
            if not named:
                _end_pipe(child)
            if named or not child.task.done():
                left.append(child)
            else:
                await close_readers(child.endpoint)
                child.release()
        self.substitutions = left

    async def end_substitutions(self, wait: bool = True) -> None:
        """End every process substitution this shell kept, as the shell
        ends and its descriptors close (``closed``).

        One a job still holds is the job's to end, unless they are stopped.
        A ``<( )`` may be reading an input that stays open, so it goes on
        with no reader, as bash waits for none.

        Args:
            wait (bool): wait for each ``>( )`` to run out; False stops
                them all.
        """
        self.closed = True
        ending, self.substitutions = self.substitutions, []
        if wait:
            for child in ending:
                child.let_go = child.let_go or bool(child.holds)
            ending = [child for child in ending if not child.holds]
            for child in ending:
                if child.endpoint.readable:
                    _let_go(child)
            ending = [child for child in ending if not child.endpoint.readable]
        for child in ending:
            _end_pipe(child)
            if not wait:
                child.task.cancel()
        try:
            await asyncio.gather(
                *(child.task for child in ending), return_exceptions=True
            )
        finally:
            for child in ending:
                await close_readers(child.endpoint)
                child.release()

    def variables_to_dict(self) -> dict[str, Any]:
        """The record's keys the variables fill: ``env``, ``arrays``,
        ``assocs``, ``var_attrs``, ``unassigned`` and ``managed``."""
        # A managed name serializes as its pointer, never its value: a
        # stored session may leak only where a secret lives. `env` skips
        # the name (the fetched plaintext must not land in the record)
        # while `var_attrs` keeps its letters, so a payload with the
        # `managed` key stripped still restores the name as
        # attributed-unset rather than dropping it. `$_` is the last
        # command's last word, the shell's own and gone by the next one,
        # so no record keeps it: `echo $TOKEN` would store the secret.
        records = [
            (name, var) for name, var in self.vars.records() if name != "_"
        ]
        managed = {
            name: var.managed
            for name, var in records
            if var.managed is not None
        }
        # `env` is every scalar and `var_attrs` the letters set on the
        # names that carry any, rather than one key holding both: `env`
        # is the shape an embedder writes and another language reads, so
        # it stays a plain name/value map, and the attributes ride
        # beside it. Without the second key a reload could only guess,
        # and guessing "exported" turned every plain `X=hello` into an
        # exported one on the first round trip.
        data: dict[str, Any] = {
            "env": {
                name: var.value
                for name, var in records
                if isinstance(var.value, str) and name not in managed
            },
        }
        # Arrays ride beside `env`, which stays the plain name/value map
        # an embedder reads: an indexed array by index, an associative
        # one in the order its keys were first assigned.
        arrays = {
            name: {str(i): v for i, v in var.value.elements.items()}
            for name, var in records
            if isinstance(var.value, ShellArray)
        }
        if arrays:
            data["arrays"] = arrays
        assocs = {
            name: dict(var.value)
            for name, var in records
            if isinstance(var.value, dict)
        }
        if assocs:
            data["assocs"] = assocs
        # Always written, even empty, because its *presence* is the
        # discriminator: a payload without it is read as a bare process
        # environment and every name in it comes back exported. Writing
        # it only when non-empty made `export -n X` (or any session whose
        # last attribute was cleared) serialize as a process environment,
        # so the reload re-exported everything it held.
        data["var_attrs"] = {
            name: stored_attrs(var) for name, var in records if var.attrs
        }
        # A name declared and never assigned (`declare x`, `declare -a y`)
        # holds no value: with no attribute either it would not be saved
        # at all, and an array would come back assigned and empty.
        shell = self.vars.shell
        unassigned = sorted(
            name
            for name, var in records
            if name not in managed
            and (var.value is None or shell.is_unassigned(name))
        )
        if unassigned:
            data["unassigned"] = unassigned
        if managed:
            refs: dict[str, dict[str, str]] = {}
            for name, ref in managed.items():
                entry = {"from": ref.source, "ref": ref.ref, "key": ref.key}
                if ref.eager:
                    entry["fetch"] = "eager"
                refs[name] = entry
            data["managed"] = refs
        return data

    def sync_hash(self) -> None:
        """Forget where each command was found once a write landed on
        PATH: bash empties its hash table on any assignment to PATH, the
        same value included, a prefix's, and ``unset PATH``."""
        if self.vars.shell.take_path_written():
            self.command_hash.clear()

    def sync_shopts(self) -> None:
        """Apply the ``dotglob`` setting a write to GLOBIGNORE made."""
        dotglob = self.vars.shell.take_dotglob()
        if dotglob is not None:
            self.shopts["dotglob"] = dotglob

    def to_dict(self, variables: bool = True) -> dict[str, Any]:
        """The session's record.

        Args:
            variables (bool): include the keys the variables fill; False
                leaves them out, for a flush that compares their store's
                version instead of reading them.
        """
        self.sync_shopts()
        data: dict[str, Any] = {
            "session_id": self.session_id,
            "cwd": self.cwd,
            "created_at": self.created_at,
            "generation": self.generation,
        }
        if variables:
            data.update(self.variables_to_dict())
        if self.functions:
            data["functions"] = dict(self.functions)
        if self.readonly_functions:
            data["readonly_functions"] = sorted(self.readonly_functions)
        if self.exported_functions:
            data["exported_functions"] = sorted(self.exported_functions)
        # The rest of what a shell keeps between lines, each only when it
        # differs from a fresh shell's, so a host that forgets its memory
        # brings the session back as it was left.
        if self.aliases:
            data["aliases"] = dict(self.aliases)
        # Each function's body runs the aliases its definition saw, not
        # the ones defined since, so the view goes with it.
        views = {}
        files = {}
        for name, source in self.functions.items():
            site = self.function_site(name, source)
            if site is None:
                continue
            if site.aliases is not None:
                views[name] = dict(site.aliases)
            if site.name != "environment":
                files[name] = site.name
        if views:
            data["function_aliases"] = views
        if files:
            data["function_files"] = files
        if self.shell_options:
            data["shell_options"] = dict(self.shell_options)
        if self.shopts:
            data["shopts"] = dict(self.shopts)
        if self.umask != _FRESH_UMASK:
            data["umask"] = self.umask
        if self.logical_cwd is not None:
            data["logical_cwd"] = self.logical_cwd
        if self.exit_trap is not None:
            data["exit_trap"] = self.exit_trap
        if self.err_trap is not None:
            data["err_trap"] = self.err_trap
        if self.return_trap is not None:
            data["return_trap"] = self.return_trap
        if self.signal_traps:
            data["signal_traps"] = {
                str(signal): action
                for signal, action in sorted(self.signal_traps.items())
            }
        if self.mount_modes is not None:
            data["mount_modes"] = {
                prefix: mode.value for prefix, mode in self.mount_modes.items()
            }
        vis = self.visibility
        if vis.paths is not None:
            data["hidden_paths"] = {
                "paths": list(vis.paths.paths),
                "patterns": list(vis.paths.patterns),
            }
        if vis.shown is not None:
            data["shown_paths"] = {
                "entries": [
                    {"path": e.path}
                    if e.mode is None
                    else {"path": e.path, "mode": e.mode.value}
                    for e in vis.shown.entries
                ]
            }
        if self.hide_reasons:
            data["hide_reasons"] = [
                {"patterns": list(g.patterns), "reason": g.reason}
                for g in self.hide_reasons
            ]
        if vis.vars is not None:
            data["hidden_vars"] = {
                "names": list(vis.vars.names),
                "patterns": list(vis.vars.patterns),
            }
        if self.commands is not None:
            data["command_trees"] = commands_to_dict(self.commands)
        if self.scripts:
            data["scripts"] = scripts_to_dict(self.scripts)
        if self.command_limits:
            data["command_limits"] = command_limits_to_json(
                self.command_limits
            )
        if self.network is not None:
            data["network"] = self.network
        if self.processes != DEFAULT_PROCESS_PERMISSIONS:
            data["processes"] = self.processes.model_dump()
        if self.profile is not None:
            data["profile"] = self.profile
        if self.decisions:
            data["decisions"] = [decision_to_dict(d) for d in self.decisions]
        return data

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "SessionState":
        recorded: dict[str, ShellVar] | None = None
        unassigned: list[str] = []
        if "env" in data or "var_attrs" in data or "managed" in data:
            data = dict(data)
            env = data.pop("env", {})
            attrs = data.pop("var_attrs", None)
            managed = data.pop("managed", None)
            arrays = data.pop("arrays", {})
            assocs = data.pop("assocs", {})
            unassigned = data.pop("unassigned", [])
            # No `var_attrs` at all means the payload is a bare process
            # environment -- an embedder's dict, or a record another
            # writer hand-built -- so every name in it is exported,
            # which is what a process environment means. With the key
            # present the attributes were recorded and are restored as
            # they were written.
            out_vars = (
                vars_from_env(env)
                if attrs is None
                else vars_from_dict(env, attrs)
            )
            for name, elements in arrays.items():
                out_vars[name] = ShellVar(
                    ShellArray({int(i): v for i, v in elements.items()}),
                    attrs_from_letters((attrs or {}).get(name, "")),
                )
            for name, entries in assocs.items():
                out_vars[name] = ShellVar(
                    dict(entries),
                    attrs_from_letters((attrs or {}).get(name, "")),
                )
            for name in unassigned:
                out_vars.setdefault(name, ShellVar(None, frozenset()))
            # A managed name restores declared-but-unfetched. The value
            # is forced back to None: a stored session must never carry
            # the plaintext, so one a tampered payload smuggles into
            # `env` is discarded rather than trusted.
            for name, m in (managed or {}).items():
                var = out_vars.get(
                    name, ShellVar(None, frozenset({VarAttr.EXPORT}))
                )
                out_vars[name] = replace(
                    var,
                    value=None,
                    managed=ManagedRef(
                        m["from"],
                        m["ref"],
                        m["key"],
                        m.get("fetch") == "eager",
                    ),
                )
            data["vars"] = out_vars
            if attrs is not None:
                recorded = out_vars
        for marks in ("readonly_functions", "exported_functions"):
            if marks in data:
                data = {**data, marks: set(data[marks])}
        # A session's own copies, so two loaded from one record share none.
        for table in ("aliases", "shell_options", "shopts"):
            if data.get(table) is not None:
                data = {**data, table: dict(data[table])}
        views = data.get("function_aliases") or {}
        files = function_sources(data.get("function_files") or {})
        modes = data.get("mount_modes")
        paths = data.get("hidden_paths")
        shown = data.get("shown_paths")
        reasons = data.get("hide_reasons")
        vars_ = data.get("hidden_vars")
        trees = data.get("command_trees")
        flat = data.get("commands")
        scripts = data.get("scripts")
        decisions = data.get("decisions")
        limits = data.get("command_limits")
        processes = data.get("processes")
        data = {
            key: value
            for key, value in data.items()
            if key
            not in (
                "hidden_paths",
                "shown_paths",
                "hidden_vars",
                "function_aliases",
                "function_files",
                "command_trees",
                "commands",
            )
        }
        if modes is not None:
            data["mount_modes"] = {
                prefix: MountMode(mode) for prefix, mode in modes.items()
            }
        if reasons is not None:
            data["hide_reasons"] = tuple(
                HideReason(
                    patterns=tuple(g.get("patterns", ())),
                    reason=g.get("reason", ""),
                )
                for g in reasons
            )
        commands = commands_from_dict(trees, flat)
        if commands is not None:
            data["commands"] = commands
        if trees is None and flat is not None:
            logger.warning(
                "session %s: its command rules were saved in an older "
                "format, so it is closed and its approvals are dropped; "
                "recreate it to run its profile's rules",
                data.get("session_id"),
            )
            data.pop("decisions", None)
            decisions = None
        if scripts is not None:
            data["scripts"] = scripts_from_dict(scripts)
        if decisions is not None:
            data["decisions"] = tuple(decision_from_dict(d) for d in decisions)
        if limits is not None:
            data["command_limits"] = {
                name: Limit.model_validate(limit)
                for name, limit in limits.items()
            }
        if processes is not None:
            data["processes"] = ProcessPermissions.model_validate(processes)
        if data.get("signal_traps") is not None:
            data["signal_traps"] = {
                int(signal): action
                for signal, action in data["signal_traps"].items()
            }
        if (
            paths is not None
            or shown is not None
            or vars_ is not None
            or processes is not None
        ):
            data["visibility"] = Visibility(
                paths=(
                    HiddenPaths(
                        paths=tuple(paths.get("paths", ())),
                        patterns=tuple(paths.get("patterns", ())),
                    )
                    if paths is not None
                    else None
                ),
                shown=(
                    ShownPaths(
                        entries=tuple(
                            ShowEntry(
                                path=e["path"],
                                mode=(
                                    MountMode(e["mode"])
                                    if "mode" in e
                                    else None
                                ),
                            )
                            for e in shown.get("entries", ())
                        )
                    )
                    if shown is not None
                    else None
                ),
                vars=(
                    HiddenVars(
                        names=tuple(vars_.get("names", ())),
                        patterns=tuple(vars_.get("patterns", ())),
                    )
                    if vars_ is not None
                    else None
                ),
                processes=data.get(
                    "processes", DEFAULT_PROCESS_PERMISSIONS
                ).list,
            )
        if "vars" in data:
            data["vars"] = ShellVars.of(data["vars"])
        session = cls(**data)
        for name, source in session.functions.items():
            if name in views or name in files:
                session._function_sites[name] = FunctionSite(
                    source,
                    (0, 0),
                    None,
                    dict(views[name]) if name in views else None,
                    files.get(name, "environment"),
                )
        if recorded is not None:
            # A recorded session comes back as it was written, so a
            # startup variable it had unset stays unset rather than being
            # seeded again; a bare environment starts a new shell.
            session.vars = ShellVars.of(recorded, secure_draw(session.ids))
            for name in unassigned:
                if isinstance(recorded[name].value, (ShellArray, dict)):
                    session.vars.shell.unassigned(name)
        return session

    @property
    def argv0(self) -> str:
        """What ``$0`` expands to.

        None is the shell itself; a nested `bash`/`sh` sets it to the
        script it is running, or to the name given after `-c`. An empty
        name is a name, so it is not folded into the default: GNU
        ``bash -c 'echo "[$0]"' ""`` prints ``[]``.
        """
        return SHELL_ARGV0 if self.script_name is None else self.script_name

    @property
    def line_number(self) -> int:
        """The line of the command running, ``$LINENO``: its row in the
        text that spelled it (``line_row``), as a body read again counts
        it (``_line_rows``), numbered on from where that text's parse
        starts (``_line_row``)."""
        node = self._line_node
        row = 0 if node is None else self.counted_line(node)
        return self._line_row + row + 1

    def line_of(self, node: TSNodeLike) -> int:
        """The line ``$LINENO`` reads while a node of the running parse
        runs.

        Args:
            node (TSNodeLike): the node.
        """
        return self._line_row + self.counted_line(node) + 1

    def counted_line(self, node: TSNodeLike, end: bool = False) -> int:
        """The line of the running parse's text a node is numbered by
        (``line_row``), or ends on, as its lines count it: as typed, or
        as bash prints a body it reads again (``_line_rows``).

        Args:
            node (TSNodeLike): a node of the running parse.
            end (bool): the line it ends on instead.
        """
        found = (
            None if self._line_rows is None else self._line_rows.get(node.id)
        )
        if found is not None:
            return found[1] if end else found[0]
        return source_row(node, end=True) if end else line_row(node)

    @property
    def bash_pid(self) -> int:
        """The process running the command, ``$BASHPID``: the subshell,
        stage or substitution it runs in, else the shell itself."""
        return self.process_id or self.shell_pid or 0

    @property
    def env(self) -> Mapping[str, str]:
        """The scalar variables, by name.

        Read-only, so an assignment into it raises instead of landing in
        a throwaway dict. A writer goes through `SessionView.set` (or
        `seed_var` when seeding a session before it is narrowed), so a
        hidden or readonly name refuses every write.
        """
        return _Records(self.vars, str)

    @property
    def arrays(self) -> Mapping[str, ShellArray]:
        """The indexed arrays, by name. Read-only, like `env`."""
        return _Records(self.vars, ShellArray)

    @property
    def assocs(self) -> Mapping[str, dict[str, str]]:
        """The associative arrays, by name. Read-only, like `env`."""
        return _Records(self.vars, dict)

    @property
    def readonly_vars(self) -> AbstractSet[str]:
        """The names `readonly` has marked. Read-only, like `env`."""
        return _ReadonlyNames(self.vars)

    def __setattr__(self, name: str, value: Any) -> None:
        if name == "vars" and not isinstance(value, ShellVars):
            ids = self.__dict__.get("ids")
            value = ShellVars.of(
                value, None if ids is None else secure_draw(ids)
            )
        object.__setattr__(self, name, value)
        # The shell draws a first `$RANDOM` seed from the session's ids, so
        # a new source, or a new shell, binds as it lands.
        if name in ("ids", "vars") and {"ids", "vars"} <= self.__dict__.keys():
            self.vars.shell.use_ids(secure_draw(self.ids))
        # The shell holds the hidden names itself, so a new visibility,
        # or a new shell, takes them as it lands, wherever it is set.
        if (
            name in ("visibility", "vars")
            and {
                "visibility",
                "vars",
            }
            <= self.__dict__.keys()
        ):
            self.hide_vars()

    def hide_vars(self) -> None:
        """Hand the shell the names the session's visibility hides."""
        self.vars.shell.hide(*self.hidden_vars())

    def hidden_vars(self) -> tuple[list[str], list[str]]:
        """The names and the patterns the session's visibility hides."""
        hidden = self.visibility.vars
        return (
            [] if hidden is None else list(hidden.names),
            [] if hidden is None else list(hidden.patterns),
        )

    def __post_init__(self) -> None:
        self.functions = function_sources(self.functions)
        # bash exports `$PWD` from startup, so a session that has never
        # run `cd` still has one. Seeding here rather than at lookup time
        # is what makes it an ordinary variable: assignable, unsettable,
        # and listed by `env`. "Exports" is literal -- it carries the
        # attribute, and `env` lists only the exported set.
        self.vars.setdefault(
            "PWD", ShellVar(self.cwd, frozenset({VarAttr.EXPORT}))
        )
        # A session starts with the PATH a machine's login hands root,
        # and does not export it: `env` does not list it and a child
        # process, such as a host interpreter or a program on a machine,
        # keeps its own.
        self.vars.setdefault("PATH", ShellVar(DEFAULT_PATH, frozenset()))
        # bash sets IFS at startup and never exports it, so a fresh shell
        # reads `${#IFS}` as 3 and `OLDIFS=$IFS ... IFS=$OLDIFS` puts the
        # default back rather than an empty IFS that splits nothing.
        self.vars.setdefault("IFS", ShellVar(IFS_DEFAULT, frozenset()))
        # bash starts OPTIND (an integer) and OPTERR at 1 and never exports
        # them, so `shift $((OPTIND-1))` works before any `getopts`.
        for name, var in STARTUP_VALUES.items():
            self.vars.setdefault(name, var)

    def fork(self, **overrides: Any) -> "SessionState":
        """Return a copy of this session with overrides applied.

        Every inherited field is copied deeply enough that mutations on
        the fork do not leak back into the source. The field list is
        INHERITED_FIELDS rather than a literal written out here, so a
        field added to the dataclass is propagated by construction.

        A caller that moves the fork with ``cwd`` supplies a physical
        path with no typed spelling behind it, so the source's logical
        name is dropped rather than left describing where the fork is
        not -- the same reasoning as `shell_dirs.set_cwd`. Deciding it
        here rather than at each call site is what keeps
        ``execute(cwd=...)`` from reporting the persistent session's old
        directory from ``pwd``.

        A fork is the same shell going on, so a startup variable the
        source unset stays unset (`unset IFS; ( ... )`) and the shell's
        records carry over whole; a fork given new variables starts them.

        Args:
            **overrides: Field-name kwargs to override on the copy.
        """
        return self._fork(overrides, None)

    def _copy(self, records: ShellVars) -> "SessionState":
        """This session as it stands, on ``records``.

        Every child shell is one, so its fields are set at once: each was
        checked as this session took it, and ``records`` hold what a new
        session seeds.

        Args:
            records (ShellVars): the copy's variables.
        """
        copied = object.__new__(SessionState)
        copied.__dict__.update(SessionState._started)
        for name, start in SessionState._made:
            copied.__dict__[name] = start()
        for name in INHERITED_FIELDS:
            value = getattr(self, name)
            copied.__dict__[name] = (
                copy_state(value)
                if isinstance(value, (dict, set, list))
                else value
            )
        copied.vars = records
        copied._borrowed = [*self._borrowed, *self.open_inputs()]
        return copied

    def _fork(
        self, overrides: dict[str, Any], records: ShellVars | None
    ) -> "SessionState":
        if not overrides:
            return self._copy(self.vars.fork() if records is None else records)
        given = {*overrides, *(() if records is None else ("vars",))}
        defaults: dict[str, Any] = {
            name: copy_state(getattr(self, name))
            for name in INHERITED_FIELDS
            if name not in given
        }
        defaults.update(overrides)
        if records is None and "vars" not in overrides:
            records = defaults["vars"]
        if records is not None:
            defaults["vars"] = ShellVars.of({})
        if "cwd" in overrides and "logical_cwd" not in overrides:
            defaults["logical_cwd"] = None
            # `$PWD` names where the session is, so it follows the move
            # even when the caller also supplied an env to layer on.
            moved = defaults["vars"] if records is None else records
            moved["PWD"] = ShellVar(
                overrides["cwd"], frozenset({VarAttr.EXPORT})
            )
        forked = SessionState(**defaults)
        if records is not None:
            forked.vars = records
        forked._borrowed = [*self._borrowed, *self.open_inputs()]
        return forked

    def subshell(self, records: ShellVars | None = None) -> "SessionState":
        """A child shell of this session: a fork that reads on from here.

        ``fork`` copies what a session keeps; a child shell (a command
        substitution, a subshell) also inherits the reader's position, the
        aliases being expanded and the local scopes, and reseeds
        ``$RANDOM`` on its first draw instead of replaying this session's
        seed. It lists this session's signal actions and runs none of them
        (``timeout`` signalling the program it runs).

        Args:
            records (ShellVars | None): the child's variables when a
                running expansion made them (a substitution's child
                shell); None copies this session's.
        """
        child = self._fork(
            {}, self.vars.subshell() if records is None else records
        )
        child._parse_current = self._parse_current
        child._parse_row = self._parse_row
        child._line_row = self._line_row
        child._line_rows = self._line_rows
        child._parse_name = self._parse_name
        child._parse_head = self._parse_head
        child._line_node = self._line_node
        child._alias_expansion = self._alias_expansion
        child.signal_traps_inherited = any(child.signal_traps.values())
        self.lend(child)
        return child

    def new_shell(self) -> "SessionState":
        """A new shell started from this session, as a nested ``bash`` is.

        bash runs a nested shell as a program of its own, which inherits
        the working directory, the umask, the open files and the
        environment: the exported variables, as plain exported strings
        (no array, no other attribute), and the functions ``export -f``
        marked. The rest starts as a fresh shell's does: the other
        variables and functions, the aliases, the ``set`` and ``shopt``
        options, ``$?``, ``$!``, ``$RANDOM``'s sequence, ``getopts``'s
        place, the call stack, any test its caller is in (``if bash -ec
        'false; ...'`` still ends at ``false``) and the startup
        variables, which bash never reads from its environment: IFS is
        dropped and ``STARTUP_VALUES`` restart. A managed variable not
        yet fetched crosses as its pointer, which the nested shell
        fetches through. ``HOME`` crosses as a machine's login exports it,
        though the session holds it unexported so a program keeps the
        home its own machine gives it.

        Args:
            None
        """
        exported = frozenset({VarAttr.EXPORT})
        variables: dict[str, ShellVar] = {}
        for name, var in self.vars.records():
            if name == "HOME" and isinstance(var.value, str):
                variables[name] = ShellVar(var.value, var.attrs & exported)
                continue
            if VarAttr.EXPORT not in var.attrs or name == "IFS":
                continue
            if not isinstance(var.value, str) and var.managed is None:
                continue
            start = STARTUP_VALUES.get(name)
            variables[name] = (
                ShellVar(var.value, exported, var.managed)
                if start is None
                else ShellVar(start.value, start.attrs | exported)
            )
        functions = {
            name: source
            for name, source in self.functions.items()
            if name in self.exported_functions
        }
        child = self.fork(
            vars=ShellVars.of(variables).subshell(),
            functions=functions,
            exported_functions=set(functions),
            readonly_functions=set(),
            _function_sites={
                name: site
                for name, site in self._function_sites.items()
                if name in functions
            },
            aliases={},
            command_hash={},
            _alias_marks={},
            _expand_aliases_marks={},
            shell_options={},
            shopts={},
            last_exit_code=0,
            pipe_status=(),
            last_bg_job_id=None,
            function_names=(),
            call_lines=(),
            source_files=(),
            _getopts_pos=0,
            _getopts_optind=None,
            errexit_ignored=False,
        )
        self.lend(child)
        child.kept = ()
        return child

    def function_site(self, name: str, body: str) -> FunctionSite | None:
        """Return the site recorded for this definition, if present.

        Args:
            name (str): the function's name.
            body (str): the definition being read.
        """
        site = self._function_sites.get(name)
        return site if site is not None and site.source == body else None

    def remove_function(self, name: str) -> None:
        """Remove a function with its definition site and export mark.

        Args:
            name (str): the function's name.
        """
        self.functions.pop(name, None)
        self._function_sites.pop(name, None)
        self.exported_functions.discard(name)


SessionState._started = {
    each.name: each.default
    for each in fields(SessionState)
    if each.name not in INHERITED_FIELDS and each.default is not MISSING
}
SessionState._made = tuple(
    (each.name, each.default_factory)
    for each in fields(SessionState)
    if each.name not in INHERITED_FIELDS
    and each.default_factory is not MISSING
)
