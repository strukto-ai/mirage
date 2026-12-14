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
import os
import uuid
from collections.abc import Mapping
from pathlib import Path
from typing import Any

RESET_KEYS = ("world", "fixture", "tenants", "epoch", "extras")
TASK_KEYS = ("name", "worlds")


def reset_of(
    service: str, entry: str | os.PathLike[str] | Mapping[str, Any]
) -> dict[str, Any]:
    """One service's entry as a run's reset takes it: a string or a path
    is a world's folder, a mapping what the reset takes, with a world's
    rows under ``world``.

    Args:
        service (str): the service the entry is for.
        entry (str | os.PathLike[str] | Mapping[str, Any]): the entry.
    """
    if not isinstance(entry, Mapping):
        return {"world": entry}
    unknown = sorted(set(entry) - set(RESET_KEYS))
    if unknown:
        raise ValueError(
            f"task world {service} takes world, fixture, tenants, epoch "
            f"and extras, not {', '.join(unknown)}"
        )
    return dict(entry)


class Task:
    """One unit of work's worlds.

    For each service it needs, where that service's world is: the path
    of a folder, or a mapping of what a run's reset takes, ``world`` (a
    folder, or the rows themselves) and ``tenants``, ``epoch``,
    ``extras``. :meth:`Sim.attach` gives the task a run on a sim, named
    :attr:`name` on every sim, and loads it with the task's world for
    that sim's service.

    Args:
        worlds (Mapping[str, str | os.PathLike[str] | Mapping[str, Any]]):
            each service's world.
        name (str | None): the name of the task's runs; a fresh one if
            None.
    """

    def __init__(
        self,
        worlds: Mapping[str, str | os.PathLike[str] | Mapping[str, Any]],
        name: str | None = None,
    ) -> None:
        self.name = name if name is not None else uuid.uuid4().hex
        self.worlds = {
            service: reset_of(service, entry)
            for service, entry in worlds.items()
        }

    @classmethod
    def read(cls, path: str | os.PathLike[str]) -> "Task":
        """The task a JSON file states, ``{"name": ..., "worlds": {...}}``,
        ``name`` optional. A folder it names is found from the file's own
        folder.

        Args:
            path (str | os.PathLike[str]): the file.
        """
        raw = json.loads(Path(path).read_text())
        if not isinstance(raw, dict) or not isinstance(
            raw.get("worlds"), dict
        ):
            raise ValueError(f"task file {path} must be an object with worlds")
        unknown = sorted(set(raw) - set(TASK_KEYS))
        if unknown:
            raise ValueError(
                f"task file {path} has name and worlds, not {', '.join(unknown)}"
            )
        name = raw.get("name")
        if name is not None and not isinstance(name, str):
            raise ValueError(f"task file {path} name must be a string")
        here = Path(path).resolve().parent
        worlds: dict[str, str | Mapping[str, Any]] = {}
        for service, entry in raw["worlds"].items():
            if isinstance(entry, str):
                worlds[service] = str(here / entry)
            elif isinstance(entry, dict):
                reset = reset_of(service, entry)
                if isinstance(reset.get("world"), str):
                    reset["world"] = str(here / reset["world"])
                worlds[service] = reset
            else:
                raise ValueError(
                    f"task file {path} world {service} must be a folder "
                    "or an object"
                )
        return cls(worlds, name)
