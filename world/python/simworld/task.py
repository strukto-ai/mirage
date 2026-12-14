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
import json
import os
import uuid
from collections.abc import Awaitable, Iterable, Mapping
from pathlib import Path
from typing import Any

from simworld.process import sim_for
from simworld.run import Run

TASK_KEYS = ("name", "worlds", "epoch", "tenants", "extras")

World = str | os.PathLike[str] | Mapping[str, list[Any]]


class Task:
    """One unit of work: the services it uses, each with the world it
    starts from.

    :meth:`start` loads each world into a run of the task's own on its
    service's sim, starting the sim if this process runs none. The runs
    are named :attr:`name` on every sim, so tasks share the sims and
    never each other's worlds. :meth:`snapshot` takes the runs as one
    document, which :meth:`load` puts back. The calls that change or
    read the runs take turns: one called while another runs waits for
    it, so a stop made while the task starts drops what the start
    loaded.

    Args:
        worlds (Mapping[str, World]): each service's world: the path of
            a folder, whose files go with it, or each table's rows as a
            world file spells them.
        name (str | None): the name of the task's runs; a fresh one if
            None.
        epoch (str | None): the ISO time every service's clock starts
            from; each sim's own if None.
        tenants (Mapping[str, list[str]] | None): by service, the
            tenants its world is loaded into; the service's default for
            one left out.
        extras (Mapping[str, dict[str, Any]] | None): by service, the
            service's own settings.
    """

    def __init__(
        self,
        worlds: Mapping[str, World],
        name: str | None = None,
        epoch: str | None = None,
        tenants: Mapping[str, list[str]] | None = None,
        extras: Mapping[str, dict[str, Any]] | None = None,
    ) -> None:
        if not worlds:
            raise ValueError("a task needs a world for at least one service")
        for service, world in worlds.items():
            if not isinstance(world, (str, os.PathLike, Mapping)):
                raise TypeError(
                    f"task world {service} must be a folder or rows, not "
                    f"{type(world).__name__}"
                )
        for label, given in (("tenants", tenants), ("extras", extras)):
            stray = sorted(set(given or {}) - set(worlds))
            if stray:
                raise ValueError(
                    f"task {label} names {', '.join(stray)}, which it has "
                    "no world for"
                )
        self.worlds = dict(worlds)
        self.name = name if name is not None else uuid.uuid4().hex
        self.epoch = epoch
        self.tenants = dict(tenants or {})
        self.extras = dict(extras or {})
        self.runs: dict[str, Run] = {}
        self.loaded_tenants: dict[str, list[str]] = {}
        self.lock = asyncio.Lock()

    @classmethod
    def read(cls, path: str | os.PathLike[str]) -> "Task":
        """The task a JSON file states: ``worlds``, and optionally
        ``name``, ``epoch``, ``tenants`` and ``extras``, as the
        constructor takes them. A folder it names is found from the
        file's own folder.

        Args:
            path (str | os.PathLike[str]): the file.
        """
        raw = json.loads(Path(path).read_text(encoding="utf-8"))
        if not isinstance(raw, dict) or not isinstance(
            raw.get("worlds"), dict
        ):
            raise ValueError(f"task file {path} must be an object with worlds")
        unknown = sorted(set(raw) - set(TASK_KEYS))
        if unknown:
            raise ValueError(
                f"task file {path} takes {', '.join(TASK_KEYS)}, not "
                f"{', '.join(unknown)}"
            )
        for key, kind in (
            ("name", str),
            ("epoch", str),
            ("tenants", dict),
            ("extras", dict),
        ):
            if raw.get(key) is not None and not isinstance(raw[key], kind):
                raise ValueError(
                    f"task file {path} {key} must be "
                    f"{'a string' if kind is str else 'an object'}"
                )
        here = Path(path).resolve().parent
        worlds: dict[str, World] = {}
        for service, world in raw["worlds"].items():
            if isinstance(world, str):
                worlds[service] = str(here / world)
            elif isinstance(world, dict):
                worlds[service] = world
            else:
                raise ValueError(
                    f"task file {path} world {service} must be a folder or "
                    "rows"
                )
        return cls(
            worlds,
            raw.get("name"),
            raw.get("epoch"),
            raw.get("tenants"),
            raw.get("extras"),
        )

    def settings(self, service: str) -> dict[str, Any]:
        """What a reset of ``service``'s run takes beside its world: for
        a run loaded from a snapshot, the tenants the snapshot seeded.

        Args:
            service (str): the service.
        """
        return {
            "epoch": self.epoch,
            "tenants": self.loaded_tenants.get(
                service, self.tenants.get(service)
            ),
            "extras": self.extras.get(service),
        }

    def remember(self, service: str, snapshot: dict[str, Any]) -> None:
        """Keep the tenants ``snapshot`` seeded as the ones a reset of
        ``service``'s run seeds, the run having loaded it. A snapshot that
        seeded none, of a run never given a world, leaves the task's own,
        as a bare reset of that run would have seeded the service's.

        Args:
            service (str): the service.
            snapshot (dict[str, Any]): the run's snapshot.
        """
        seeded = sorted(
            name
            for name, tenant in snapshot["tenants"].items()
            if tenant["seeded"]
        )
        if seeded:
            self.loaded_tenants[service] = seeded
        else:
            self.loaded_tenants.pop(service, None)

    async def open_run(
        self, service: str, snapshot: Mapping[str, dict[str, Any]] | None
    ) -> Run:
        """The task's run on ``service``'s sim, loaded with its world, or
        made the service's run in ``snapshot``; a run that fails to load
        is dropped, a snapshot holding no run for the service included.

        Args:
            service (str): the service.
            snapshot (Mapping[str, dict[str, Any]] | None): each
                service's run, as :meth:`snapshot` answers them; None
                loads the service's world.
        """
        sim = await asyncio.to_thread(sim_for, service)
        run = Run(sim.url, {}, self.name)
        try:
            if snapshot is None:
                await run.reset(
                    world=self.worlds[service], **self.settings(service)
                )
            else:
                await run.load(snapshot[service])
        except BaseException:
            await asyncio.shield(run.close())
            raise
        return run

    async def open(
        self, snapshot: Mapping[str, dict[str, Any]] | None
    ) -> None:
        """Open the task's run on each service's sim, the services at
        once: each loaded with its world, or made the service's run in
        ``snapshot``. A service this process runs no sim for gets one,
        started now, which ends when this process does. A task that fails
        to open leaves no run behind: every service settles first, then
        each run that loaded is dropped.

        Args:
            snapshot (Mapping[str, dict[str, Any]] | None): each
                service's run, as :meth:`snapshot` answers them; None
                loads the worlds.
        """
        loading = [
            asyncio.ensure_future(self.open_run(service, snapshot))
            for service in self.worlds
        ]
        try:
            done = await asyncio.gather(*loading, return_exceptions=True)
        except BaseException:
            settled = await asyncio.shield(
                asyncio.gather(*loading, return_exceptions=True)
            )
            await drop([run for run in settled if isinstance(run, Run)])
            raise
        failed = [each for each in done if not isinstance(each, Run)]
        if failed:
            await drop(
                [run for run in done if isinstance(run, Run)], failed[0]
            )
        self.runs = {
            service: run
            for service, run in zip(self.worlds, done)
            if isinstance(run, Run)
        }

    async def start(self) -> None:
        """Load each service's world into the task's run on its sim, the
        services at once. A service this process runs no sim for gets
        one, started now, which ends when this process does. A task that
        fails to start leaves no run behind: every load settles first,
        then each run that loaded is dropped.
        """
        async with self.lock:
            if self.runs:
                raise RuntimeError(f"task {self.name} is started already")
            await self.open(None)

    async def snapshot(self) -> dict[str, dict[str, Any]]:
        """Each service's run as one document, by service, which
        :meth:`load` takes back, into this task or another with the same
        services. A run's snapshot holds its world, so a task loaded from
        it resets to that world. Every service's snapshot settles before
        a failure is raised."""
        async with self.lock:
            if not self.runs:
                raise RuntimeError(f"task {self.name} is not started")
            taken = await settle(run.snapshot() for run in self.runs.values())
            return dict(zip(self.runs, taken))

    async def load(self, snapshot: Mapping[str, dict[str, Any]]) -> None:
        """Make each service's run the one ``snapshot`` holds for it. A
        task not started yet starts from the snapshot as :meth:`start`
        does from the worlds, starting any sim this process runs none
        for. A started task's runs are each replaced, every service
        settling before a failure is raised; a run whose sim refuses its
        snapshot keeps what it held. A snapshot of other services than
        the task's is refused before anything changes. The snapshot is
        copied when the call is made, so a change to it while the load
        waits its turn changes nothing. A run that loads is reset from
        then on with the tenants its snapshot seeded, or the task's own if
        it seeded none, until :meth:`stop`.

        Args:
            snapshot (Mapping[str, dict[str, Any]]): what :meth:`snapshot`
                answered, of this task or another with the same services.
        """
        taken = {
            service: copy.deepcopy(one) for service, one in snapshot.items()
        }
        if set(taken) != set(self.worlds):
            raise ValueError(
                f"task {self.name} has worlds for "
                f"{', '.join(sorted(self.worlds))}; the snapshot is of "
                f"{', '.join(sorted(taken)) or 'no service'}"
            )
        for service, one in taken.items():
            if not isinstance(one, dict):
                raise TypeError(
                    f"task snapshot {service} must be a dict, not "
                    f"{type(one).__name__}"
                )

        async def load_one(service: str, run: Run) -> None:
            await run.load(taken[service])
            self.remember(service, taken[service])

        async with self.lock:
            if not self.runs:
                await self.open(taken)
                for service, one in taken.items():
                    self.remember(service, one)
                return
            await settle(
                load_one(service, run) for service, run in self.runs.items()
            )

    def run(self, service: str) -> Run:
        """The task's run on ``service``'s sim: its ``url`` is where the
        service's client points, and its calls set up and check the
        world there.

        Args:
            service (str): the service.
        """
        if service not in self.worlds:
            raise KeyError(f"task {self.name} has no world for {service}")
        if service not in self.runs:
            raise RuntimeError(f"task {self.name} is not started")
        return self.runs[service]

    async def reset(self) -> None:
        """Put each service's run back to the task's world, or to the
        world and tenants of the snapshot it loaded. Each sim kept the
        world it was given, so nothing is read again. Every service's
        reset settles before a failure is raised."""
        async with self.lock:
            if not self.runs:
                raise RuntimeError(f"task {self.name} is not started")
            await settle(
                run.reset(**self.settings(service))
                for service, run in self.runs.items()
            )

    async def stop(self) -> None:
        """Drop the task's runs. The sims go on serving other tasks."""
        async with self.lock:
            runs, self.runs = self.runs, {}
            self.loaded_tenants = {}
            await drop(list(runs.values()))


async def settle[T](calls: Iterable[Awaitable[T]]) -> list[T]:
    """What each of ``calls`` answers, in order, all run at once; every
    call settles before the first failure is raised.

    Args:
        calls (Iterable[Awaitable[T]]): the calls.
    """
    done = await asyncio.gather(*calls, return_exceptions=True)
    for each in done:
        if isinstance(each, BaseException):
            raise each
    return [each for each in done if not isinstance(each, BaseException)]


async def drop(runs: list[Run], cause: BaseException | None = None) -> None:
    """Drop every run in ``runs``, each tried whatever another raised, then
    raise ``cause``, a task's failure to start, with any drop's failure
    beside it; with no cause, raise a drop's failure.

    Args:
        runs (list[Run]): the runs.
        cause (BaseException | None): what the runs are dropped for.
    """
    done = await asyncio.gather(
        *(run.close() for run in runs), return_exceptions=True
    )
    failed = [each for each in done if isinstance(each, BaseException)]
    if cause is not None and failed:
        raise BaseExceptionGroup(
            "a task did not start, and a run it loaded was not dropped",
            [cause, *failed],
        )
    if cause is not None:
        raise cause
    if failed:
        raise failed[0]
