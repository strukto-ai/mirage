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

import time
from collections.abc import Callable

from mirage.cache.staged.types import LandedFile, StagedLanding
from mirage.cache.types import OwnRead
from mirage.machine.program import host_owner, owner_runs
from mirage.machine.types import MachineOwner, MachineStart
from mirage.types import JsonValue
from mirage.workspace.record.types import CAS_MAX_RETRIES, generation_of
from mirage.workspace.session import SessionManager
from mirage.workspace.store import WorkspaceStateStore

# Changes one machine's entries in the record's ``machines`` and
# ``machine_starts``, in place, answering whether the record needs writing.
MachineChange = Callable[[dict[str, JsonValue], dict[str, JsonValue]], bool]


def _owner_from(value: JsonValue) -> MachineOwner | None:
    """The process a record entry names; None for a value that is not
    one.

    Args:
        value (JsonValue): the entry's ``owner``.
    """
    if not isinstance(value, dict):
        return None
    host, pid, started = (value.get(k) for k in ("host", "pid", "started"))
    if not isinstance(host, str) or not isinstance(pid, int):
        return None
    if not isinstance(started, (int, float)):
        return None
    return MachineOwner(host, pid, float(started))


def _owner_entry(owner: MachineOwner) -> dict[str, JsonValue]:
    """``owner`` as the record keeps it.

    Args:
        owner (MachineOwner): the process.
    """
    return {"host": owner.host, "pid": owner.pid, "started": owner.started}


def _start_from(value: JsonValue) -> MachineStart | None:
    """The start a record entry keeps; None for an entry that is not one.

    Args:
        value (JsonValue): the entry under ``machine_starts``.
    """
    if not isinstance(value, dict):
        return None
    tag, at = value.get("tag"), value.get("at")
    if not isinstance(tag, str) or not isinstance(at, (int, float)):
        return None
    owner = _owner_from(value.get("owner"))
    if owner is None:
        return None
    return MachineStart(tag, owner, float(at))


def _start_entry(start: MachineStart) -> dict[str, JsonValue]:
    """``start`` as the record keeps it.

    Args:
        start (MachineStart): the start under way.
    """
    return {
        "tag": start.tag,
        "owner": _owner_entry(start.owner),
        "at": start.at,
    }


def _landed_entry(file: LandedFile) -> dict[str, JsonValue]:
    """One file of a landing as the record keeps it.

    Args:
        file (LandedFile): the file.
    """
    before = file.before
    return {
        "path": file.path,
        "prefix": file.prefix,
        "before": before if isinstance(before, str) else None,
        "absent": before is OwnRead.ABSENT,
        "appended": file.appended,
        "location": file.location,
        "kept": file.kept,
    }


def _landed_from(value: JsonValue) -> LandedFile | None:
    """The landing file a record entry keeps; None for one that is not.

    Args:
        value (JsonValue): one of the entry's ``files``.
    """
    if not isinstance(value, dict):
        return None
    path, prefix = value.get("path"), value.get("prefix")
    before, kept = value.get("before"), value.get("kept")
    location = value.get("location")
    if not isinstance(path, str) or not isinstance(prefix, str):
        return None
    if not isinstance(location, str):
        return None
    if before is not None and not isinstance(before, str):
        return None
    if kept is not None and not isinstance(kept, str):
        return None
    return LandedFile(
        path,
        prefix,
        OwnRead.ABSENT if value.get("absent") is True else before,
        value.get("appended") is True,
        location,
        kept,
    )


def _landing_from(unit: str, value: JsonValue) -> StagedLanding | None:
    """The landing a record entry keeps; None for one that is not.

    Args:
        unit (str): the landing's id.
        value (JsonValue): the entry under ``staged_landings``.
    """
    if not isinstance(value, dict):
        return None
    listed = value.get("files")
    if not isinstance(listed, list):
        return None
    files = [_landed_from(each) for each in listed]
    if any(file is None for file in files):
        return None
    return StagedLanding(unit, tuple(f for f in files if f is not None))


