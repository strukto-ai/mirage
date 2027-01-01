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
import copy
from collections.abc import Callable, Mapping
from dataclasses import replace
from typing import Any

from mirage._rs import Shell
from mirage.context.session_context import SessionOwner
from mirage.io.async_line_iterator import release_inputs
from mirage.policy.profile import CompiledProfile
from mirage.policy.types import AdmissionRules, Decision, ProfileScripts
from mirage.rs.session import ShellVars
from mirage.secrets.config import EnvVar
from mirage.shell.variable import ShellVar
from mirage.types import MountMode
from mirage.utils.clock import Clock, SystemClock
from mirage.utils.ids import (
    IdSource,
    SystemIdSource,
    check_name,
    secure_draw,
)
from mirage.workspace.mount.namespace.ram import RAMNamespaceStore
from mirage.workspace.mount.namespace.store import NamespaceStore
from mirage.workspace.record.types import (
    CAS_MAX_RETRIES,
    RecordFields,
    generation_of,
)
from mirage.workspace.session.budget import check_env_fits, entry_bytes
from mirage.workspace.session.constants import VAR_KEYS
from mirage.workspace.session.resolve import (
    apply_profile,
    narrow,
    narrowing_of,
)
from mirage.workspace.session.session import (
    SessionState,
    vars_from_entries,
    vars_from_env,
)
from mirage.workspace.session.shell_dirs import seed_home, set_cwd

# What a flush compares a session against: a fork of its shell as its
# variables were saved, which shares their records rather than copying
# them, and the rest of its record. A clean session, or one whose change
# came back where it was (`TMP=x true`), is told apart without reading
# the variables out of the store.
Baseline = tuple[Shell, RecordFields]


def _baseline(session: SessionState) -> Baseline:
    """What the session would write now, as a flush compares it.

    Args:
        session (SessionState): the session to read.
    """
    return session.vars.shell.fork(), session.to_dict(variables=False)


def _written(saved: Shell, fields: RecordFields) -> Baseline:
    """The baseline of a record written whole, beside a fork of the shell
    its variables were read from.

    Args:
        saved (Shell): a fork of the shell as ``fields`` was made.
        fields (RecordFields): the record written.
    """
    rest = {key: value for key, value in fields.items() if key not in VAR_KEYS}
    return saved, copy.deepcopy(rest)


def _holds_managed(session: SessionState) -> bool:
    """Whether any of the session's variables carries a pointer.

    Args:
        session (SessionState): the session to scan.
    """
    return any(var.managed is not None for var in session.vars.values())


def _merge_seed_vars(
    session: SessionState, seed_vars: Mapping[str, ShellVar]
) -> None:
    """Fill in template names a stored record predates.

    A record written before the workspace's env block gained an entry
    holds no var for the new name, so a session hydrated from the
    record alone could never reach the credential the deployment just
    configured. The record's own entries win per name -- an overwrite,
    a re-export, a stored pointer all round-trip untouched -- and only
    an absent name gains the seed. The records are frozen, so sharing
    them across sessions is safe.

    Args:
        session (SessionState): a session hydrated from the store.
        seed_vars (Mapping[str, ShellVar]): the workspace's template.
    """
    for name, var in seed_vars.items():
        if name not in session.vars:
            session.vars[name] = var


def _seed_bytes(
    session: SessionState, seed_vars: Mapping[str, ShellVar]
) -> int:
    """The bytes :func:`_merge_seed_vars` adds to a stored record.

    Args:
        session (SessionState): a session hydrated from the store.
        seed_vars (Mapping[str, ShellVar]): the workspace's template.
    """
    return sum(
        entry_bytes(name, var.value)
        for name, var in seed_vars.items()
        if name not in session.vars
    )


