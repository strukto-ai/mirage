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
import base64
import copy
import json
import os
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Final, Protocol, TypedDict, cast, runtime_checkable

TABLE_SUFFIX = ".jsonl"


@dataclass(frozen=True)
class Data:
    """Initial state for one account. File paths are relative to the data root."""

    tables: Mapping[str, list[Any]] = field(default_factory=dict)
    files: Mapping[str, bytes] = field(default_factory=dict)

    def document(self) -> dict[str, Any]:
        """Encode file bytes once at the boundary with the simulator."""
        return {
            "tables": dict(self.tables),
            "files": {
                name: base64.b64encode(content).decode("ascii")
                for name, content in self.files.items()
            },
        }


class Connector(Protocol):
    """Read a dataset directory. Optionally implement keys(root) for indexing."""

    async def read(self, root: str) -> Mapping[str, bytes]:
        """Return file bytes keyed by paths relative to the selected root.

        Args:
            root (str): the dataset or subset location.
        """
        ...


@runtime_checkable
class _IndexedConnector(Connector, Protocol):
    async def keys(self, root: str) -> Sequence[str]:
        """Return child names in benchmark order."""
        ...


def _local_folder(root: str) -> Path:
    if "://" in root:
        raise ValueError("remote datasets need an explicit connector")
    return Path(root)


def _directories(folder: Path) -> list[str]:
    with os.scandir(folder) as entries:
        return sorted(entry.name for entry in entries if entry.is_dir())


class LocalFiles:
    """Filesystem connector for datasets stored in a local directory."""

    async def keys(self, root: str) -> list[str]:
        """List immediate subdirectories in lexicographic order."""
        return await asyncio.to_thread(_directories, _local_folder(root))

    async def read(self, root: str) -> Mapping[str, bytes]:
        """Read a directory without blocking the event loop.

        Args:
            root (str): local folder.
        """
        return await asyncio.to_thread(_files_in, _local_folder(root))


def _files_in(folder: Path) -> dict[str, bytes]:
    files: dict[str, bytes] = {}

    def walk(at: Path, prefix: str, above: tuple[str, ...]) -> None:
        real = os.path.realpath(at)
        if real in above:
            raise ValueError(f"world folder {at} links back into {real}")
        for name in sorted(os.listdir(at)):
            path = at / name
            inside = f"{prefix}/{name}" if prefix else name
            if path.is_dir():
                walk(path, inside, (*above, real))
            else:
                files[inside] = path.read_bytes()

    walk(folder, "", ())
    return files


def _table_rows(path: str, content: bytes) -> list[Any]:
    rows: list[Any] = []
    for at, line in enumerate(content.decode("utf-8").split("\n"), 1):
        if not line.strip():
            continue
        try:
            rows.append(json.loads(line))
        except json.JSONDecodeError as err:
            raise ValueError(
                f"world file {path} line {at} is not JSON: {err}"
            ) from err
    return rows


def _data_from_files(files: Mapping[str, bytes]) -> Data:
    tables: dict[str, list[Any]] = {}
    attachments: dict[str, bytes] = {}
    for name, content in files.items():
        if "/" not in name and name.endswith(TABLE_SUFFIX):
            tables[name[: -len(TABLE_SUFFIX)]] = _table_rows(name, content)
        else:
            attachments[name] = content
    return Data(tables=tables, files=attachments)


def relative_path(path: str) -> str:
    if "\\" in path or any(
        part in ("", ".", "..") for part in path.split("/")
    ):
        raise ValueError("expected a relative dataset path")
    return path


class _Index:
    def __init__(self) -> None:
        self.names: dict[str, tuple[str, ...]] = {}
        self.lock = asyncio.Lock()

    async def resolve(
        self, connector: Connector, root: str, index: int
    ) -> str:
        if not isinstance(connector, _IndexedConnector):
            raise TypeError(
                "integer indexing requires a connector with keys(root)"
            )
        async with self.lock:
            if root not in self.names:
                self.names[root] = tuple(await connector.keys(root))
            names = self.names[root]
        try:
            return relative_path(names[index])
        except IndexError as error:
            raise IndexError(
                f"dataset index {index} out of range for {len(names)} entries"
            ) from error


class Dataset:
    """A lazy dataset. Index by position or relative name to select a subset.

    Args:
        root (str | os.PathLike[str]): dataset directory.
        connector (Connector): reads bytes, using the local filesystem by default.
    """

    __iter__ = None

    def __init__(
        self,
        root: str | os.PathLike[str],
        *,
        connector: Connector | None = None,
    ) -> None:
        self.root: Final = root
        self.connector: Final[Connector] = (
            LocalFiles() if connector is None else connector
        )
        self._path: tuple[str | int, ...] = ()
        self._index = _Index()

    def __getitem__(self, key: str | int) -> "Dataset":
        """Choose an entry without reading the source.

        Args:
            key (str | int): relative name or zero-based position. Negative
                positions count from the end.
        """
        if isinstance(key, str):
            relative_path(key)
        elif isinstance(key, bool) or not isinstance(key, int):
            raise TypeError("dataset keys must be strings or integers")
        child = copy.copy(self)
        child._path = (*self._path, key)
        return child

    async def load(self) -> Data:
        """Decode top-level JSONL tables and keep other files as bytes."""
        root = os.fspath(self.root)
        for key in self._path:
            name = (
                key
                if isinstance(key, str)
                else await self._index.resolve(self.connector, root, key)
            )
            separator = "" if not root or root.endswith("/") else "/"
            root = f"{root}{separator}{name}"
        files = await self.connector.read(root)
        return await asyncio.to_thread(_data_from_files, files)


Seed = str | os.PathLike[str] | Mapping[str, list[Any]] | Data | Dataset


class Accounts(TypedDict):
    accounts: Mapping[str, Seed]


ServiceData = Seed | Accounts


async def _document(seed: Seed) -> dict[str, Any]:
    if isinstance(seed, (str, os.PathLike)):
        seed = Dataset(seed)
    if isinstance(seed, Dataset):
        seed = await seed.load()
    if isinstance(seed, Mapping):
        seed = Data(tables=seed)
    if not isinstance(seed, Data):
        raise TypeError("expected Data, a folder, tables or a Dataset")
    return await asyncio.to_thread(seed.document)


async def document_of(world: ServiceData) -> dict[str, Any]:
    """Resolve each source when its world starts. Resets reuse this document.

    Args:
        world (ServiceData): one seed or named accounts with independent seeds.
    """
    if isinstance(world, Mapping):
        accounts = world.get("accounts")
        if isinstance(accounts, Mapping):
            if len(world) != 1 or not accounts:
                raise ValueError(
                    "accounts must be a nonempty map without sibling tables"
                )
            return {
                "accounts": {
                    name: await _document(data)
                    for name, data in accounts.items()
                }
            }
    return await _document(cast(Seed, world))
