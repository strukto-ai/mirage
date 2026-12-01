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

from dataclasses import dataclass
from enum import StrEnum


class NameKind(StrEnum):
    """What a command name resolves to, spelled as ``type -t`` prints it.

    bash's five words. Every word mirage runs that is not the shell's
    own (a mount or CLI command, a runtime capture) is a ``file``: its
    program has one under ``/usr/bin``, which is where ``type`` says it
    lives.

    Members are ordered as ``type -a`` prints them, which is also the
    order the layers resolve in.
    """

    ALIAS = "alias"
    KEYWORD = "keyword"
    FUNCTION = "function"
    BUILTIN = "builtin"
    FILE = "file"


@dataclass(frozen=True, slots=True)
class OnPath:
    """The files bash's command search finds for a name, as the lookup
    builtins report them.

    Args:
        files (tuple[str, ...]): each file that may run, in PATH order:
            the first alone unless every one was asked for (``-a``).
        hashed (bool): the first is where the shell remembered the
            name (``hash``), which ``type`` says.
    """

    files: tuple[str, ...] = ()
    hashed: bool = False