class SessionManager(SessionOwner):
    """Owns the live session table over a storage-agnostic NamespaceStore.

    The same store type the Namespace keeps its nodes in, one table each
    per workspace: sessions are worked on in memory (creation stays
    synchronous), the store hydrates once at the first async entry
    point, and durable fields flush back at async boundaries (end of
    execute, snapshot, explicit persist). ``close``
    deletes from the store — closing a session revokes it everywhere —
    while process shutdown leaves stored sessions in place.

    Args:
        default_session_id (str): the id of the session made now.
        store (NamespaceStore | None): where sessions persist; None keeps
            them in memory.
        seed_vars (dict[str, ShellVar] | None): the workspace's env
            block, the template every session starts from.
        clock (Clock | None): the workspace clock a session's
            ``created_at`` is read on; None is the system clock.
        ids (IdSource | None): the workspace's id source, which each
            session's ``$RANDOM`` first draws from; None is the system
            source.
    """

    def __init__(
        self,
        default_session_id: str,
        store: NamespaceStore | None = None,
        seed_vars: dict[str, ShellVar] | None = None,
        clock: Clock | None = None,
        ids: IdSource | None = None,
    ) -> None:
        self._default_id = default_session_id
        self._clock: Clock = clock if clock is not None else SystemClock()
        self._ids: IdSource = ids if ids is not None else SystemIdSource()
        self._store = store if store is not None else RAMNamespaceStore()
        self._sessions: dict[str, SessionState] = {}
        self._locks: dict[str, asyncio.Lock] = {}
        self._line_locks: dict[str, asyncio.Lock] = {}
        # The top-level lines running on each session id.
        self._running: dict[str, int] = {}
        # Each session a line of its own runs on, as that line found it.
        self._found: dict[str, SessionState] = {}
        # What the store last saw from us, per session id. Flush
        # compares against this to skip clean sessions without a
        # network read, and to avoid clobbering other writers.
        self._persisted: dict[str, Baseline] = {}
        # The workspace's env block, translated: seeded onto the
        # default session now and copied into every created session as
        # its template. The records are frozen, so sharing them across
        # sessions is safe; each session gets its own dict.
        self._seed_vars = dict(seed_vars) if seed_vars else {}
        self._has_managed = any(
            var.managed is not None for var in self._seed_vars.values()
        )
        self._sessions[default_session_id] = SessionState(
            session_id=default_session_id,
            vars=ShellVars.of(self._seed_vars),
            created_at=self._clock.now(),
            ids=self._ids,
        )
        seed_home(self._sessions[default_session_id])
        self._locks[default_session_id] = asyncio.Lock()
        self._loaded = False
        self._load_lock = asyncio.Lock()
        self._default_profile: CompiledProfile | None = None
        # The workspace's max_env, which a created session must start
        # within; None for no cap.
        self.max_env: int | None = None
        # How the workspace reads back the rules a record held, which
        # keeps only their trees; None keeps them as stored.
        self.rules_read: Callable[[AdmissionRules], AdmissionRules] | None = (
            None
        )
        self.validate_narrowing: (
            Callable[[str, CompiledProfile], None] | None
        ) = None

    @property
    def loaded(self) -> bool:
        """Whether sessions are hydrated from the store; it never turns off."""
        return self._loaded

    @property
    def has_managed_env(self) -> bool:
        """True once any session may hold a managed variable.

        The fill step is skipped entirely while this is False, so it is
        sticky-true: set by the workspace's env block, a created
        session's own entries, a hydrated record, or a snapshot, and
        never cleared (a detached name costs nothing extra -- the fill
        pass finds nothing to fetch and returns).
        """
        return self._has_managed

    @property
    def seed_vars(self) -> dict[str, ShellVar]:
        """The env template a created session starts from, copied."""
        return dict(self._seed_vars)

    def restore_seed(self, seed_vars: Mapping[str, ShellVar]) -> None:
        """Install the env template a snapshot or copy carried over.

        The template is constructor state, so `_from_state` rebuilds a
        workspace without it; existing sessions recover their own vars,
        but a session created afterward would start bare while its
        older siblings still carry every workspace env entry. Sticky on
        `has_managed_env`, like every other writer of it.

        Args:
            seed_vars (Mapping[str, ShellVar]): the restored template.
        """
        self._seed_vars = dict(seed_vars)
        self._has_managed = self._has_managed or any(
            var.managed is not None for var in self._seed_vars.values()
        )

    @property
    def default_profile(self) -> CompiledProfile | None:
        """The document's default profile, as compiled for this workspace."""
        return self._default_profile

    @default_profile.setter
    def default_profile(self, compiled: CompiledProfile | None) -> None:
        """Shape the default session by the document's default profile.

        The workspace's own session is a session created without a
        name, so ``profiles.default`` reaches it the way it reaches
        ``create_session(id)``: applied in full now (modes, hides,
        exported env, cwd), and its narrowing stamped again after
        hydration, where a record from before the profile existed would
        otherwise wake the primary agent unrestricted. None (no default
        profile) leaves the session, and hydration, as they were.

        Args:
            compiled (CompiledProfile | None): the compiled default
                profile, infrastructure prefixes already folded in.
        """
        self._default_profile = compiled
        if compiled is not None:
            default = self._sessions[self._default_id]
            apply_profile(default, compiled)
            if "HOME" not in self._seed_vars and "HOME" not in (
                compiled.setup.env or {}
            ):
                seed_home(default, again=True)
            self._has_managed = self._has_managed or _holds_managed(default)

    def _read_back(
        self, rules: AdmissionRules | None
    ) -> AdmissionRules | None:
        if rules is None or self.rules_read is None:
            return rules
        return self.rules_read(rules)

    def restate_commands(
        self,
        restate: Callable[[AdmissionRules | None], AdmissionRules | None],
    ) -> None:
        """Hold every live session's command trees, and the default
        profile's, as ``restate`` gives them back: how a CLI registered
        after the trees were compiled has their names read by its
        grammar.

        Args:
            restate (Callable): the trees as they should be held.
        """
        restated = {
            key: restate(session.commands)
            for key, session in self._sessions.items()
        }
        default = self._default_profile
        if default is not None:
            policies = default.policies
            default = replace(
                default,
                policies=replace(
                    policies, commands=restate(policies.commands)
                ),
            )
        for key, rules in restated.items():
            self._sessions[key].commands = rules
        self._default_profile = default

    def commands_of(self, session_id: str) -> AdmissionRules | None:
        """The admission rules one session runs under
        (SessionCommandsQuery).

        The default profile's rules for an id this manager does not know,
        the empty id of an unbound entry point included (FUSE, the host's own
        ``ws.vfs``), so an entry point that names no session is judged like a
        session that named no profile rather than judged not at all.

        Args:
            session_id (str): the session, empty when none is bound.
        """
        session = self._sessions.get(session_id)
        if session is None:
            return (
                self._default_profile.policies.commands
                if self._default_profile is not None
                else None
            )
        return session.commands

    def scripts_of(self, session_id: str) -> ProfileScripts:
        """The policy programs of the profile one session runs under, by
        method (SessionScriptsQuery).

        The default profile's for an id this manager does not know, the
        same fallback ``commands_of`` makes and for the same reason: an
        entry point that names no session is judged like a session that named
        no profile.

        Args:
            session_id (str): the session, empty when none is bound.
        """
        session = self._sessions.get(session_id)
        if session is None:
            return (
                self._default_profile.policies.scripts
                if self._default_profile is not None
                else {}
            )
        return session.scripts

    def decision_sessions(self) -> tuple[str, ...]:
        """Every session id holding decision records
        (SessionDecisionsQuery)."""
        return tuple(sid for sid, s in self._sessions.items() if s.decisions)

    def decisions_of(self, session_id: str) -> tuple[Decision, ...]:
        """The decision records one session holds
        (SessionDecisionsQuery).

        Read off the registered session, never a fork, so a line
        running in a background copy sees the same answers.

        Args:
            session_id (str): the session.
        """
        return self.get(session_id).decisions

    def set_decisions(
        self, session_id: str, records: tuple[Decision, ...]
    ) -> None:
        """Replace one session's decision records
        (SessionDecisionsQuery); durable at the next flush.

        Args:
            session_id (str): the session.
            records (tuple[Decision, ...]): the new list.
        """
        self.get(session_id).decisions = records

    @property
    def default_id(self) -> str:
        return self._default_id

    @property
    def store(self) -> NamespaceStore:
        return self._store

    @property
    def cwd(self) -> str:
        return self._sessions[self._default_id].cwd

    @cwd.setter
    def cwd(self, value: str) -> None:
        for session in self.copies(self._default_id):
            set_cwd(session, value)

    @property
    def env(self) -> Mapping[str, str]:
        return self._sessions[self._default_id].env

    @env.setter
    def env(self, value: dict[str, str]) -> None:
        for session in self.copies(self._default_id):
            session.vars = ShellVars.of(
                vars_from_env(value), secure_draw(session.ids)
            )

    def adopt_default(self, session_id: str) -> None:
        """Re-key the default session to an externally decided id.

        Two callers: attach (the discovery record already names a
        default session, so the freshly minted placeholder re-keys
        before hydration lands the stored durable fields on it) and
        snapshot restore (the snapshot's default identity wins). The
        store itself is untouched; the next flush or snapshot replace
        writes the new key.

        Args:
            session_id (str): the default session id to adopt.
        """
        if session_id == self._default_id:
            return
        self._persisted.pop(self._default_id, None)
        self._found.pop(self._default_id, None)
        if session_id in self._sessions:
            del self._sessions[self._default_id]
            del self._locks[self._default_id]
            self._line_locks.pop(self._default_id, None)
        else:
            session = self._sessions.pop(self._default_id)
            session.session_id = session_id
            self._sessions[session_id] = session
            self._locks[session_id] = self._locks.pop(self._default_id)
            held = self._line_locks.pop(self._default_id, None)
            if held is not None:
                self._line_locks[session_id] = held
        self._default_id = session_id

    async def ensure_loaded(self) -> None:
        """Hydrate sessions from the store once.

        Stored sessions fill in ids this process has not created;
        locally created sessions win a conflict (they overwrite the
        store on the next flush). The default session adopts the stored
        durable fields so a restarted daemon keeps its cwd/env.
        """
        if self._loaded:
            return
        async with self._load_lock:
            if self._loaded:
                return
            # A record past max_env, with the env entries the merge adds,
            # refuses the load before any session changes, as a snapshot
            # past it does. A record a local session replaced is skipped.
            records = {
                sid: SessionState.from_dict(fields)
                for sid, fields in (await self._store.load()).items()
                if sid == self._default_id or sid not in self._sessions
            }
            for sid, record in records.items():
                record.commands = self._read_back(record.commands)
                if self.validate_narrowing is not None:
                    effective = (
                        self._default_profile
                        if sid == self._default_id
                        else None
                    )
                    self.validate_narrowing(
                        sid, effective or narrowing_of(record)
                    )
                check_env_fits(
                    record,
                    self.max_env,
                    _seed_bytes(record, self._seed_vars),
                )
            for sid, stored in records.items():
                if sid == self._default_id:
                    default = self._sessions[self._default_id]
                    set_cwd(default, stored.cwd)
                    default.vars = stored.vars
                    default.functions = stored.functions
                    # The sites the record keeps: each function's alias
                    # view.
                    default._function_sites = dict(stored._function_sites)
                    default.readonly_functions = stored.readonly_functions
                    default.exported_functions = stored.exported_functions
                    default.created_at = stored.created_at
                    default.mount_modes = stored.mount_modes
                    # The hidden shapes are durable restrictions, not
                    # scratch state: dropping them here would wake a
                    # restarted daemon unrestricted and let the next
                    # flush erase them from the store.
                    default.visibility = stored.visibility
                    default.hide_reasons = stored.hide_reasons
                    default.commands = stored.commands
                    default.scripts = stored.scripts
                    # The host's standing answers are session state
                    # like cwd: dropped here, an approved line would
                    # ask again after a restart and the next flush
                    # would erase the record from the store.
                    default.decisions = stored.decisions
                    # The rest of the shell as the last line left it, so
                    # a restart keeps its aliases, options, mask, traps
                    # and spelled cwd.
                    default.aliases = stored.aliases
                    default.shell_options = stored.shell_options
                    default.shopts = stored.shopts
                    default.umask = stored.umask
                    default.logical_cwd = stored.logical_cwd
                    default.exit_trap = stored.exit_trap
                    default.err_trap = stored.err_trap
                    default.return_trap = stored.return_trap
                    default.signal_traps = stored.signal_traps
                    default.generation = stored.generation
                    # Hydrated sessions start clean: baseline what the
                    # store holds so the next flush skips them.
                    self._persisted[sid] = _baseline(default)
                    # The document outranks the record for the fields
                    # no line can edit; stamped after the baseline so a
                    # stale record is rewritten on the next flush.
                    if self._default_profile is not None:
                        narrow(default, self._default_profile)
                    # Same order for the same reason: an env entry the
                    # record predates lands durably on the next flush.
                    _merge_seed_vars(default, self._seed_vars)
                    self._has_managed = self._has_managed or _holds_managed(
                        default
                    )
                    continue
                stored.ids = self._ids
                self._sessions[sid] = stored
                self._locks[sid] = asyncio.Lock()
                self._persisted[sid] = _baseline(stored)
                _merge_seed_vars(stored, self._seed_vars)
                self._has_managed = self._has_managed or _holds_managed(stored)
            self._loaded = True

    async def flush(self, session_id: str | None = None) -> None:
        """Persist one session, or all sessions at a workspace boundary.

        Args:
            session_id (str | None): session to persist; None flushes all.
        """
        if session_id is None:
            sessions = list(self._sessions.values())
        else:
            session = self._sessions.get(session_id)
            sessions = [] if session is None else [session]
        for session in sessions:
            lock = self._locks.get(session.session_id)
            if lock is None:
                continue
            async with lock:
                if self._sessions.get(session.session_id) is session:
                    await self._flush_one(session)

    def begin_line(self, session: SessionState) -> str:
        """Count a top-level line running on ``session``, or beside it on
        a copy. Gives the id it is counted under, since the session may
        get another while the line runs.

        Args:
            session (SessionState): the session the line runs on.
        """
        sid = session.session_id
        self._running[sid] = self._running.get(sid, 0) + 1
        if self._sessions.get(sid) is session:
            self._found[sid] = session.fork()
        return sid

    def copies(self, session_id: str) -> tuple[SessionState, ...]:
        """A session, and its copy as the line running on it found it if
        one is: what the host gives a session goes to both, so a line
        beside that one has it too.

        Args:
            session_id (str): the session.
        """
        held = self._sessions.get(session_id), self._found.get(session_id)
        return tuple(session for session in held if session is not None)

    def at_rest(self, session_id: str) -> SessionState:
        """A session as the line running on it found it: what a line beside
        that one is a copy of, since what a line is in the middle of
        (``TOKEN=x cmd``, a redirect, a test, a function's locals) is its
        own. What the session may do is as of now, since a profile may
        have replaced another while the line runs.

        Args:
            session_id (str): an existing session.
        """
        session = self._sessions[session_id]
        found = self._found.get(session_id)
        if found is None:
            return session
        narrow(found, narrowing_of(session))
        return found

    async def end_line(
        self, session: SessionState, counted: str | None
    ) -> None:
        """Persist a session as a line on it ends. A line run inside a
        top-level one still running on it (`$( )`, `eval`) leaves that to
        the top-level line's end, which writes the same record; once no
        top-level line runs (a host task that outlived its line), the
        line persists its own write. A line beside the session's own
        leaves it to that one's end likewise.

        Args:
            session (SessionState): the session the line ran on.
            counted (str | None): what ``begin_line`` gave for the line;
                None for one it did not count.
        """
        sid = session.session_id
        if counted is not None:
            left = self._running.pop(counted, 1) - 1
            if left:
                self._running[counted] = left
            if self._sessions.get(sid) is session:
                self._found.pop(sid, None)
            if sid in self._found:
                return
        elif sid in self._running:
            return
        await self.flush(sid)

    async def settle(self) -> None:
        """Wait for admitted session writes before their store closes."""
        for lock in list(self._locks.values()):
            async with lock:
                pass

    async def _flush_one(self, session: SessionState) -> None:
        """Persist one session, retrying when another writer races us."""
        sid = session.session_id
        kept = self._persisted.get(sid)
        if (
            kept is not None
            and session.vars.shell.same_vars(kept[0])
            and kept[1] == session.to_dict(variables=False)
        ):
            return  # clean: the store already has exactly this state
        for _ in range(CAS_MAX_RETRIES):
            expected = session.generation
            session.generation = expected + 1
            saved = session.vars.shell.fork()
            fields = session.to_dict()
            try:
                placed = await self._store.cas_set(sid, fields, expected)
            except asyncio.CancelledError:
                # Cancellation does not say the write was refused: a
                # disk CAS releases its lockfile in a `finally`, and a
                # Redis or S3 response can be cancelled after the server
                # committed. Roll the generation back to the one the
                # store most likely holds, since the cancel usually
                # lands before the commit and the retry loop reconciles
                # it from either side. But drop the baseline: rolling
                # the generation back is exactly what makes a restored
                # session serialize to the record we believe we wrote,
                # so keeping it would leave a committed-then-cancelled
                # write standing with nothing dirty to flush. The
                # TypeScript twin needs neither half, since a rejected
                # `casSet` leaves the generation ahead of the baseline
                # and the next flush writes anyway.
                session.generation = expected
                self._persisted.pop(sid, None)
                raise
            if placed:
                # Deep copy: to_dict() returns nested dicts the caller
                # may go on to mutate, and the baseline this is compared
                # against must stay frozen at what was written.
                self._persisted[sid] = _written(saved, fields)
                return
            # Lost the race: adopt the winner's generation and retry
            # our content on top (last-writer-wins until a merge
            # policy exists).
            session.generation = expected
            stored = (await self._store.load()).get(sid)
            if stored is not None:
                session.generation = generation_of(stored)
        raise RuntimeError(
            f"session {sid!r} flush kept conflicting with another writer"
        )

    async def replace_from_snapshot(
        self, sessions: list[SessionState]
    ) -> None:
        """Adopt a snapshot's session table and replace the store.

        The snapshot wins over prior store contents, mirroring
        ``Namespace.replace_nodes``.
        """
        self._loaded = True
        written = {
            s.session_id: (s.vars.shell.fork(), s.to_dict())
            for s in (*self._sessions.values(), *sessions)
        }
        for session in sessions:
            session.commands = self._read_back(session.commands)
            self._has_managed = self._has_managed or _holds_managed(session)
            if session.session_id in self._found:
                self._found[session.session_id] = session.fork()
        await self._store.replace_all(
            {sid: fields for sid, (_, fields) in written.items()}
        )
        self._persisted = {
            sid: _written(saved, fields)
            for sid, (saved, fields) in written.items()
        }

    def create(
        self,
        session_id: str,
        mount_modes: dict[str, MountMode] | None = None,
        env: Mapping[str, str | EnvVar | Mapping[str, Any]] | None = None,
        profile: CompiledProfile | None = None,
    ) -> SessionState:
        """Create a session, seeded with the workspace's env template.

        Args:
            session_id (str): unique id for the session.
            mount_modes (dict[str, MountMode] | None): per-mount modes.
            env (Mapping[str, str | EnvVar | Mapping[str, Any]] | None):
                this session's own env entries, literal or managed,
                merged over the template (session entries win).
            profile (CompiledProfile | None): the profile it is created
                under, applied here so a pointer its env names counts
                toward ``has_managed_env``.
        """
        check_name("session id", session_id)
        if session_id in self._sessions:
            raise ValueError(f"Session {session_id!r} already exists")
        seeded = dict(self._seed_vars)
        if env is not None:
            seeded.update(vars_from_entries(env))
        session = SessionState(
            session_id=session_id,
            mount_modes=mount_modes,
            vars=ShellVars.of(seeded),
            created_at=self._clock.now(),
            ids=self._ids,
        )
        if profile is not None:
            apply_profile(session, profile)
        seed_home(session)
        check_env_fits(session, self.max_env)
        self._has_managed = self._has_managed or _holds_managed(session)
        self._sessions[session_id] = session
        self._locks[session_id] = asyncio.Lock()
        return session

    def get(self, session_id: str) -> SessionState:
        return self._sessions[session_id]

    def has(self, session_id: str) -> bool:
        return session_id in self._sessions

    async def set_profile(
        self, session_id: str, compiled: CompiledProfile
    ) -> SessionState:
        """Replace restrictions without resetting the session's scratch state.

        Args:
            session_id (str): an existing, hydrated session.
            compiled (CompiledProfile): its replacement profile.
        """
        async with self._locks[session_id]:
            session = self.get(session_id)
            candidate = copy.copy(session)
            # The copy hides names on a shell of its own: narrowing the
            # live one before the write lands would show what the old
            # profile hid, and keep showing it if the write failed.
            candidate.vars = session.vars.fork()
            narrow(candidate, compiled)
            await self._flush_one(candidate)
            narrow(session, compiled)
            session.generation = candidate.generation
            if session_id == self._default_id:
                self._default_profile = compiled
            return session

    def list(self) -> list[SessionState]:
        return list(self._sessions.values())

    async def close(
        self, session_id: str, removed: Callable[[], None] | None = None
    ) -> None:
        if session_id == self._default_id:
            raise ValueError("Cannot close the default session")
        if session_id not in self._sessions:
            raise KeyError(session_id)
        async with self._locks[session_id]:
            closing = self._sessions[session_id]
            keep = [
                source
                for key, session in self._sessions.items()
                if key != session_id
                for source in session.open_inputs()
            ]
            await release_inputs(closing.open_inputs(), keep)
            await closing.end_substitutions(wait=False)
            del self._sessions[session_id]
            self._found.pop(session_id, None)
        del self._locks[session_id]
        self._line_locks.pop(session_id, None)
        self._persisted.pop(session_id, None)
        if removed is not None:
            removed()
        await self._store.delete([session_id])

    def line_lock_for(self, session_id: str) -> asyncio.Lock:
        """The lock a top-level line on ``session_id`` holds while it runs.

        One line of a session at a time, as one bash process runs one line
        at a time. Kept apart from the persistence lock: a line holds
        this lock for its whole run and flushes under that one at its end.

        Args:
            session_id (str): an existing session.
        """
        if session_id not in self._sessions:
            raise KeyError(session_id)
        return self._line_locks.setdefault(session_id, asyncio.Lock())
