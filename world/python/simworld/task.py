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
from types import TracebackType
from typing import Any, Self

from simworld.process import sim_for
from simworld.run import Run, seeded_tenants
from simworld.service import Service
from simworld.services import ServiceInput, service_data
from simworld.world import Data, Dataset, Seed, ServiceData

WORLD_KEYS = ("name", "services", "epoch", "accounts", "extras")


def _seed(data: Any, here: Path) -> Seed:
    """Resolve one service or account's folder relative to a world file."""
    if isinstance(data, str):
        return str(here / data)
    if isinstance(data, dict):
        return data
    raise ValueError("service data must be a folder or rows")


class World:
    """A set of simulated services with isolated state for one evaluation.

    Args:
        services (Mapping[str, ServiceInput] | None): each service's folder,
            table rows, or accounts mapped to separate folders or rows.
        name (str | None): shared run name, fresh when omitted.
        epoch (str | None): starting time as an ISO timestamp.
        accounts (Mapping[str, list[str]] | None): account names to seed
            with identical data, by service.
        extras (Mapping[str, dict[str, Any]] | None): per-service settings.
        **named (ServiceInput): services by name, such as ``slack=Slack()``.
    """

    def __init__(
        self,
        services: Mapping[str, ServiceInput] | None = None,
        name: str | None = None,
        *,
        epoch: str | None = None,
        accounts: Mapping[str, list[str]] | None = None,
        extras: Mapping[str, dict[str, Any]] | None = None,
        **named: ServiceInput,
    ) -> None:
        inputs = dict(services or {})
        for key, value in named.items():
            name_key = key.replace("_", "-")
            if name_key in inputs:
                raise ValueError(f"duplicate service: {name_key}")
            inputs[name_key] = value
        if not inputs:
            raise ValueError("a world needs at least one service")
        seeds = {
            service: service_data(service, value)
            for service, value in inputs.items()
        }
        for service, data in seeds.items():
            if not isinstance(
                data, (str, os.PathLike, Mapping, Data, Dataset)
            ):
                raise TypeError(f"service {service} must be a folder or rows")
            if isinstance(data, Mapping) and isinstance(
                data.get("accounts"), Mapping
            ):
                if accounts and service in accounts:
                    raise ValueError(f"accounts for {service} specified twice")
        for label, given in (("accounts", accounts), ("extras", extras)):
            stray = sorted(set(given or {}) - set(seeds))
            if stray:
                raise ValueError(
                    f"world {label} names unknown services: {', '.join(stray)}"
                )
        self.services = seeds
        self.name = name if name is not None else uuid.uuid4().hex
        self.epoch = epoch
        self.accounts = dict(accounts or {})
        self.extras = dict(extras or {})
        self.runs: dict[str, Run] = {}
        self.loaded_accounts: dict[str, list[str]] = {}
        self.lock = asyncio.Lock()

    async def __aenter__(self) -> Self:
        await self.start()
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        await self.stop()

    @classmethod
    def read(cls, path: str | os.PathLike[str]) -> Self:
        """Read a JSON world and resolve service and account folders.

        Args:
            path (str | os.PathLike[str]): world file.
        """
        raw = json.loads(Path(path).read_text(encoding="utf-8"))
        if not isinstance(raw, dict) or not isinstance(
            raw.get("services"), dict
        ):
            raise ValueError(
                f"world file {path} must be an object with services"
            )
        unknown = sorted(set(raw) - set(WORLD_KEYS))
        if unknown:
            raise ValueError(
                f"world file {path} takes {', '.join(WORLD_KEYS)}, "
                f"not {', '.join(unknown)}"
            )
        for key, kind in (
            ("name", str),
            ("epoch", str),
            ("accounts", dict),
            ("extras", dict),
        ):
            if key in raw and not isinstance(raw[key], kind):
                raise ValueError(
                    f"world file {path} {key} must be "
                    f"{'a string' if kind is str else 'an object'}"
                )
        here = Path(path).resolve().parent
        services: dict[str, ServiceData] = {}
        for service, data in raw["services"].items():
            if isinstance(data, dict) and isinstance(
                data.get("accounts"), dict
            ):
                if len(data) != 1:
                    raise ValueError(
                        f"service {service} mixes accounts and tables"
                    )
                services[service] = {
                    "accounts": {
                        name: _seed(value, here)
                        for name, value in data["accounts"].items()
                    }
                }
            else:
                services[service] = _seed(data, here)
        return cls(
            services,
            name=raw.get("name"),
            epoch=raw.get("epoch"),
            accounts=raw.get("accounts"),
            extras=raw.get("extras"),
        )

    def settings(self, service: str) -> dict[str, Any]:
        """What a reset of ``service``'s run takes beside its world: for
        a run loaded from a snapshot, the accounts the snapshot seeded.

        Args:
            service (str): the service.
        """
        return {
            "epoch": self.epoch,
            "tenants": self.loaded_accounts.get(
                service, self.accounts.get(service)
            ),
            "extras": self.extras.get(service),
        }

    def remember(self, service: str, snapshot: dict[str, Any]) -> None:
        """Keep the accounts ``snapshot`` seeded as the ones a reset of
        ``service``'s run seeds, the run having loaded it. A snapshot that
        seeded none, of a run never given a world, leaves the world's own,
        as a bare reset of that run would have seeded the service's.

        Args:
            service (str): the service.
            snapshot (dict[str, Any]): the run's snapshot.
        """
        seeded = seeded_tenants(snapshot)
        if seeded:
            self.loaded_accounts[service] = seeded
        else:
            self.loaded_accounts.pop(service, None)

    async def open_run(
        self, service: str, snapshot: Mapping[str, dict[str, Any]] | None
    ) -> Run:
        """The world's run on ``service``'s sim, loaded with its world, or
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
                    world=self.services[service], **self.settings(service)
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
        """Open the world's run on each service's sim, the services at
        once: each loaded with its world, or made the service's run in
        ``snapshot``. A service this process runs no sim for gets one,
        started now, which ends when this process does. A world that fails
        to open leaves no run behind: every service settles first, then
        each run that loaded is dropped.

        Args:
            snapshot (Mapping[str, dict[str, Any]] | None): each
                service's run, as :meth:`snapshot` answers them; None
                loads the worlds.
        """
        loading = [
            asyncio.ensure_future(self.open_run(service, snapshot))
            for service in self.services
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
            for service, run in zip(self.services, done)
            if isinstance(run, Run)
        }

    async def start(self) -> None:
        """Start all services concurrently and seed their accounts.

        If a service fails to start, wait for the others and drop every
        run that started successfully.
        """
        async with self.lock:
            if self.runs:
                raise RuntimeError(f"world {self.name} is started already")
            await self.open(None)

    async def snapshot(self) -> dict[str, dict[str, Any]]:
        """Capture all services, including their original account data.

        Use :meth:`load` to resume here or in another world with the
        same services."""
        async with self.lock:
            if not self.runs:
                raise RuntimeError(f"world {self.name} is not started")
            taken = await settle(run.snapshot() for run in self.runs.values())
            return dict(zip(self.runs, taken))

    async def load(self, snapshot: Mapping[str, dict[str, Any]]) -> None:
        """Make each service's run the one ``snapshot`` holds for it. A
        world not started yet starts from the snapshot as :meth:`start`
        does from fixtures, starting any sim this process runs none
        for. A started world's runs are each replaced, every service
        settling before a failure is raised; a run whose sim refuses its
        snapshot keeps what it held. A snapshot of other services than
        the world's is refused before anything changes. The snapshot is
        copied when the call is made, so a change to it while the load
        waits its turn changes nothing. A run that loads is reset from
        then on with the accounts its snapshot seeded, or the world's own if
        it seeded none, until :meth:`stop`.

        Args:
            snapshot (Mapping[str, dict[str, Any]]): what :meth:`snapshot`
                answered, of this world or another with the same services.
        """
        taken = {
            service: copy.deepcopy(one) for service, one in snapshot.items()
        }
        if set(taken) != set(self.services):
            raise ValueError(
                f"world {self.name} has services "
                f"{', '.join(sorted(self.services))}; the snapshot is of "
                f"{', '.join(sorted(taken)) or 'no service'}"
            )
        for service, one in taken.items():
            if not isinstance(one, dict):
                raise TypeError(
                    f"world snapshot {service} must be a dict, not "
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

    def service(self, service: str, *, account: str | None = None) -> Service:
        """Access one service account of the running world.

        Args:
            service (str): the service name.
            account (str | None): optional when the service has a single account.
        """
        if service not in self.services:
            raise KeyError(f"world {self.name} has no service {service}")
        if service not in self.runs:
            raise RuntimeError(f"world {self.name} is not started")
        return Service(self.runs[service], account)

    async def reset(self) -> None:
        """Reset each service to its initial data, or to the
        world and accounts of the snapshot it loaded. Each sim kept the
        world it was given, so nothing is read again. Every service's
        reset settles before a failure is raised."""
        async with self.lock:
            if not self.runs:
                raise RuntimeError(f"world {self.name} is not started")
            await settle(
                run.reset(**self.settings(service))
                for service, run in self.runs.items()
            )

    async def stop(self) -> None:
        """Drop the world's runs. The sims go on serving other worlds."""
        async with self.lock:
            runs, self.runs = self.runs, {}
            self.loaded_accounts = {}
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
    raise ``cause``, a world's failure to start, with any drop's failure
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
            "a world did not start, and a run it loaded was not dropped",
            [cause, *failed],
        )
    if cause is not None:
        raise cause
    if failed:
        raise failed[0]
