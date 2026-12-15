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

import json
import re
from collections.abc import Awaitable, Iterable, Mapping, Sequence
from importlib.resources import files
from typing import cast

import redis.asyncio as aioredis

from mirage.cache.file.utils import glob_escape
from mirage.execution.buffered import (
    BufferedExecutionStore,
    HistoryRow,
    RecordKind,
)
from mirage.execution.constants import HISTORY_MAX_RECORDS, HISTORY_SECONDS
from mirage.execution.job.constants import (
    CONSOLE_TTL_SECONDS,
    LEASE_SECONDS,
)
from mirage.shell.console.redis import RedisConsoleStore
from mirage.workspace.mount.namespace.redis import CAS_SCRIPT
from mirage.workspace.record.types import RecordFields

LEASE_SCRIPT = (files("mirage.execution") / "lease.lua").read_text(
    encoding="utf-8"
)
PID_SCRIPT = (files("mirage.execution") / "pid.lua").read_text(
    encoding="utf-8"
)
HISTORY_SCRIPT = (files("mirage.execution") / "history.lua").read_text(
    encoding="utf-8"
)
# A longer workspace id ending in `:execution:processes` puts its session
# table at `processes:sessions`, so no daemon is named `sessions`.
OWN_KEY = re.compile(
    rb"lists|lease|pid|(records|ended):(lines|processes)"
    rb"|console:[^:]+:(stream|seq|ended)|(processes|stops):(?!sessions$)[^:]+"
)


def _key_part(name: str) -> str:
    """Refuse a daemon id or console name ``OWN_KEY`` would not count as
    this store's: empty, holding ``:``, or ``sessions``.

    Args:
        name (str): the daemon id or console name.
    """
    if not name or ":" in name or name == "sessions":
        raise ValueError(
            "a redis execution store refuses an empty name, ':' or"
            f" 'sessions': {name!r}"
        )
    return name


