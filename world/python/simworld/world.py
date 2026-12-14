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

import base64
import json
import os
from collections.abc import Mapping
from pathlib import Path
from typing import Any

TABLE_SUFFIX = ".jsonl"


def table_rows(path: Path) -> list[Any]:
    """A table's rows, one JSON value a line.

    Args:
        path (Path): the table's file.
    """
    rows: list[Any] = []
    for at, line in enumerate(path.read_text(encoding="utf-8").split("\n"), 1):
        if not line.strip():
            continue
        try:
            rows.append(json.loads(line))
        except json.JSONDecodeError as err:
            raise ValueError(
                f"world file {path} line {at} is not JSON: {err}"
            ) from err
    return rows


def read_world(folder: str | os.PathLike[str]) -> dict[str, Any]:
    """The world in ``folder`` as a reset carries it: its top-level
    ``.jsonl`` files are its tables, and every other file in it goes
    beside them, in base64, by its path inside the folder. A folder a
    link names is read as if it sat there; a link back into a folder
    being read is refused.

    Args:
        folder (str | os.PathLike[str]): the world's folder.
    """
    tables: dict[str, list[Any]] = {}
    files: dict[str, str] = {}

    def walk(at: Path, prefix: str, above: tuple[str, ...]) -> None:
        real = os.path.realpath(at)
        if real in above:
            raise ValueError(f"world folder {at} links back into {real}")
        for name in sorted(os.listdir(at)):
            path = at / name
            inside = f"{prefix}/{name}" if prefix else name
            if path.is_dir():
                walk(path, inside, (*above, real))
            elif not prefix and name.endswith(TABLE_SUFFIX):
                tables[name[: -len(TABLE_SUFFIX)]] = table_rows(path)
            else:
                files[inside] = base64.b64encode(path.read_bytes()).decode()

    walk(Path(folder), "", ())
    return {"tables": tables, "files": files}


def document_of(
    world: str | os.PathLike[str] | Mapping[str, list[Any]],
) -> dict[str, Any]:
    """The world a reset carries for ``world``: the folder it names read
    whole, or rows given as they are, with no files beside them.

    Args:
        world (str | os.PathLike[str] | Mapping[str, list[Any]]): the
            world's folder, or each table's rows as a world file spells
            them.
    """
    if isinstance(world, Mapping):
        return {"tables": dict(world), "files": {}}
    return read_world(world)
