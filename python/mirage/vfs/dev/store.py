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

from collections.abc import Iterator
from enum import Enum
from typing import TypeVar, overload

from mirage.context import get_current_session, named_open
from mirage.core.dev.constants import DEV_RDEV
from mirage.core.dev.device import refuse_tty
from mirage.core.dev.mixin import PipeFiles
from mirage.core.dev.pipe import DescriptorPipe, DevicePipe
from mirage.errors.fs import eacces, einval, enoent, fs_error
from mirage.errors.types import FsCondition
from mirage.utils.dates import Made
from mirage.utils.ranges import slice_window
from mirage.vfs.dev.types import DevFileState, PipeRow
from mirage.vfs.ram.store import RAMStore

_DEV_NAMES = frozenset(DEV_RDEV)
_T = TypeVar("_T")


class _PopMissing(Enum):
    TOKEN = 0


class DevFiles(PipeFiles):
    """Real backing store plus a synthetic overlay of the devices
    ``DEV_RDEV`` names.

    The synthetic device names read as empty, zeros or random bytes and
    swallow writes until they are deleted, but for ``tty``, which refuses
    both with ENXIO (GNU: ``rm /dev/null`` succeeds and the path is gone).
    A deleted name is tombstoned; the next write stores real bytes, which
    is GNU's rm-then-redirect recreation as a regular file.

    A descriptor row holds a pipe and no bytes: reading or writing it as
    bytes is EINVAL, so an op that forgets its pipe branch fails instead
    of using bytes no reader sees, and removing it is EPERM (GNU: ``rm
    /dev/fd/63``), since only the scope that opened it releases it.
    Membership and listing still see it, and the bulk ``items``/``values``
    views count it as empty, a FIFO storing nothing. A stream the running
    command writes is one too, under each of its names (``/dev/stderr``,
    ``/dev/fd/2``), which no listing shows.
    """

    def __init__(
        self, owner: str | None = None, state: DevFileState | None = None
    ) -> None:
        super().__init__()
        self._bound_owner = owner
        self.state = state if state is not None else DevFileState()

    def for_session(self, owner: str) -> "DevFiles":
        return DevFiles(owner, self.state)

    def _owner(self) -> str | None:
        if self._bound_owner is not None:
            return self._bound_owner
        session = get_current_session()
        return session.session_id if session is not None else None

    def _visible_inputs(self) -> dict[str, DevicePipe]:
        owner = self._owner()
        return {
            key: row.pipe
            for key, row in self.state.inputs.items()
            if row.owner == owner
        }

    def pipe_of(self, key: str) -> DevicePipe | None:
        row = self.state.inputs.get(key)
        if row is not None and row.owner == self._owner():
            return row.pipe
        if key.lstrip("/") in _DEV_NAMES:
            return None
        write = named_open(f"/dev{key}")
        return DescriptorPipe(write) if callable(write) else None

    def holds_pipe(self, key: str) -> bool:
        under = key.rstrip("/") + "/"
        return self.pipe_of(key) is not None or any(
            k.startswith(under) for k in self._visible_inputs()
        )

    def _listed_bytes(self, key: str) -> bytes:
        if key.startswith("/fd/") or self.device_of(key) is not None:
            return b""
        return self[key]

    def allocate_input(self, pipe: DevicePipe) -> tuple[str, int]:
        owner = self._owner()
        if owner is None:
            raise eacces("/dev/fd")
        fd = 63
        while f"/fd/{fd}" in self.state.inputs:
            fd -= 1
        key = f"/fd/{fd}"
        allocation = self.state.next_allocation
        self.state.next_allocation += 1
        self.state.inputs[key] = PipeRow(owner, allocation, pipe)
        return f"/dev{key}", allocation

    def release_input(self, path: str, allocation: int) -> bool:
        row = self.state.inputs.get(path[4:])
        if row is None or row.allocation != allocation:
            return False
        del self.state.inputs[path[4:]]
        return True

    def _synthetic_active(self, name: str) -> bool:
        return (
            name in _DEV_NAMES
            and name not in self.state.tombstones
            and ("/" + name) not in self.state.files
        )

    def _synthetic_names(self) -> list[str]:
        return [
            "/" + name
            for name in sorted(DEV_RDEV)
            if self._synthetic_active(name)
        ]

    def device_of(self, key: str) -> str | None:
        # The state-based authority on "is this an active char device":
        # a tombstoned-then-recreated path is a real file, not a device.
        name = key.strip("/")
        return name if self._synthetic_active(name) else None

    def __contains__(self, key: _T) -> bool:
        if not isinstance(key, str):
            return False
        if self.pipe_of(key) is not None:
            return True
        if key.startswith("/fd/"):
            return False
        if key in self.state.files:
            return True
        return self._synthetic_active(key.strip("/"))

    def __getitem__(self, key: str) -> bytes:
        if key.startswith("/fd/"):
            if self.pipe_of(key) is None:
                raise KeyError(key)
            raise einval(f"/dev{key}")
        if key in self.state.files:
            return self.state.files[key]
        name = key.strip("/")
        if self._synthetic_active(name):
            refuse_tty(name, f"/dev/{name}")
            return b""
        raise KeyError(key)

    def __setitem__(self, key: str, value: bytes) -> None:
        if key == "/fd" or key.startswith("/fd/"):
            if self.pipe_of(key) is None:
                raise enoent(f"/dev{key}")
            raise einval(f"/dev{key}")
        name = key.strip("/")
        if self._synthetic_active(name):
            refuse_tty(name, f"/dev/{name}")
            return
        self.state.files[key] = value
        self.state.tombstones.discard(name)

    def set_many(self, files: list[tuple[str, bytes]]) -> None:
        """Store several keys, each as a lone store would: ``/dev`` writes
        no batch, so nothing here needs them as one change.

        Args:
            files (list[tuple[str, bytes]]): each key with its bytes.
        """
        for key, value in files:
            self[key] = value

    def __delitem__(self, key: str) -> None:
        if key.startswith("/fd/"):
            if self.pipe_of(key) is None:
                raise enoent(f"/dev{key}")
            raise fs_error(f"/dev{key}", FsCondition.EPERM)
        name = key.strip("/")
        if key in self.state.files:
            del self.state.files[key]
            if name in _DEV_NAMES:
                self.state.tombstones.add(name)
            return
        if self._synthetic_active(name):
            self.state.tombstones.add(name)
            return
        raise KeyError(key)

    def size(self, key: str) -> int:
        if key in self.state.files:
            return self.state.files.size(key)
        return len(self.get(key, b""))

    def read_window(self, key: str, offset: int, size: int | None) -> bytes:
        if not key.startswith("/fd/") and key in self.state.files:
            return self.state.files.read_window(key, offset, size)
        return slice_window(self[key], offset, size)

    def splice(self, key: str, offset: int, data: bytes) -> None:
        """Write ``data`` at ``offset`` of ``key`` in place, as pwrite(2)
        leaves a file, the RAM table's way (``RAMFiles.splice``): a run of
        appends grows one buffer rather than copying the file each time,
        and a reader keeps the bytes it read. An active device swallows
        the write and a descriptor refuses it, as a whole write does.

        Args:
            key (str): the store key.
            offset (int): where the bytes land.
            data (bytes): the bytes to write.
        """
        if key == "/fd" or key.startswith("/fd/"):
            self[key] = data
            return
        name = key.strip("/")
        if self._synthetic_active(name):
            refuse_tty(name, f"/dev/{name}")
            return
        self.state.files.splice(key, offset, data)
        self.state.tombstones.discard(name)

    @overload
    def pop(self, key: str, /) -> bytes: ...

    @overload
    def pop(self, key: str, default: bytes, /) -> bytes: ...

    @overload
    def pop(self, key: str, default: _T, /) -> bytes | _T: ...

    def pop(
        self, key: str, default: _T | _PopMissing = _PopMissing.TOKEN, /
    ) -> bytes | _T:
        if key not in self:
            if default is _PopMissing.TOKEN:
                raise KeyError(key)
            return default
        if key.startswith("/fd/"):
            raise fs_error(f"/dev{key}", FsCondition.EPERM)
        value = self[key]
        del self[key]
        return value

    def __iter__(self) -> Iterator[str]:
        return iter(self.keys())

    def __len__(self) -> int:
        return len(self.keys())

    @overload
    def get(self, key: str, default: None = None) -> bytes | None: ...

    @overload
    def get(self, key: str, default: bytes) -> bytes: ...

    @overload
    def get(self, key: str, default: _T) -> bytes | _T: ...

    def get(self, key: str, default: _T | None = None) -> bytes | _T | None:
        return self[key] if key in self else default

    def items(self) -> list[tuple[str, bytes]]:
        return [(key, self._listed_bytes(key)) for key in self.keys()]

    def values(self) -> list[bytes]:
        return [self._listed_bytes(key) for key in self.keys()]

    def keys(self) -> list[str]:
        return [
            *self._synthetic_names(),
            *self.state.files.keys(),
            *self._visible_inputs(),
        ]

    def clear(self) -> None:
        """Leave the device overlay and its backing state intact."""