class RedisExecutionStore(BufferedExecutionStore):
    """ExecutionStore on one Redis server, shared by every process on it.

    Key layout under one prefix:

    - ``{prefix}lists``: a hash of session id to job list JSON, written
      with the session table's compare-and-set script
    - ``{prefix}console:{name}:*``: one console stream per job
      (``RedisConsoleStore``), expiring a day after its last write or
      the last renewal of the lease while its job ran
    - ``{prefix}lease``: the id of the daemon holding the workspace's
      lease, a key that expires, taken and released by ``lease.lua``
    - ``{prefix}pid``: the highest pid published, raised by ``pid.lua``
    - ``{prefix}processes:{id}``: the processes a daemon runs, as JSON,
      kept a day after its last publish so the runs of one that lost
      the lease can still be found
    - ``{prefix}stops:{id}``: a list of the stops asked of a daemon
    - ``{prefix}records:lines`` and ``{prefix}records:processes``: a hash
      of id to record JSON, written by ``history.lua``, which keeps each
      kind's ended ones in ``{prefix}ended:lines`` and
      ``{prefix}ended:processes``, sorted sets by end, trimmed to the
      history; both expire a day after their last write

    One client serves the lists, the lease and every console, so a
    workspace holds one connection pool however many jobs it follows.
    Records are written in the background, in batches, the newest of
    each winning; ``close`` writes what is left.

    Args:
        url (str): Redis connection URL.
        key_prefix (str): namespace for the plane's keys.
        lease_seconds (float | None): see ``ExecutionStore``.
    """

    def __init__(
        self,
        url: str = "redis://localhost:6379/0",
        key_prefix: str = "mirage:jobs:",
        lease_seconds: float | None = LEASE_SECONDS,
    ) -> None:
        super().__init__(lease_seconds)
        self._url = url
        self._prefix = key_prefix
        self._client = aioredis.from_url(url)
        self._lists = f"{key_prefix}lists"
        self._lease = f"{key_prefix}lease"
        self._pid = f"{key_prefix}pid"
        self._cas = self._client.register_script(CAS_SCRIPT)
        self._lease_script = self._client.register_script(LEASE_SCRIPT)
        self._pid_script = self._client.register_script(PID_SCRIPT)
        self._history = self._client.register_script(HISTORY_SCRIPT)
        self._raised = 0

    async def load(self, session_id: str) -> RecordFields | None:
        raw = await cast(
            "Awaitable[bytes | None]",
            self._client.hget(self._lists, session_id),
        )
        return json.loads(raw) if raw is not None else None

    async def cas_set(
        self, session_id: str, fields: RecordFields, expected_generation: int
    ) -> bool:
        result = await self._cas(
            keys=[self._lists],
            args=[session_id, json.dumps(fields), expected_generation],
        )
        return bool(result)

    async def delete(self, session_id: str, expected_generation: int) -> bool:
        result = await self._cas(
            keys=[self._lists], args=[session_id, "", expected_generation]
        )
        return bool(result)

    async def _write_records(self, rows: Iterable[HistoryRow]) -> None:
        pipe = self._client.pipeline(transaction=False)
        for kind, field, body, ended in rows:
            family = "lines" if kind == "line" else "processes"
            await self._history(
                keys=[
                    f"{self._prefix}records:{family}",
                    f"{self._prefix}ended:{family}",
                ],
                args=[
                    field,
                    body,
                    "" if ended is None else repr(ended),
                    HISTORY_MAX_RECORDS,
                    HISTORY_SECONDS,
                    CONSOLE_TTL_SECONDS,
                ],
                client=pipe,
            )
        await pipe.execute()

    def _records_key(self, kind: RecordKind) -> str:
        family = "lines" if kind == "line" else "processes"
        return f"{self._prefix}records:{family}"

    async def _fields(
        self, kind: RecordKind, name: str
    ) -> RecordFields | None:
        raw = await cast(
            "Awaitable[bytes | None]",
            self._client.hget(self._records_key(kind), name),
        )
        return json.loads(raw) if raw is not None else None

    async def _records(self, kind: RecordKind) -> Iterable[RecordFields]:
        raw = await cast(
            "Awaitable[dict[bytes, bytes]]",
            self._client.hgetall(self._records_key(kind)),
        )
        return map(json.loads, raw.values())

    async def sessions(self) -> list[str]:
        names = await cast(
            "Awaitable[list[bytes]]", self._client.hkeys(self._lists)
        )
        return sorted(name.decode() for name in names)

    def console(self, name: str) -> RedisConsoleStore:
        return RedisConsoleStore(
            url=self._url,
            key_prefix=f"{self._prefix}console:{_key_part(name)}:",
            ttl_seconds=CONSOLE_TTL_SECONDS,
            client=self._client,
        )

    async def lease(
        self, daemon: str, consoles: Sequence[str] = ()
    ) -> str | None:
        """One pipeline however many jobs the daemon runs, so the lease is
        never late behind its consoles; the line and process records are
        kept another day with it, so a quiet run outlives no record."""
        expiry = (
            str(int(self.lease_seconds * 1000))
            if self.lease_seconds is not None
            else ""
        )
        args = [daemon, "take", expiry]
        pipe = self._client.pipeline(transaction=False)
        await self._lease_script(keys=[self._lease], args=args, client=pipe)
        for kind in ("lines", "processes"):
            for key in (
                f"{self._prefix}records:{kind}",
                f"{self._prefix}ended:{kind}",
            ):
                pipe.expire(key, CONSOLE_TTL_SECONDS)
        for name in consoles:
            for key in self.console(name).keys:
                pipe.expire(key, CONSOLE_TTL_SECONDS)
        held = (await pipe.execute())[0]
        return held.decode() if held is not None else None

    async def holder(self) -> str | None:
        held = await self._client.get(self._lease)
        return held.decode() if held is not None else None

    async def release(self, daemon: str) -> None:
        await self._lease_script(
            keys=[self._lease], args=[daemon, "release", ""]
        )

    async def publish(
        self,
        daemon: str,
        processes: Mapping[str, RecordFields],
        last_pid: int = 0,
    ) -> None:
        key = f"{self._prefix}processes:{_key_part(daemon)}"
        if last_pid > self._raised:
            await self._pid_script(keys=[self._pid], args=[last_pid])
            self._raised = last_pid
        if processes:
            await self._client.set(
                key, json.dumps(dict(processes)), ex=CONSOLE_TTL_SECONDS
            )
        else:
            await self._client.delete(key, f"{self._prefix}stops:{daemon}")

    async def processes(self) -> dict[str, dict[str, RecordFields]]:
        head = f"{self._prefix}processes:"
        keys = await self._own_keys("processes:")
        if not keys:
            return {}
        values = await self._client.mget(keys)
        return {
            key.decode()[len(head) :]: json.loads(value)
            for key, value in zip(keys, values)
            if value is not None
        }

    async def _own_keys(self, family: str) -> list[bytes]:
        """This store's keys under ``{prefix}{family}``.

        Another store's prefix can start with this one, as workspace
        ``a:execution:x``'s does with ``a``'s, so a key counts only in a
        shape this store writes.

        Args:
            family (str): the literal after the prefix to scan under.
        """
        match = f"{glob_escape(self._prefix + family)}*"
        start = len(self._prefix.encode())
        return [
            key
            async for key in self._client.scan_iter(match)
            if OWN_KEY.fullmatch(key[start:])
        ]

    async def highest_pid(self) -> int:
        return int(await self._client.get(self._pid) or 0)

    async def request_stop(self, daemon: str, pid: int, signal: int) -> None:
        key = f"{self._prefix}stops:{_key_part(daemon)}"
        pipe = self._client.pipeline(transaction=False)
        pipe.rpush(key, json.dumps([pid, signal]))
        pipe.expire(key, CONSOLE_TTL_SECONDS)
        await pipe.execute()

    async def take_stops(self, daemon: str) -> list[tuple[int, int]]:
        key = f"{self._prefix}stops:{daemon}"
        pipe = self._client.pipeline(transaction=True)
        pipe.lrange(key, 0, -1)
        pipe.delete(key)
        raw, _ = await pipe.execute()
        return [(int(pid), int(sig)) for pid, sig in map(json.loads, raw)]

    async def clear(self) -> None:
        await self._flush()
        keys = await self._own_keys("")
        if keys:
            await self._client.delete(*keys)
        self._raised = 0

    async def close(self) -> None:
        await self._flush()
        await self._client.aclose()
