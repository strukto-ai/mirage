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

import os
import posixpath
from contextlib import AbstractContextManager
from types import TracebackType

from mirage.errors.classify import classify
from mirage.errors.constants import CONDITION_CLASS


def disk_error(exc: OSError, virtual: str) -> OSError:
    """Restamp one OSError against the mount path (mirrors TS ``diskError``).

    The kernel's error becomes the class mirage raises for its condition
    (EROFS a ``ReadOnlyError``), because commands go on past the errors
    they name by class and end at a plain ``OSError``.

    Used directly by call sites that only know which operand to blame after
    seeing the failure, such as a two-operand copy where ENOENT can mean
    either a missing source or a missing destination parent.

    Args:
        exc (OSError): The raw error from the real filesystem.
        virtual (str): The operand's virtual path, stamped as ``filename``.
    """
    condition = classify(exc)
    kind = CONDITION_CLASS.get(condition) if condition is not None else None
    if kind is None or isinstance(exc, kind):
        kind = type(exc)
    return kind(exc.errno, exc.strerror, virtual)


def disk_walk_error(exc: OSError, host: str, virtual: str) -> OSError:
    """Restamp an OSError a call over a chain or a tree raised at its entry.

    ``rmtree`` and ``makedirs`` fail at one entry of what they walk and
    name it by its host path. The entry below ``host`` (a file inside the
    tree) or above it (a parent the chain was making) is named as the
    same path below or above ``virtual``, so a command can quote it as
    GNU does (``rm: cannot remove 'd/e/f'``, ``mkdir: cannot create
    directory 'd/e'``). Any other path keeps ``virtual``, and the host
    path never surfaces (mirrors TS ``diskWalkError``).

    Args:
        exc (OSError): The raw error from the real filesystem.
        host (str): The host path the call was given.
        virtual (str): The virtual path ``host`` stands for.
    """
    name = exc.filename if isinstance(exc.filename, str) else ""
    base = host.rstrip(os.sep)
    if not name:
        return disk_error(exc, virtual)
    if name.startswith(base + os.sep):
        below = name[len(base) :].replace(os.sep, "/")
        return disk_error(exc, virtual.rstrip("/") + below)
    if base.startswith(name.rstrip(os.sep) + os.sep):
        above = virtual
        for _ in range(base[len(name.rstrip(os.sep)) :].count(os.sep)):
            above = posixpath.dirname(above.rstrip("/")) or "/"
        return disk_error(exc, above)
    return disk_error(exc, virtual)


class disk_errors(AbstractContextManager[None]):
    """Re-raise an OSError from the real filesystem against the mount path.

    The disk backend operates on a resolved host path, so a raw OSError
    carries that host path in ``filename`` and ``format_fs_error`` would
    print it. Only the virtual path may ever reach a user-facing message:
    the host root is an implementation detail of the mount, and leaking it
    discloses the server's directory layout. The errno and strerror are
    preserved, so the GNU wording at the command boundary is unchanged.

    A class, as ``contextlib.suppress`` is, not a ``@contextmanager``
    generator: the error thrown into a generator keeps its frame, whose
    caller still holds the error, a cycle only the collector frees, and
    every missing path a disk mount stats raised one.

    Args:
        virtual (str): The operand's virtual path, stamped as ``filename``.
    """

    def __init__(self, virtual: str) -> None:
        self.virtual = virtual

    def __exit__(
        self,
        typ: type[BaseException] | None,
        exc: BaseException | None,
        _tb: TracebackType | None,
    ) -> None:
        if isinstance(exc, OSError):
            raise disk_error(exc, self.virtual) from exc