class _DevDirs(set[str]):
    """Keep the virtual descriptor directory separate from ordinary writes."""

    def __init__(self, files: DevFiles) -> None:
        super().__init__()
        self._files = files

    def __len__(self) -> int:
        return len(self._files.state.dirs) + int("/fd" in self)

    def __contains__(self, key: _T) -> bool:
        if key == "/fd":
            return bool(self._files._visible_inputs())
        return key in self._files.state.dirs

    def __iter__(self) -> Iterator[str]:
        return iter(
            [*self._files.state.dirs, *(["/fd"] if "/fd" in self else [])]
        )

    def add(self, key: str) -> None:
        if key == "/fd" or key.startswith("/fd/"):
            raise eacces(f"/dev{key}")
        self._files.state.dirs.add(key)

    def discard(self, key: _T) -> None:
        if isinstance(key, str) and (key == "/fd" or key.startswith("/fd/")):
            raise eacces(f"/dev{key}")
        self._files.state.dirs.discard(key)


class DevStore(RAMStore):
    files: DevFiles

    def __init__(self, files: DevFiles | None = None) -> None:
        self.files = files if files is not None else DevFiles()
        self.dirs = _DevDirs(self.files)
        self.modified = {}
        self.attrs = {}
        self.made = Made()

    @property
    def stamp(self) -> int:
        """The last write's stamp, shared by every session's view."""
        return self.files.state.stamp

    @stamp.setter
    def stamp(self, ns: int) -> None:
        self.files.state.stamp = ns

    def for_session(self, owner: str) -> "DevStore":
        store = DevStore(self.files.for_session(owner))
        store.modified = self.modified
        store.attrs = self.attrs
        store.made = self.made
        return store