class WorkspaceMeta:
    """The workspace's metadata record in the state store.

    Siblings pointed at the same store find a workspace's sessions and
    its default session through this record. It is written once per
    process and an existing record always wins, so attaching to a known
    workspace adopts its stored session pointer rather than the
    provisional id minted at construction.

    Args:
        workspace_id (str): the workspace this record describes.
        store (WorkspaceStateStore): where the record lives.
        sessions (SessionManager): told to adopt an adopted default.
        default_session_id (str): the provisional id minted at
            construction.
        session_id_explicit (bool): the caller named a session, so a
            stored pointer must not override it.
    """

    def __init__(
        self,
        workspace_id: str,
        store: WorkspaceStateStore,
        sessions: SessionManager,
        default_session_id: str,
        session_id_explicit: bool,
    ) -> None:
        self._workspace_id = workspace_id
        self._store = store
        self._sessions = sessions
        self._default_session_id = default_session_id
        self._session_id_explicit = session_id_explicit
        self._written = False

    @property
    def workspace_id(self) -> str:
        return self._workspace_id

    @property
    def written(self) -> bool:
        """Whether the record is settled for this process; it never turns
        off."""
        return self._written

    @property
    def default_session_id(self) -> str:
        return self._default_session_id

    async def recall(self, name: str) -> str | None:
        """The machine Mirage started for ``name``, from the record's
        ``machines``; None when none.

        Args:
            name (str): the machine's name under ``machines:``.
        """
        record = await self._store.load_meta(self._workspace_id)
        machines = record.get("machines") if record is not None else None
        instance = machines.get(name) if isinstance(machines, dict) else None
        return instance if isinstance(instance, str) else None

    async def remember(self, name: str, instance: str) -> None:
        """Keep ``instance`` under the record's ``machines`` as the
        machine started for ``name``, ending its start under way.

        Args:
            name (str): the machine's name under ``machines:``.
            instance (str): its provider's id.
        """

        def change(
            machines: dict[str, JsonValue], starts: dict[str, JsonValue]
        ) -> bool:
            machines[name] = instance
            starts.pop(name, None)
            return True

        await self._write(change)

    async def forget(self, name: str) -> None:
        """Drop the machine kept for ``name`` from the record's
        ``machines``, and its start under way.

        Args:
            name (str): the machine's name under ``machines:``.
        """

        def change(
            machines: dict[str, JsonValue], starts: dict[str, JsonValue]
        ) -> bool:
            machines.pop(name, None)
            starts.pop(name, None)
            return True

        await self._write(change)

    async def remembered(self) -> dict[str, str]:
        """Every machine the record's ``machines`` keeps, by name."""
        record = await self._store.load_meta(self._workspace_id)
        machines = record.get("machines") if record is not None else None
        if not isinstance(machines, dict):
            return {}
        return {
            name: instance
            for name, instance in machines.items()
            if isinstance(name, str) and isinstance(instance, str)
        }

    async def start_of(self, name: str) -> MachineStart | None:
        """The start of ``name`` under way, from the record's
        ``machine_starts``; None when none is.

        Args:
            name (str): the machine's name under ``machines:``.
        """
        record = await self._store.load_meta(self._workspace_id)
        starts = record.get("machine_starts") if record is not None else None
        return (
            _start_from(starts.get(name)) if isinstance(starts, dict) else None
        )

    async def machine_starts(self) -> dict[str, MachineStart]:
        """Every start under way the record's ``machine_starts`` keeps,
        by name."""
        record = await self._store.load_meta(self._workspace_id)
        starts = record.get("machine_starts") if record is not None else None
        if not isinstance(starts, dict):
            return {}
        found = {
            name: _start_from(value)
            for name, value in starts.items()
            if isinstance(name, str)
        }
        return {
            name: start for name, start in found.items() if start is not None
        }

    async def begin_start(
        self, name: str, start: MachineStart
    ) -> MachineStart | None:
        """Keep ``start`` under the record's ``machine_starts`` unless a
        start of ``name`` already is, answering the one kept; None, and
        nothing kept, when ``machines`` already keeps a machine for
        ``name``, as another build may have kept since this one looked.

        Args:
            name (str): the machine's name under ``machines:``.
            start (MachineStart): the start this build is making.
        """
        held: list[MachineStart | None] = []

        def change(
            machines: dict[str, JsonValue], starts: dict[str, JsonValue]
        ) -> bool:
            if isinstance(machines.get(name), str):
                held.append(None)
                return False
            current = _start_from(starts.get(name))
            held.append(start if current is None else current)
            if current is not None:
                return False
            starts[name] = _start_entry(start)
            return True

        await self._write(change)
        return held[-1]

    async def adopt(self, name: str, tag: str, instance: str) -> bool:
        """Keep ``instance``, the machine the start tagged ``tag`` made,
        under ``machines``, ending that start; whether it is kept now. A
        start with another tag stays, and nothing is written for it.

        Args:
            name (str): the machine's name under ``machines:``.
            tag (str): the start's tag.
            instance (str): the machine it made, its provider's id.
        """
        kept: list[bool] = []

        def change(
            machines: dict[str, JsonValue], starts: dict[str, JsonValue]
        ) -> bool:
            current = _start_from(starts.get(name))
            if current is None or current.tag != tag:
                kept.append(machines.get(name) == instance)
                return False
            kept.append(True)
            machines[name] = instance
            del starts[name]
            return True

        await self._write(change)
        return kept[-1]

    async def release_start(self, name: str, tag: str) -> None:
        """Keep the start of ``name`` tagged ``tag`` for a later build to
        find its machine by, but owned by no process: the attempt that
        kept it ended without knowing whether it made a machine, so a
        later build waits it out for ``MACHINE_START_HOLD_SECONDS`` from
        when it was kept, then starts its own. A start with another tag
        stays as it is.

        Args:
            name (str): the machine's name under ``machines:``.
            tag (str): the start's tag.
        """

        def change(
            machines: dict[str, JsonValue], starts: dict[str, JsonValue]
        ) -> bool:
            current = _start_from(starts.get(name))
            if current is None or current.tag != tag:
                return False
            starts[name] = _start_entry(
                MachineStart(tag, MachineOwner("", 0, 0.0), current.at)
            )
            return True

        await self._write(change)

    async def end_start(self, name: str, tag: str) -> None:
        """Drop the start of ``name`` tagged ``tag``, which made no
        machine; a start with another tag stays.

        Args:
            name (str): the machine's name under ``machines:``.
            tag (str): the start's tag.
        """

        def change(
            machines: dict[str, JsonValue], starts: dict[str, JsonValue]
        ) -> bool:
            current = _start_from(starts.get(name))
            if current is None or current.tag != tag:
                return False
            del starts[name]
            return True

        await self._write(change)

    async def owner(self) -> MachineOwner:
        """This process, as a start it keeps names its owner."""
        return await host_owner()

    async def owner_runs(self, owner: MachineOwner) -> bool | None:
        """Whether ``owner`` still runs; None when this host cannot tell.

        Args:
            owner (MachineOwner): the process a start names.
        """
        return await owner_runs(owner)

    @property
    def keeps_landings(self) -> bool:
        """Whether the record outlives the process, so a landing recorded
        in it is found again after a crash."""
        return self._store.meta_outlives_process

    async def begin_landing(self, landing: StagedLanding) -> None:
        """Record ``landing`` under the record's ``staged_landings``, with
        this process as its owner, until ``end_landing`` forgets it.

        Args:
            landing (StagedLanding): the landing under way.
        """
        entry: dict[str, JsonValue] = {
            "owner": _owner_entry(await self.owner()),
            "at": time.time(),
            "files": [_landed_entry(file) for file in landing.files],
        }

        def change(fields: dict[str, JsonValue]) -> bool:
            kept = fields.get("staged_landings")
            landings = dict(kept) if isinstance(kept, dict) else {}
            landings[landing.unit] = entry
            fields["staged_landings"] = landings
            return True

        await self._update(change)

    async def end_landing(self, unit: str) -> None:
        """Forget the landing ``unit``; nothing is written when the record
        does not keep it.

        Args:
            unit (str): the landing's id.
        """

        def change(fields: dict[str, JsonValue]) -> bool:
            kept = fields.get("staged_landings")
            if not isinstance(kept, dict) or unit not in kept:
                return False
            landings = dict(kept)
            del landings[unit]
            fields["staged_landings"] = landings
            return True

        await self._update(change)

    async def claim_landing(self, unit: str) -> bool:
        """Take the landing ``unit`` over from the lapsed process that
        recorded it, so one start alone finishes it: the record names this
        process as its owner, compare-and-set. False when its owner still
        runs, another start took it first, or it is gone.

        Args:
            unit (str): the landing's id.
        """
        record = await self._store.load_meta(self._workspace_id)
        kept = record.get("staged_landings") if record is not None else None
        value = kept.get(unit) if isinstance(kept, dict) else None
        if not isinstance(value, dict):
            return False
        lapsed = value.get("owner")
        owner = _owner_from(lapsed)
        if owner is None or await self.owner_runs(owner) is not False:
            return False
        mine = _owner_entry(await self.owner())
        claimed = False

        def change(fields: dict[str, JsonValue]) -> bool:
            nonlocal claimed
            claimed = False
            landings = fields.get("staged_landings")
            entry = landings.get(unit) if isinstance(landings, dict) else None
            if (
                not isinstance(landings, dict)
                or not isinstance(entry, dict)
                or entry.get("owner") != lapsed
            ):
                return False
            claimed = True
            taken = dict(landings)
            taken[unit] = {**entry, "owner": mine}
            fields["staged_landings"] = taken
            return True

        await self._update(change)
        return claimed

    async def lapsed_landings(self) -> list[StagedLanding]:
        """The landings the record keeps whose owner no longer runs: those
        a crash cut off. One whose owner this host cannot see (another
        host's process) is left to that host."""
        record = await self._store.load_meta(self._workspace_id)
        kept = record.get("staged_landings") if record is not None else None
        if not isinstance(kept, dict):
            return []
        lapsed: list[StagedLanding] = []
        for unit, value in kept.items():
            landing = _landing_from(unit, value)
            owner = (
                _owner_from(value.get("owner"))
                if isinstance(value, dict)
                else None
            )
            if landing is None or owner is None:
                continue
            if await self.owner_runs(owner) is False:
                lapsed.append(landing)
        return lapsed

    async def _write(self, change: MachineChange) -> None:
        """Apply ``change`` to the record's ``machines`` and
        ``machine_starts`` as they are now, compare-and-set, so machines
        started at once each land.

        Args:
            change (MachineChange): the change, asked again on a conflict.
        """

        def on_record(fields: dict[str, JsonValue]) -> bool:
            kept, began = fields.get("machines"), fields.get("machine_starts")
            machines = dict(kept) if isinstance(kept, dict) else {}
            starts = dict(began) if isinstance(began, dict) else {}
            if not change(machines, starts):
                return False
            fields["machines"] = machines
            fields["machine_starts"] = starts
            return True

        await self._update(on_record)

    async def _update(
        self, change: Callable[[dict[str, JsonValue]], bool]
    ) -> None:
        """Apply ``change`` to the record's fields as they are now,
        compare-and-set. Writes the record, as ``ensure`` would, when there
        is none yet; a change that needs no write writes none.

        Args:
            change (Callable[[dict[str, JsonValue]], bool]): changes a
                copy of the fields in place, answering whether they need
                writing; asked again on a conflict.
        """
        for _ in range(CAS_MAX_RETRIES):
            existing = await self._store.load_meta(self._workspace_id)
            fields: dict[str, JsonValue] = (
                dict(existing)
                if existing is not None
                else {
                    "workspace_id": self._workspace_id,
                    "default_session_id": self._default_session_id,
                    "created_at": time.time(),
                }
            )
            if not change(fields):
                return
            expected = generation_of(existing)
            fields["generation"] = expected + 1
            if await self._store.cas_set_meta(
                self._workspace_id, fields, expected
            ):
                return
        raise RuntimeError(
            f"workspace {self._workspace_id!r} meta kept "
            "conflicting with another writer"
        )

    async def adopt_default(self, session_id: str) -> None:
        """Snapshot restore: adopt the snapshot's default session identity
        and point the discovery record at it.

        Args:
            session_id (str): the snapshot's default session.
        """
        self._sessions.adopt_default(session_id)
        self._default_session_id = session_id
        await self._store.replace_meta(
            self._workspace_id,
            {
                "workspace_id": self._workspace_id,
                "default_session_id": session_id,
            },
        )
        self._written = True

    async def ensure(self) -> None:
        """Write the record once per process.

        An existing record wins (another process or an earlier run of
        this workspace already registered it); a fresh workspace
        registers itself so siblings pointed at the same store can find
        its sessions and default session.
        """
        if self._written:
            return
        existing = await self._store.load_meta(self._workspace_id)
        if existing is None:
            created = await self._store.cas_set_meta(
                self._workspace_id,
                {
                    "workspace_id": self._workspace_id,
                    "default_session_id": self._default_session_id,
                    "created_at": time.time(),
                    "generation": 1,
                },
                0,
            )
            if not created:
                # Lost the create race: a sibling registered first and
                # its record wins, like any other existing record.
                existing = await self._store.load_meta(self._workspace_id)
        if existing is not None:
            stored = existing.get("default_session_id")
            if not self._session_id_explicit and isinstance(stored, str):
                self._sessions.adopt_default(stored)
                self._default_session_id = stored
        self._written = True
