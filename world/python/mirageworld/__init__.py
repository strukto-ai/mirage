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

import importlib
import sys
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from mirageworld.constants import RUN_TOKEN_ENV, RUN_TOKENS
    from mirageworld.process import command, home, serve, start, stop
    from mirageworld.run import Run, run_token

_EXPORTS: dict[str, tuple[str, ...]] = {
    "mirageworld.constants": ("RUN_TOKENS", "RUN_TOKEN_ENV"),
    "mirageworld.process": ("command", "home", "serve", "start", "stop"),
    "mirageworld.run": ("Run", "run_token"),
}

__all__ = [
    "RUN_TOKENS",
    "RUN_TOKEN_ENV",
    "Run",
    "command",
    "home",
    "run_token",
    "serve",
    "start",
    "stop",
]


def __getattr__(name: str) -> Any:
    """Import an exported name from its module on first use and keep it
    on the package, so importing one module never loads the others.

    Args:
        name (str): the attribute asked of the package.
    """
    for module, names in _EXPORTS.items():
        if name in names:
            value = getattr(importlib.import_module(module), name)
            setattr(sys.modules[__name__], name, value)
            return value
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
